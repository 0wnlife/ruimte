import type { Socket } from 'node:net';
import { spawnChatProcess, type BackendLaunch, type ChatSpawnOptions, type SpawnChatProcess } from '@adecore/agents/chat';
import { ANSWER_TIMEOUT_MS, MAX_ENVIRONMENT_DETAIL, type EnvironmentInstall, type EnvironmentManageAction } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { projectKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import { AgentsInside } from './agents-inside.ts';
import { EnvironmentBindings } from './bindings.ts';
import { FIND_CLIS_SCRIPT, insidePath, INSTALL_SCRIPT } from './boot.ts';
import { InsideRunner } from './inside-runner.ts';
import { InsideStarts, type InsideTerminal, type TerminalStart } from './inside-starts.ts';
import { PlaceResolver, type PlacedStart } from './place-resolver.ts';
import type { PlaceLookup } from './placement.ts';
import { EnvironmentPreparer, type Prepared } from './preparer.ts';
import {
    controlState,
    type EnvironmentAction,
    type EnvironmentAgents,
    type EnvironmentCli,
    type EnvironmentProvider,
    type EnvironmentProviders,
    type EnvironmentStatus,
    type EnvironmentTarget
} from './provider.ts';
import { ReadySignal } from './ready-signal.ts';
import { CHAT_ID_VARIABLE, ownerOfNode, type StartOwner } from './start-owner.ts';

// A CLI's installer downloads it first, so it gets far longer than a program of Ruimte's; it reports how it ended as `environment.changed`.
const INSTALL_TIMEOUT_MS = 10 * 60_000;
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
    // The projects that hold a node, a chat or a view now.
    projectsHolding(nodeId: string): readonly string[];
    // Whether a project of this machine lives inside an environment, so a start whose project is not known may be one of its.
    hasProjectsInside(): boolean;
    // The machine's own variables, which a launch's are compared to so only what it added goes inside.
    machineEnv: Readonly<Record<string, string | undefined>>;
    log(message: string): void;
}

/* Where a terminal runs, settled within one deadline: the terminal inside, ready to spawn, or why it cannot. */
export type TerminalPlace = { kind: 'machine' } | { kind: 'inside'; terminal: InsideTerminal } | { kind: 'blocked'; reason: string };

/* A start of a chat, and which project's it is. */
interface ChatStart {
    launch: BackendLaunch;
    owner: StartOwner;
}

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
    /* Whether each bound project's environment is ready, for whoever keeps something running inside. */
    readonly ready = new ReadySignal();
    private readonly options: EnvironmentsOptions;
    private readonly bindings: EnvironmentBindings;
    private readonly agents: AgentsInside;
    private readonly runner: InsideRunner;
    private readonly starts: InsideStarts;
    private readonly preparer: EnvironmentPreparer;
    private readonly places: PlaceResolver;
    private readonly spawn: SpawnChatProcess;
    private readonly prepared = new Map<string, Prepared>();
    private readonly refreshing = new Map<string, { generation: number; done: Promise<EnvironmentStatus> }>();
    private readonly generations = new Map<string, number>();
    // By project and environment: a project bound elsewhere meanwhile has nothing to do with the control of the one before.
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    // Why a bound project is not ready, for the reason a refused start gives.
    private readonly failures = new Map<string, string>();
    private readonly installs = new Map<string, EnvironmentInstall>();
    private source: EnvironmentProviders | null = null;

    constructor(options: EnvironmentsOptions) {
        this.options = options;
        this.spawn = options.spawn ?? spawnChatProcess;
        this.runner = new InsideRunner(this.spawn, options.machineEnv);
        this.bindings = new EnvironmentBindings(options.path);
        this.agents = new AgentsInside(options.machineEnv);
        this.starts = new InsideStarts(this.runner, this.agents, options.log);
        this.preparer = new EnvironmentPreparer(this.runner, this.agents, options.connect, options.log);
        this.places = new PlaceResolver(this.bindings, {
            prepared: (projectId) => this.prepared.get(projectId)?.placement,
            failure: (projectId) => this.failures.get(projectId),
            title: (environment) => this.provider(environment)?.title ?? environment,
            projectsInside: () => options.hasProjectsInside()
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

    list(): { id: string; title: string; description: string; actions: EnvironmentManageAction[] }[] {
        return (this.source?.environments() ?? []).map(({ id, title, description, actions }) => ({ id, title, description, actions: [...actions] }));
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
        this.bindings.set(projectId, environment);
        this.invalidate(projectId);

        return await this.refresh(projectId);
    }

    async control(projectId: string, action: EnvironmentAction): Promise<EnvironmentStatus> {
        const provider = this.boundProvider(projectId);
        const target = this.targetOf(projectId);

        if (provider === null || target === null) {
            throw new Error('This project runs on the machine, with no environment to start or stop');
        }
        if ((action === 'rebuild' || action === 'remove') && !provider.actions.includes(action)) {
            throw new Error(`${provider.title} cannot ${action} itself`);
        }
        const control = controlKey(projectId, provider.id);

        if (this.controlling.has(control)) {
            throw new Error(`${provider.title} is already starting or stopping`);
        }
        this.invalidate(projectId);
        this.controlling.set(control, action);
        this.announce(this.controllingStatus(projectId, provider.id, action));
        let failure: EnvironmentStatus | null = null;

        try {
            await provider.control(target, action);
        } catch (e) {
            failure = failed(projectId, provider.id, e);
        }
        this.controlling.delete(control);

        // Bound elsewhere while it ran: how it ended is no news about the environment the project has now.
        if (this.bindingOf(projectId) === provider.id) {
            this.invalidate(projectId);
            if (failure !== null) {
                this.announce(failure);

                return failure;
            }
        }

        return await this.refresh(projectId);
    }

    /*
     * Installs a CLI in the project's ready environment with its provider's own install line, as the user programs run as
     * there. It answers at once; how it ended comes as `environment.changed`, with the CLIs found inside afterwards.
     */
    install(projectId: string, kind: string): EnvironmentStatus {
        const cli = this.agents.cliOf(kind);
        const prepared = this.prepared.get(projectId);

        if (cli === null) {
            throw new Error(`Ruimte drives no CLI ${kind}, so it has nothing to install inside an environment`);
        }
        if (cli.install === null) {
            throw new Error(
                `Ruimte has no way to install ${cli.title} inside an environment: its provider gives no install line that runs on Linux, and ${cli.executable} on this machine is not from an npm package. Install it there by hand.`
            );
        }
        if (prepared === undefined) {
            throw new Error('The environment is not ready; start it first');
        }
        if (this.installs.get(projectId)?.state === 'installing') {
            throw new Error(`${this.agents.cliOf(this.installs.get(projectId)!.kind)?.title ?? 'A CLI'} is already being installed`);
        }

        const generation = this.generationOf(projectId);

        this.installs.set(projectId, { kind, state: 'installing' });
        const status = this.readyStatus(projectId);
        this.announce(status);
        void this.installNow(projectId, generation, prepared, cli, cli.install);

        return status;
    }

    private async installNow(projectId: string, generation: number, prepared: Prepared, cli: EnvironmentCli, line: string): Promise<void> {
        const { placement } = prepared;
        let failed: string | null = null;

        try {
            await this.runner.run(placement, ['sh', '-c', INSTALL_SCRIPT, 'ruimte', placement.path, line], undefined, INSTALL_TIMEOUT_MS);
        } catch (e) {
            failed = errorText(e);
        }

        let found: ReadonlySet<string> = placement.clis;

        try {
            const executables = [...new Set(this.agents.clis().map((each) => each.executable))];

            found = new Set(
                (await this.runner.run(placement, ['sh', '-c', FIND_CLIS_SCRIPT, 'ruimte', placement.path, ...executables])).trim().split(/\s+/).filter(Boolean)
            );
        } catch (e) {
            failed ??= errorText(e);
        }
        if (failed === null && !found.has(cli.executable)) {
            failed = `The installer ended, but ${cli.executable} is not on the PATH inside ${placement.title}`;
        }
        // A bind, start or stop came between: what it installed is found again when the environment is next made ready.
        if (generation !== this.generationOf(projectId) || this.prepared.get(projectId) !== prepared) {
            this.installs.delete(projectId);

            return;
        }

        prepared.placement = { ...placement, clis: found };
        if (failed === null) {
            this.installs.delete(projectId);
        } else {
            this.installs.set(projectId, { kind: cli.kind, state: 'failed', detail: failed });
        }
        this.announce(this.readyStatus(projectId));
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

    /* Whether the provider of the project's environment can do this beyond start and stop. */
    offers(projectId: string, action: EnvironmentManageAction): boolean {
        return this.boundProvider(projectId)?.actions.includes(action) ?? false;
    }

    isControlling(projectId: string): boolean {
        const environment = this.bindingOf(projectId);

        return environment !== null && this.controlling.has(controlKey(projectId, environment));
    }

    /* Whose start of a node, a chat or a session it is; `named` is the project a client says it is for, refused when another holds the node. */
    ownerOf(nodeId: string, named?: string): StartOwner {
        return ownerOfNode(this.options.projectsHolding(nodeId), named, (projectId) => this.options.folderOf(projectId) !== null);
    }

    /* Where a start runs, from what is known now; what a chat's start, which cannot wait, goes by. */
    placeNow(start: PlacedStart): PlaceLookup {
        return this.places.placeNow(start);
    }

    /* Where a start runs, after making a bound environment ready that is not known to be: what every start that can wait asks. */
    async place(start: PlacedStart): Promise<PlaceLookup> {
        const { owner } = start;

        if (owner.kind === 'project' && this.bindingOf(owner.projectId) !== null && !this.prepared.has(owner.projectId)) {
            await this.refresh(owner.projectId);
        }

        return this.placeNow(start);
    }

    /*
     * A terminal, its environment made ready and its variables written inside, all within one deadline. With `agent`, the
     * kind of the CLI it starts, a terminal whose environment lacks that CLI does not start.
     */
    async placeTerminal(start: PlacedStart & TerminalStart): Promise<TerminalPlace> {
        const placing = async (): Promise<TerminalPlace> => {
            const lookup = await this.place(start);

            if (lookup.kind !== 'inside') {
                return lookup;
            }

            const lacking = start.agent === undefined ? null : this.agents.lacking(lookup.placement, this.agents.cliOf(start.agent));

            return lacking === null ? { kind: 'inside', terminal: await this.starts.terminal(lookup, start) } : { kind: 'blocked', reason: lacking };
        };

        try {
            // One that settles later has a variable file inside that no process will read and remove.
            return await withDeadline(placing(), TERMINAL_DEADLINE_MS, 'its environment did not get ready in time', (late) => {
                if (late.kind === 'inside') {
                    late.terminal.discard();
                }
            });
        } catch (e) {
            return { kind: 'blocked', reason: `This terminal cannot start inside its environment: ${errorText(e)}` };
        }
    }

    /*
     * A chat whose CLI works in the folder its process starts in. Where it runs is decided at every start, since a project
     * may be bound after the launch was made: the launch's own `spawn` (a test's) or the real one, on the exec prefix, with
     * its variables on the first line of stdin. Composed after `withRuimteMcp`, whose server keeps its loopback address,
     * which the relay answers inside.
     */
    ofProcess(given: BackendLaunch): BackendLaunch {
        const { launch, owner } = this.chatStart(given);
        const base = launch.spawn ?? this.spawn;

        return { ...launch, spawn: (options) => this.spawnChat(owner, base, options) };
    }

    /*
     * A chat whose CLI hears its folder over its protocol, which nothing maps: it can only run where that folder has the
     * same path inside. A folder beside it that has another path there is left out, since the agent would not find it.
     */
    ofProtocol(given: BackendLaunch): BackendLaunch {
        const { launch, owner } = this.chatStart(given);
        const base = launch.spawn ?? this.spawn;
        const lookup = this.placeNow({ owner, cwd: launch.cwd });
        const folders = lookup.kind === 'inside' ? launch.folders?.filter((folder) => insidePath(folder, lookup.placement.mounts) === folder) : launch.folders;

        return {
            ...launch,
            ...(folders === undefined ? {} : { folders }),
            spawn: (options) => {
                const now = this.placeNow({ owner, cwd: options.cwd });

                if (now.kind === 'inside' && now.cwd !== options.cwd) {
                    throw new Error(
                        `This agent is told its folder by its path on the machine, and ${now.placement.title} has it at ${now.cwd}. Mount it at ${options.cwd} there too, or use Claude Code in this project.`
                    );
                }

                return this.spawnChat(owner, base, options);
            }
        };
    }

    /*
     * A chat that runs in the daemon itself, its commands and file tools included, so it can work only for a project that
     * runs on the machine. `check` throws why it cannot, and is asked again as it goes on, since a project may be bound
     * while its chat runs.
     */
    inDaemon(given: BackendLaunch): { launch: BackendLaunch; check(): void } {
        const { launch, owner } = this.chatStart(given);

        return {
            launch,
            check: () => {
                const environment = owner.kind === 'project' ? this.bindingOf(owner.projectId) : null;

                if (environment !== null) {
                    throw new Error(
                        `runs its commands on this machine, while this project runs in ${this.provider(environment)?.title ?? environment}. Use an agent that is installed there.`
                    );
                }

                const lookup = this.placeNow({ owner, cwd: launch.cwd });

                if (lookup.kind === 'blocked') {
                    throw new Error(`cannot run here: ${lookup.reason}`);
                }
            }
        };
    }

    /* Ends every relay; the environments themselves keep running, as a person left them. */
    dispose(): void {
        for (const projectId of [...this.prepared.keys()]) {
            this.drop(projectId);
        }
        this.preparer.dispose();
    }

    /* Whose chat it is, by the id the launch carries, which goes no further than here. */
    private chatStart(given: BackendLaunch): ChatStart {
        const { [CHAT_ID_VARIABLE]: chatId, ...env } = given.env;

        return { launch: { ...given, env }, owner: chatId === undefined ? { kind: 'unknown' } : this.ownerOf(chatId) };
    }

    private spawnChat(owner: StartOwner, base: SpawnChatProcess, options: ChatSpawnOptions): ReturnType<SpawnChatProcess> {
        const lookup = this.placeNow({ owner, cwd: options.cwd });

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
        const action = environment === null ? undefined : this.controlling.get(controlKey(projectId, environment));

        if (environment !== null && action !== undefined) {
            // A start or stop under way says how it ended itself; asking now would only report the middle of it.
            return this.controllingStatus(projectId, environment, action);
        }
        if (this.bindings.unreadable !== null) {
            return this.settle(generation, failed(projectId, null, this.bindings.unreadable));
        }
        if (provider === null || target === null) {
            this.drop(projectId);
            const detail = environment === null ? undefined : target === null ? 'The project is not open on this machine' : 'Its extension is not running';

            return this.settle(generation, { projectId, environment, state: 'unknown', ready: false, ...(detail === undefined ? {} : { detail }) });
        }

        try {
            return await withDeadline(this.makeReady(projectId, generation, provider, target), READY_DEADLINE_MS, `${provider.title} did not answer in time`);
        } catch (e) {
            const status = failed(projectId, provider.id, e);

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
        const { state, detail } = await provider.status(target);
        const reported: EnvironmentStatus = {
            projectId,
            environment: provider.id,
            state,
            ready: false,
            ...(detail === undefined ? {} : { detail: shortDetail(detail) })
        };

        // Bound or controlled since: what is ready now is not this answer's to take away.
        if (generation !== this.generationOf(projectId)) {
            return reported;
        }
        if (state !== 'running') {
            this.drop(projectId);

            return this.settle(generation, reported);
        }
        if (this.prepared.get(projectId)?.instance !== provider.instance) {
            this.drop(projectId);
            const prepared = await this.preparer.prepare(provider, target, (lease, reason) => {
                if (this.prepared.get(projectId)?.relay !== lease) {
                    return;
                }
                this.drop(projectId);
                this.announce(failed(projectId, provider.id, reason));
            });

            if (generation !== this.generationOf(projectId)) {
                // A bind or control came between: this placement may be of the old state, so it is not kept.
                prepared.relay?.end();

                return { projectId, environment: provider.id, state: 'running', ready: false };
            }
            this.prepared.set(projectId, prepared);
            this.ready.set(projectKey(projectId), true);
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
        this.installs.delete(projectId);
        this.drop(projectId);
    }

    private readyStatus(projectId: string): EnvironmentStatus {
        const placement = this.prepared.get(projectId)?.placement;
        const install = this.installs.get(projectId);
        const status: EnvironmentStatus = { projectId, environment: this.bindingOf(projectId), state: 'running', ready: true };

        if (placement === undefined) {
            return status;
        }
        if (!placement.sharesSignIn) {
            status.detail = `${placement.title} does not show this machine's account folders, so the CLIs inside use their own sign-in. Recreate it to share them.`;
        }

        return {
            ...status,
            clis: this.agents.clis().map((cli) => ({
                kind: cli.kind,
                title: cli.title,
                installed: placement.clis.has(cli.executable),
                installable: cli.install !== null
            })),
            ...(install === undefined ? {} : { install })
        };
    }

    private controllingStatus(projectId: string, environment: string, action: EnvironmentAction): EnvironmentStatus {
        return { projectId, environment, state: controlState(action), ready: false, busy: true };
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

        // Out of the map first, so the relay's end is no news about a placement still in use, and whoever keeps something
        // running inside hears it before the way there is let go of.
        this.prepared.delete(projectId);
        this.ready.set(projectKey(projectId), false);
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

function controlKey(projectId: string, environment: string): string {
    return `${projectId}\0${environment}`;
}

/* The end of a reason, where a failed build or command says why, within what the wire carries. */
function shortDetail(detail: string): string {
    return detail.length <= MAX_ENVIRONMENT_DETAIL ? detail : `...${detail.slice(3 - MAX_ENVIRONMENT_DETAIL)}`;
}

function failed(projectId: string, environment: string | null, reason: unknown): EnvironmentStatus {
    return { projectId, environment, state: 'failed', ready: false, detail: shortDetail(errorText(reason)) };
}

/* `late` gets what the work still answers after the deadline passed. */
function withDeadline<Value>(work: Promise<Value>, ms: number, reason: string, late?: (value: Value) => void): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const passed = new Promise<never>((_done, reject) => {
        timer = setTimeout(() => {
            reject(new Error(reason));
            // Its failure was told by the race.
            void work.then(late, () => undefined);
        }, ms);
    });

    return Promise.race([work, passed]).finally(() => clearTimeout(timer));
}
