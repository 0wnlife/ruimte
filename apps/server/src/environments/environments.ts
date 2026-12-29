import type { Socket } from 'node:net';
import { spawnChatProcess, type ChatSpawnOptions, type SpawnChatProcess } from '@adecore/agents/chat';
import type { LaunchDecorator } from '@adecore/agents/providers';
import { ANSWER_TIMEOUT_MS } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { errorText } from '../error-text.ts';
import { AgentsInside } from './agents-inside.ts';
import { EnvironmentBindings } from './bindings.ts';
import type { BootRun } from './boot.ts';
import { InsideRunner } from './inside-runner.ts';
import { InsideStarts, type InsideTerminal } from './inside-starts.ts';
import { PlaceResolver } from './place-resolver.ts';
import type { PlaceLookup } from './placement.ts';
import { EnvironmentPreparer, type Prepared } from './preparer.ts';
import {
    controlState,
    type EnvironmentAction,
    type EnvironmentAgents,
    type EnvironmentProvider,
    type EnvironmentProviders,
    type EnvironmentStatus,
    type EnvironmentTarget
} from './provider.ts';

// Status, prepare and relay together end within the wait of the request that asked, so the person reads the machine's reason.
const READY_DEADLINE_MS = ANSWER_TIMEOUT_MS - 5_000;
// A terminal's create waits for its environment and then writes its variables inside, both within the create's own wait.
const TERMINAL_DEADLINE_MS = ANSWER_TIMEOUT_MS - 2_000;

export interface EnvironmentsOptions {
    // `$RUIMTE_HOME/environments.json`; absent keeps the bindings in memory, as a test does.
    path?: string;
    spawn?: SpawnChatProcess;
    connect(port: number): Socket;
    // The project's folder on this machine now; null for a project it does not know.
    folderOf(projectId: string): string | null;
    // The machine's own variables, which a launch's are compared to so only what it added goes inside.
    machineEnv: Readonly<Record<string, string | undefined>>;
    log(message: string): void;
}

/* Where a terminal of a folder runs, settled within one deadline: the terminal inside, ready to spawn, or why it cannot. */
export type TerminalPlace = { kind: 'machine' } | { kind: 'inside'; terminal: InsideTerminal } | { kind: 'blocked'; reason: string };

/*
 * The environments of this machine: which project runs in which, whether each is ready, and how a process gets
 * inside. A binding is a person's and lives under `$RUIMTE_HOME`, never in `project.json`, which an agent with a
 * shell could rewrite to leave the environment. A bound project whose environment is not ready runs nothing on the
 * machine instead: its start is refused with the reason.
 *
 * Every bind and control moves the project's generation, and a refresh that started before it throws its result away,
 * so a slow answer about the old state never marks the new one ready.
 */
export class Environments {
    private readonly options: EnvironmentsOptions;
    private readonly bindings: EnvironmentBindings;
    private readonly agents: AgentsInside;
    private readonly starts: InsideStarts;
    private readonly preparer: EnvironmentPreparer;
    private readonly places: PlaceResolver;
    private readonly spawn: SpawnChatProcess;
    private readonly prepared = new Map<string, Prepared>();
    private readonly refreshing = new Map<string, { generation: number; done: Promise<EnvironmentStatus> }>();
    private readonly generations = new Map<string, number>();
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    // Why a bound project is not ready, for the reason a refused start gives.
    private readonly failures = new Map<string, string>();
    private source: EnvironmentProviders | null = null;

    constructor(options: EnvironmentsOptions) {
        this.options = options;
        this.spawn = options.spawn ?? spawnChatProcess;
        const runner = new InsideRunner(this.spawn, options.machineEnv);

        this.bindings = new EnvironmentBindings(options.path);
        this.agents = new AgentsInside(options.machineEnv);
        this.starts = new InsideStarts(runner, this.agents, options.log);
        this.preparer = new EnvironmentPreparer(runner, this.agents, options.connect, options.log);
        this.places = new PlaceResolver(this.bindings, options.folderOf, {
            prepared: (projectId) => this.prepared.get(projectId)?.placement,
            failure: (projectId) => this.failures.get(projectId),
            title: (environment) => this.provider(environment)?.title ?? environment
        });
    }

    /* The providers, once the extension host is up; a provider that comes back after a restart finds its projects again. */
    attach(source: EnvironmentProviders): void {
        this.source = source;
        source.onEnvironmentsChanged(() => {
            this.dropReplaced();
            this.refreshAll();
        });
    }

    /* The agent CLIs and their accounts, once the providers are wired; placements made before know none and are made again. */
    useAgents(agents: EnvironmentAgents): void {
        this.agents.use(agents);
        for (const projectId of [...this.prepared.keys()]) {
            this.drop(projectId);
        }
        this.refreshAll();
    }

    /* The machine's port, known once it serves; the relay carries connections to it. */
    serving(port: number): void {
        this.preparer.serving(port);
        this.refreshAll();
    }

    onChange(listener: (status: EnvironmentStatus) => void): () => void {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    }

    list(): { id: string; title: string; description: string }[] {
        return (this.source?.environments() ?? []).map(({ id, title, description }) => ({ id, title, description }));
    }

    /* The environments that say they fit a project's folder, for a picker to offer first. */
    async detect(project: Omit<EnvironmentTarget, 'shares'>): Promise<string[]> {
        const target = { ...project, shares: this.agents.shares() };
        const fits = await Promise.all(
            (this.source?.environments() ?? []).map(async (provider) => ((await provider.detect(target).catch(() => false)) ? provider.id : null))
        );

        return fits.filter((id): id is string => id !== null);
    }

    bindingOf(projectId: string): string | null {
        return this.bindings.of(projectId);
    }

    /* A person's choice; null runs the project on the machine again. Processes already running stay where they are. */
    async bind(projectId: string, environment: string | null): Promise<EnvironmentStatus> {
        if (environment !== null && this.provider(environment) === null) {
            throw new Error(`No environment ${environment} on this machine`);
        }
        this.invalidate(projectId);
        this.bindings.set(projectId, environment);

        return await this.refresh(projectId);
    }

    async control(projectId: string, action: EnvironmentAction): Promise<EnvironmentStatus> {
        const provider = this.boundProvider(projectId);
        const target = this.targetOf(projectId);

        if (provider === null || target === null) {
            throw new Error('This project runs on the machine, with no environment to start or stop');
        }
        if (this.controlling.has(projectId)) {
            throw new Error(`${provider.title} is already starting or stopping`);
        }
        this.invalidate(projectId);
        this.controlling.set(projectId, action);
        this.announce(this.controllingStatus(projectId, provider.id, action));
        try {
            await provider.control(target, action);
        } catch (e) {
            const status: EnvironmentStatus = { projectId, environment: provider.id, state: 'failed', ready: false, detail: errorText(e) };

            this.announce(status);

            return status;
        } finally {
            this.controlling.delete(projectId);
            this.invalidate(projectId);
        }

        return await this.refresh(projectId);
    }

    /* Asks the provider and, when it runs, makes it ready: one at a time per project and generation, every caller sharing it. */
    refresh(projectId: string): Promise<EnvironmentStatus> {
        const generation = this.generationOf(projectId);
        const running = this.refreshing.get(projectId);

        if (running !== undefined && running.generation === generation) {
            return running.done;
        }

        const done = this.refreshNow(projectId, generation).finally(() => {
            if (this.refreshing.get(projectId)?.done === done) {
                this.refreshing.delete(projectId);
            }
        });

        this.refreshing.set(projectId, { generation, done });

        return done;
    }

    /* Asks the provider again every time: an environment stopped outside Ruimte is not ready any more. */
    status(projectId: string): Promise<EnvironmentStatus> {
        return this.refresh(projectId);
    }

    /* Whether a running extension defines the project's environment, which a start or stop needs. */
    serves(projectId: string): boolean {
        return this.boundProvider(projectId) !== null;
    }

    isControlling(projectId: string): boolean {
        return this.controlling.has(projectId);
    }

    /* Where a folder runs, from what is known now; what a chat's start, which cannot wait, goes by. */
    placeNow(cwd: string): PlaceLookup {
        return this.places.placeNow(cwd);
    }

    /*
     * A terminal of a folder, its environment made ready and its variables written inside, all within one deadline. With
     * `agent`, the kind of the CLI it starts, a terminal whose environment lacks that CLI does not start.
     */
    async placeTerminal(
        cwd: string,
        sessionId: string,
        env: Readonly<Record<string, string | undefined>>,
        run: BootRun,
        agent?: string
    ): Promise<TerminalPlace> {
        const placing = async (): Promise<TerminalPlace> => {
            const lookup = await this.place(cwd);

            if (lookup.kind !== 'inside') {
                return lookup;
            }

            const lacking = agent === undefined ? null : this.agents.lacking(lookup.placement, this.agents.cliOf(agent));

            return lacking === null
                ? { kind: 'inside', terminal: await this.starts.terminal(lookup, sessionId, env, run) }
                : { kind: 'blocked', reason: lacking };
        };

        try {
            return await withDeadline(placing(), TERMINAL_DEADLINE_MS, 'its environment did not get ready in time');
        } catch (e) {
            return { kind: 'blocked', reason: `This terminal cannot start inside its environment: ${errorText(e)}` };
        }
    }

    /* Where a folder runs, after making a bound environment ready that is not known to be: what every start that can wait asks. */
    async place(cwd: string): Promise<PlaceLookup> {
        const bound = this.places.boundProjectOf(cwd);

        if (bound !== null && !this.prepared.has(bound.projectId)) {
            await this.refresh(bound.projectId);
        }

        return this.placeNow(cwd);
    }

    /* The program, folder and variables of a terminal inside, its variables going through a file written first. */
    terminal(
        lookup: Extract<PlaceLookup, { kind: 'inside' }>,
        sessionId: string,
        env: Readonly<Record<string, string | undefined>>,
        run: BootRun
    ): Promise<InsideTerminal> {
        return this.starts.terminal(lookup, sessionId, env, run);
    }

    /*
     * Runs a chat's CLI inside when its folder's project is bound, decided at every start, since a project may be bound
     * after the launch was made: the launch's own `spawn` (a test's) or the real one, on the exec prefix, with its variables
     * on the first line of stdin. Composed after `withRuimteMcp`, whose server keeps its loopback address, which the relay
     * answers inside.
     */
    readonly decorate: LaunchDecorator = (launch) => {
        const base = launch.spawn ?? this.spawn;

        return { ...launch, spawn: (options) => this.spawnChat(base, options) };
    };

    /* Ends every relay; the environments themselves keep running, as a person left them. */
    dispose(): void {
        for (const projectId of [...this.prepared.keys()]) {
            this.drop(projectId);
        }
    }

    private spawnChat(base: SpawnChatProcess, options: ChatSpawnOptions): ReturnType<SpawnChatProcess> {
        const lookup = this.placeNow(options.cwd);

        if (lookup.kind === 'machine') {
            return base(options);
        }
        if (lookup.kind === 'blocked') {
            throw new Error(lookup.reason);
        }

        return this.starts.chat(lookup, base, options);
    }

    private refreshAll(): void {
        for (const projectId of this.bindings.projects()) {
            void bestEffort(`Refreshing the environment of ${projectId}`, this.refresh(projectId));
        }
    }

    private async refreshNow(projectId: string, generation: number): Promise<EnvironmentStatus> {
        const environment = this.bindingOf(projectId);
        const provider = this.boundProvider(projectId);
        const target = this.targetOf(projectId);
        const action = this.controlling.get(projectId);

        if (environment !== null && action !== undefined) {
            // A start or stop under way says how it ended itself; asking now would only report the middle of it.
            return this.controllingStatus(projectId, environment, action);
        }
        if (provider === null || target === null) {
            this.drop(projectId);
            const detail = environment === null ? undefined : target === null ? 'The project is not open on this machine' : 'Its extension is not running';

            return this.settle(generation, { projectId, environment, state: 'unknown', ready: false, ...(detail === undefined ? {} : { detail }) });
        }

        try {
            return await withDeadline(this.makeReady(projectId, generation, provider, target), READY_DEADLINE_MS, `${provider.title} did not answer in time`);
        } catch (e) {
            const status: EnvironmentStatus = { projectId, environment: provider.id, state: 'failed', ready: false, detail: errorText(e) };

            if (generation !== this.generationOf(projectId)) {
                return status;
            }
            // Moved on, so whatever a refresh past its deadline still prepares is thrown away when it lands.
            this.invalidate(projectId);
            this.announce(status);

            return status;
        }
    }

    private async makeReady(projectId: string, generation: number, provider: EnvironmentProvider, target: EnvironmentTarget): Promise<EnvironmentStatus> {
        const reported = await provider.status(target);

        if (reported.state !== 'running') {
            if (generation === this.generationOf(projectId)) {
                this.drop(projectId);
            }

            return this.settle(generation, { projectId, environment: provider.id, ...reported, ready: false });
        }
        if (this.prepared.get(projectId)?.instance !== provider.instance) {
            this.drop(projectId);
            const prepared = await this.preparer.prepare(provider, target, (lease, reason) => {
                if (this.prepared.get(projectId)?.relay !== lease) {
                    return;
                }
                this.drop(projectId);
                this.announce({ projectId, environment: provider.id, state: 'failed', ready: false, detail: reason });
            });

            if (generation !== this.generationOf(projectId)) {
                // A bind or control came between: this placement may be of the old state, so it is not kept.
                prepared.relay?.end();

                return { projectId, environment: provider.id, state: 'running', ready: false };
            }
            this.prepared.set(projectId, prepared);
        }

        return this.settle(generation, this.readyStatus(projectId));
    }

    /* Announces a status only while nothing changed the project since the refresh began. */
    private settle(generation: number, status: EnvironmentStatus): EnvironmentStatus {
        if (generation === this.generationOf(status.projectId)) {
            this.announce(status);
        }

        return status;
    }

    private provider(id: string): EnvironmentProvider | null {
        return this.source?.environments().find((provider) => provider.id === id) ?? null;
    }

    private boundProvider(projectId: string): EnvironmentProvider | null {
        const environment = this.bindingOf(projectId);

        return environment === null ? null : this.provider(environment);
    }

    private targetOf(projectId: string): EnvironmentTarget | null {
        const folder = this.options.folderOf(projectId);

        return folder === null ? null : { projectId, folder, shares: this.agents.shares() };
    }

    private generationOf(projectId: string): number {
        return this.generations.get(projectId) ?? 0;
    }

    /* What a bind or a control does first: whatever was ready or under way about the project is no longer true. */
    private invalidate(projectId: string): void {
        this.generations.set(projectId, this.generationOf(projectId) + 1);
        this.drop(projectId);
    }

    private readyStatus(projectId: string): EnvironmentStatus {
        const placement = this.prepared.get(projectId)?.placement;
        const status: EnvironmentStatus = { projectId, environment: this.bindingOf(projectId), state: 'running', ready: true };

        if (placement === undefined) {
            return status;
        }
        if (!placement.sharesSignIn) {
            status.detail = `${placement.title} does not show this machine's account folders, so the CLIs inside use their own sign-in. Recreate it to share them.`;
        }

        return status;
    }

    private controllingStatus(projectId: string, environment: string, action: EnvironmentAction): EnvironmentStatus {
        return { projectId, environment, state: controlState(action), ready: false };
    }

    /* The placements of providers that are gone or were defined again, which may run a different exec than the one prepared. */
    private dropReplaced(): void {
        for (const [projectId, prepared] of [...this.prepared]) {
            const environment = this.bindingOf(projectId);

            if (environment === null || this.provider(environment)?.instance !== prepared.instance) {
                this.drop(projectId);
            }
        }
    }

    private drop(projectId: string): void {
        const prepared = this.prepared.get(projectId);

        // Out of the map first, so the relay's end is no news about a placement still in use.
        this.prepared.delete(projectId);
        prepared?.relay?.end();
    }

    private announce(status: EnvironmentStatus): void {
        if (status.state === 'failed' && status.detail !== undefined) {
            this.failures.set(status.projectId, status.detail);
        } else {
            this.failures.delete(status.projectId);
        }
        for (const listener of this.listeners) {
            listener(status);
        }
    }
}

function withDeadline<Value>(work: Promise<Value>, ms: number, reason: string): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_done, failed) => {
        timer = setTimeout(() => failed(new Error(reason)), ms);
    });

    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
