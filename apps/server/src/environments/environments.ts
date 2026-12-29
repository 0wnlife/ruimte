import { realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { CodedError } from '@adecore/agents';
import { spawnChatProcess, type SpawnChatProcess } from '@adecore/agents/chat';
import { isWithin } from '@adecore/utils/path';
import { ANSWER_TIMEOUT_MS, MAX_ENVIRONMENT_PATH, MAX_WORKTREES_INSIDE, type EnvironmentManageAction } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { UnknownEnvironment, type ProjectEnvironment } from '../disk/project-environment.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { Standings } from '../disk/standing-inside.ts';
import { errorText } from '../error-text.ts';
import { AgentsInside } from './agents-inside.ts';
import { EnvironmentBindings, type RememberedWorktrees } from './bindings.ts';
import type { Mount } from './boot.ts';
import { BoundGuests, type BoundFiles, type StartFileGuest } from './bound-files.ts';
import { shortDetail } from './bounded-output.ts';
import { ChatStarts } from './chat-starts.ts';
import { DiscardCheck, DiscardError, type BoundProject, type CheckedDiscard, type InsideWork } from './discard-check.ts';
import { startGuestFs } from './guest-client.ts';
import type { InsideProcess } from './inside-process.ts';
import { InsideRunner } from './inside-runner.ts';
import { InsideStarts, type InsideTerminal, type TerminalStart } from './inside-starts.ts';
import { EnvironmentInstalls } from './installs.ts';
import { PlaceResolver, type PlacedStart } from './place-resolver.ts';
import type { Placement, PlaceLookup } from './placement.ts';
import { EnvironmentPreparer, MACHINE_NETWORK, type Prepared } from './preparer.ts';
import {
    controlState,
    type EnvironmentAction,
    type EnvironmentAgents,
    type EnvironmentProvider,
    type EnvironmentProviders,
    type EnvironmentStatus,
    type EnvironmentTarget
} from './provider.ts';
import { ReadySignal } from './ready-signal.ts';
import { ownerOfNode, type StartOwner } from './start-owner.ts';
import { WorkPlaces, type WritingProject } from './work-places.ts';
import { InsideWorktreeRoots, standingWorktrees } from './worktree-roots.ts';

// Status, prepare and relay together end within the wait of the request that asked, so the person reads the machine's reason.
const READY_DEADLINE_MS = ANSWER_TIMEOUT_MS - 5_000;
// A terminal's create waits for its environment and then writes its variables inside, both within the create's own wait.
const TERMINAL_DEADLINE_MS = ANSWER_TIMEOUT_MS - 2_000;

export interface EnvironmentsOptions {
    // `$RUIMTE_HOME/environments.json`; absent keeps the bindings in memory, as a test does.
    path?: string;
    // `$RUIMTE_HOME/environment-worktrees.json`, absent for the same reason.
    worktreesPath?: string;
    spawn?: SpawnChatProcess;
    // Starts the file guest of a bound project; absent, the one that runs inside over an exec.
    startFs?: StartFileGuest;
    connect(port: number): Socket;
    // The project's folder on this machine now; null for a project it does not know.
    folderOf(projectId: string): string | null;
    // The projects that hold a node, a chat or a view now.
    projectsHolding(nodeId: string): readonly string[];
    // What a rebuild or a removal would lose.
    insideWork: InsideWork;
    // The machine's own variables, which a launch's are compared to so only what it added goes inside.
    machineEnv: Readonly<Record<string, string | undefined>>;
    log(message: string): void;
}

/* Where a terminal runs, settled within one deadline: the terminal inside, ready to spawn, or why it cannot. */
export type TerminalPlace = { kind: 'machine' } | { kind: 'inside'; terminal: InsideTerminal } | { kind: 'blocked'; reason: string };

/* What the programs of a project have around them: the network their servers listen on, and inside also their home folder. */
export type Surroundings = { kind: 'machine'; network: string } | { kind: 'inside'; network: string; home: string } | { kind: 'not-ready'; reason: string };

/* Where the work of a project runs once it can: what a program finds there and how its files are reached. */
export type ReadyWork =
    | { kind: 'ready'; surroundings: Exclude<Surroundings, { kind: 'not-ready' }>; fs: ProjectFs }
    | Extract<Surroundings, { kind: 'not-ready' }>;

/* A project whose environment is ready, with the way git and the searches reach its folders inside. */
interface ReadyProject extends Prepared {
    files: BoundFiles;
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
    /* Where the commands Ruimte runs for a project run. */
    readonly work: WorkPlaces;
    /* How each kind of chat starts where its project runs. */
    readonly chats: ChatStarts;
    private readonly options: EnvironmentsOptions;
    private readonly bindings: EnvironmentBindings;
    // One for every project, so a place that was unknown before is no other place now; null while the bindings read.
    private readonly unknown: UnknownEnvironment | null;
    private readonly guests: BoundGuests;
    private readonly agents: AgentsInside;
    private readonly starts: InsideStarts;
    private readonly preparer: EnvironmentPreparer;
    private readonly places: PlaceResolver;
    private readonly installs: EnvironmentInstalls;
    private readonly discards: DiscardCheck;
    private readonly prepared = new Map<string, ReadyProject>();
    // Which environment an agent was last started in, for those inside one. It keeps running there when its project moves.
    private readonly agentsIn = new Map<string, string>();
    private readonly refreshing = new Map<string, { generation: number; done: Promise<EnvironmentStatus> }>();
    private readonly generations = new Map<string, number>();
    private readonly runner: InsideRunner;
    // By project and environment: a project bound elsewhere meanwhile has nothing to do with the control of the one before.
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    // Why a bound project is not ready, for the reason a refused start gives.
    private readonly failures = new Map<string, string>();
    private readonly growthListeners = new Set<() => void>();
    private readonly endings: (() => void)[] = [];
    private source: EnvironmentProviders | null = null;

    constructor(options: EnvironmentsOptions) {
        this.options = options;
        const spawn = options.spawn ?? spawnChatProcess;
        const runner = new InsideRunner(spawn, options.machineEnv);

        this.runner = runner;
        this.bindings = new EnvironmentBindings(options.path);
        this.unknown = this.bindings.unreadable === null ? null : new UnknownEnvironment(this.bindings.unreadable);
        this.guests = new BoundGuests(runner, options.startFs ?? startGuestFs, new InsideWorktreeRoots(options.worktreesPath));
        this.agents = new AgentsInside(options.machineEnv);
        this.starts = new InsideStarts(runner, this.agents, options.log);
        this.preparer = new EnvironmentPreparer(runner, this.agents, options.connect, options.log);
        this.places = new PlaceResolver(this.bindings, {
            prepared: (projectId) => this.prepared.get(projectId)?.placement,
            failure: (projectId) => this.failures.get(projectId) ?? this.controlled(projectId),
            title: (environment) => this.provider(environment)?.title ?? environment
        });
        this.work = new WorkPlaces({
            unreadable: this.bindings.unreadable,
            isBound: (projectId) => this.bindings.of(projectId) !== null,
            writing: () => this.writing(),
            files: (projectId) => this.prepared.get(projectId)?.files,
            notReady: (projectId) => this.places.notReady(projectId),
            listedWorktrees: (projectId, repository, worktrees, more) => this.listedWorktrees(projectId, repository, worktrees, more),
            environmentOf: (projectId) => this.bindings.of(projectId),
            remembered: () => this.bindings.everyWorktreeInside(),
            titleOf: (environment) => this.provider(environment)?.title ?? environment,
            settled: async (projectId) => await this.refreshing.get(projectId)?.done
        });
        this.installs = new EnvironmentInstalls(runner, this.agents, {
            settled: async (projectId) => {
                await this.refreshing.get(projectId)?.done;

                return this.prepared.get(projectId)?.placement;
            },
            replace: (projectId, placement, next) => {
                const prepared = this.prepared.get(projectId);

                if (prepared?.placement !== placement) {
                    return false;
                }
                prepared.placement = next;

                return true;
            },
            changed: (projectId) => {
                // One that is not ready has a status of its own, and its reason stands.
                if (this.prepared.has(projectId)) {
                    this.announce(this.readyStatus(projectId));
                }
            }
        });
        this.discards = new DiscardCheck({
            work: options.insideWork,
            bound: () => this.bindings.projects().filter((projectId) => options.folderOf(projectId) !== null),
            bindingOf: (projectId) => this.bindingOf(projectId),
            titleOf: (environment) => this.provider(environment)?.title ?? environment,
            status: (projectId) => this.status(projectId),
            placementOf: (projectId) => this.prepared.get(projectId)?.placement,
            lastContainerOf: (projectId) => this.bindings.containerOf(projectId),
            execOf: async (projectId) => {
                const [provider, target] = [this.boundProvider(projectId), this.targetOf(projectId)];

                if (provider === null || target === null) {
                    throw new Error('its extension is not running');
                }

                return await provider.exec(target, { tty: false });
            },
            remembered: () => this.bindings.everyWorktreeInside(),
            standingIn: (placement, paths) => standingWorktrees(runner, placement, paths)
        });
        this.chats = new ChatStarts(
            {
                ownerOf: (chatId) => this.ownerOf(chatId),
                placeNow: (start) => this.placeNow(start),
                boundTitle: (owner) => this.boundTitle(owner),
                started: (chatId, environment) => this.startedIn(chatId, environment)
            },
            this.starts,
            spawn
        );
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

    /*
     * The environment a project belongs to, by its provider and id, ready or not; null for one that runs on the machine. What
     * a yes to a command counts for. While nobody can read the bindings it is unknown for every project.
     */
    environmentOf(projectId: string): ProjectEnvironment {
        return this.unknown ?? this.bindingOf(projectId);
    }

    /* The same for whoever owns a start; one of no project has its place decided when it starts. */
    environmentOfOwner(owner: StartOwner): ProjectEnvironment {
        return owner.kind === 'project' ? this.environmentOf(owner.projectId) : null;
    }

    /* The environment the agent of a node was started in, which stays the same when its project moves; null for the machine. */
    environmentOfAgent(nodeId: string): string | null {
        return this.agentsIn.get(nodeId) ?? null;
    }

    private startedIn(nodeId: string, environment: string | null): void {
        if (environment === null) {
            this.agentsIn.delete(nodeId);
        } else {
            this.agentsIn.set(nodeId, environment);
        }
    }

    /* The environment a project is linked to, ready or not, as a person knows it; null for one that runs on the machine. */
    linkOf(projectId: string): { environment: string; title: string } | null {
        const environment = this.bindingOf(projectId);

        return environment === null ? null : { environment, title: this.provider(environment)?.title ?? environment };
    }

    /* A person's choice; null runs the project on the machine again. Processes already running stay where they are. */
    async bind(projectId: string, environment: string | null): Promise<EnvironmentStatus> {
        if (environment !== null && this.provider(environment) === null) {
            throw new Error(`No environment ${environment} on this machine`);
        }
        this.bindings.set(projectId, environment);
        if (environment !== null) {
            this.insideGrew();
        }
        this.installs.stop(projectId);
        this.invalidate(projectId);
        this.work.moved(projectKey(projectId));

        return await this.refresh(projectId);
    }

    /* A person deleted the project, so nothing of it counts for the others any more. What is left of it inside stays there. */
    forget(projectId: string): void {
        this.bindings.forget(projectId);
        this.installs.stop(projectId);
        this.invalidate(projectId);
        this.failures.delete(projectId);
        this.work.moved(projectKey(projectId));
    }

    /* Starts, stops or restarts it, which keeps what is inside. */
    async control(projectId: string, action: Exclude<EnvironmentAction, EnvironmentManageAction>): Promise<EnvironmentStatus> {
        const environment = this.bindingOf(projectId);

        return await this.run(projectId, action, environment === null ? [] : [{ projectId, environment }]);
    }

    /* Whether a rebuild or a removal loses work, for `discard` to go on with at once; throws a `DiscardError` when it does or nobody can tell. */
    checkDiscard(projectId: string): Promise<CheckedDiscard> {
        return this.discards.check(projectId);
    }

    /*
     * Rebuilds or removes it, which only what `checkDiscard` answered lets through. What may have changed since is looked at
     * again before anything runs, and a refusal is thrown at once and not in the answer.
     */
    discard(checked: CheckedDiscard, action: EnvironmentManageAction): Promise<EnvironmentStatus> {
        this.discards.confirm(checked);
        if (checked.together.some(({ projectId }) => this.isControlling(projectId))) {
            throw new CodedError('environment-busy', 'The environment is already starting or stopping, for another project in it');
        }

        return this.run(checked.projectId, action, checked.together);
    }

    /* The status for a person about to rebuild or remove it, with everything in the container that goes along, or why that is refused now. */
    async beforeDiscard(projectId: string): Promise<EnvironmentStatus> {
        const environment = this.bindingOf(projectId);

        if (environment === null) {
            return await this.status(projectId);
        }

        // The check waits for this very answer, and no longer than a person's request does.
        let known: EnvironmentStatus = { projectId, environment, state: 'unknown', ready: false };
        const asked = this.status(projectId).then((status) => {
            known = status;
        });

        // A refusal does not wait for it.
        asked.catch(() => undefined);

        try {
            const { together } = await this.checkDiscard(projectId);

            await asked;

            return this.withLosses(
                known,
                together.map((each) => each.projectId)
            );
        } catch (e) {
            if (e instanceof DiscardError) {
                return { ...this.withLosses(known), discardRefused: e.message };
            }

            throw e;
        }
    }

    /*
     * `together` are the projects it is done to, the one that asks included, each with the environment it is in now, since one may be
     * bound elsewhere by the time it ended. All of them are under the control for as long as it runs.
     */
    private async run(projectId: string, action: EnvironmentAction, together: readonly BoundProject[]): Promise<EnvironmentStatus> {
        const provider = this.boundProvider(projectId);
        const target = this.targetOf(projectId);

        if (provider === null || target === null) {
            throw new Error('This project runs on the machine, with no environment to start or stop');
        }
        if ((action === 'rebuild' || action === 'remove') && !provider.actions.includes(action)) {
            throw new Error(`${provider.title} cannot ${action} itself`);
        }
        if (together.some((each) => this.controlling.has(controlKey(each.projectId, each.environment)))) {
            throw new Error(`${provider.title} is already starting or stopping`);
        }
        for (const each of together) {
            this.installs.stop(each.projectId);
            this.invalidate(each.projectId);
            this.controlling.set(controlKey(each.projectId, each.environment), action);
            this.announce(this.controllingStatus(each.projectId, each.environment, action));
        }
        let failure: EnvironmentStatus | null = null;

        try {
            await provider.control(target, action);
        } catch (e) {
            failure = failed(projectId, provider.id, e);
        }
        for (const each of together) {
            this.controlling.delete(controlKey(each.projectId, each.environment));
        }
        const lost = failure === null && (action === 'rebuild' || action === 'remove') ? together.flatMap((each) => this.bindings.lostWorktrees(each)) : [];

        this.saveSeen();
        for (const each of together) {
            if (each.projectId !== projectId && this.bindingOf(each.projectId) === each.environment) {
                this.invalidate(each.projectId);
                void bestEffort(`Refreshing the environment of ${each.projectId}`, this.refreshWithout(each.projectId, lost));
            }
        }

        // Bound elsewhere while it ran: how it ended is no news about the environment the project has now.
        if (this.bindingOf(projectId) === provider.id) {
            this.invalidate(projectId);
            if (failure !== null) {
                this.announce(failure);

                return this.withLosses(failure);
            }
        }

        return await this.refreshWithout(projectId, lost);
    }

    /* Makes it ready again, and has git there forget the worktrees of the project that went with the environment before. */
    private async refreshWithout(projectId: string, lost: readonly RememberedWorktrees[]): Promise<EnvironmentStatus> {
        const status = await this.refresh(projectId);

        if (status.ready) {
            for (const { repository, paths, environment } of lost.filter((each) => each.projectId === projectId && each.environment === status.environment)) {
                await bestEffort(`Forgetting the worktrees that went with ${environment}`, this.options.insideWork.forgetGone(projectId, repository, paths));
            }
        }

        return status;
    }

    /*
     * Installs a CLI in the project's ready environment with its provider's own install line, as the user programs run as
     * there. It answers at once; how it ended comes as `environment.changed`, with the CLIs found inside afterwards.
     */
    install(projectId: string, kind: string): EnvironmentStatus {
        this.installs.start(projectId, kind, this.prepared.get(projectId)?.placement);
        const status = this.readyStatus(projectId);

        this.announce(status);

        return this.withLosses(status);
    }

    /* Asks the provider and, when it runs, makes it ready: one at a time per project and generation, every caller sharing it. */
    refresh(projectId: string): Promise<EnvironmentStatus> {
        const generation = this.generationOf(projectId);
        const running = this.refreshing.get(projectId);

        if (running !== undefined && running.generation === generation) {
            return running.done;
        }

        const done = this.refreshNow(projectId, generation)
            .then((status) => this.withLosses(status))
            .finally(() => {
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
     * What a program of the project finds around it, after making a bound environment ready that is not known to be. With
     * `anew` its provider is asked whatever is known, since one that stopped outside Ruimte may still pass for ready. It never
     * starts one.
     */
    async surroundingsOf(projectId: string, { anew = false } = {}): Promise<Surroundings> {
        if (this.bindings.unreadable !== null) {
            return { kind: 'not-ready', reason: this.bindings.unreadable };
        }
        if (this.bindingOf(projectId) !== null && (anew || !this.prepared.has(projectId))) {
            await this.refresh(projectId);
        }

        const prepared = this.prepared.get(projectId);

        if (this.bindingOf(projectId) === null) {
            return { kind: 'machine', network: MACHINE_NETWORK };
        }

        return prepared === undefined
            ? { kind: 'not-ready', reason: this.places.notReady(projectId) }
            : { kind: 'inside', network: prepared.network, home: prepared.home };
    }

    /*
     * `surroundingsOf` and the way to the files of the project together, for work that needs both. A launch needs no files, and
     * asks for its surroundings alone.
     */
    async readyWorkOf(projectId: string): Promise<ReadyWork> {
        for (;;) {
            const environment = this.environmentOf(projectId);
            // First, since it makes ready what nobody knows to be, and the files only wait for what is being made ready.
            const surroundings = await this.surroundingsOf(projectId);
            const work = surroundings.kind === 'not-ready' ? surroundings : await this.work.of(projectId);

            // A person moved the project in between, so the two may be of different places.
            if (this.environmentOf(projectId) !== environment) {
                continue;
            }
            if (surroundings.kind === 'not-ready') {
                return surroundings;
            }

            return work.kind === 'not-ready' ? work : { kind: 'ready', surroundings, fs: work.fs };
        }
    }

    /* What reaches a process inside that its caller starts itself through the placement's exec prefix, under the pid file this names. */
    processIn(placement: Placement, id: string): InsideProcess {
        return this.starts.process(id, placement);
    }

    /*
     * Makes the environment of a start ready, and the way to its files, for a check before the start that reads them. What
     * could not be made ready is told by whoever asks for it next.
     */
    async readyFiles(owner: StartOwner): Promise<void> {
        if (owner.kind !== 'project' || this.bindingOf(owner.projectId) === null) {
            return;
        }

        if (this.prepared.get(owner.projectId)?.files.isClosed !== false) {
            await this.refresh(owner.projectId);
        }

        await this.prepared.get(owner.projectId)?.files.whenSettled();
    }

    /*
     * A terminal, its environment made ready and its variables written inside, all within one deadline. With `agent`, the
     * kind of the CLI it starts, a terminal whose environment lacks that CLI does not start.
     */
    async placeTerminal(start: PlacedStart & TerminalStart): Promise<TerminalPlace> {
        const placing = async (): Promise<TerminalPlace> => {
            const lookup = await this.place(start);
            const environment = lookup.kind === 'inside' ? lookup.placement.environment : null;

            if (lookup.kind !== 'blocked' && start.onlyIn !== undefined && start.onlyIn !== environment) {
                return { kind: 'blocked', reason: 'This project runs somewhere else than where this was approved.' };
            }
            if (lookup.kind !== 'blocked') {
                this.startedIn(start.sessionId, environment);
            }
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

    /* Whether any project is bound, or may be: a file of bindings that will not read says nothing. */
    hasBound(): boolean {
        return this.bindings.unreadable !== null || this.bindings.projects().length > 0;
    }

    /*
     * The folders of this machine a process inside an environment can write, by their real paths: that of every bound project,
     * and what its environments were seen to show in a way that can be written. Null while the file of bindings will not read, since nobody can tell then.
     */
    insideFolders(): string[] | null {
        if (this.bindings.unreadable !== null) {
            return null;
        }

        return [...new Set(this.writing().flatMap(({ folders }) => folders))];
    }

    /* Every bound project with the folders of this machine its environments can write, its own first. */
    private writing(): WritingProject[] {
        return this.bindings.projects().map((projectId) => {
            const folder = this.options.folderOf(projectId);
            const own = folder === null ? null : realOf(folder);

            return { projectId, own, folders: [...new Set([...(own === null ? [] : [own]), ...this.bindings.foldersOf(projectId).map(realOf)])] };
        });
    }

    /* Whenever a project is bound or its environment shows another folder, for whoever keeps a program running in one of them. */
    onInsideGrew(listener: () => void): () => void {
        this.growthListeners.add(listener);

        return () => {
            this.growthListeners.delete(listener);
        };
    }

    private insideGrew(): void {
        for (const listener of this.growthListeners) {
            listener();
        }
    }

    /*
     * The real path is taken once, now, and kept beside the given one: the environment goes on with the folder it mounted,
     * while a process inside can point a link on the way there elsewhere.
     */
    private showed({ projectId, shares }: EnvironmentTarget, environment: string, mounts: readonly Mount[]): void {
        const writable = mounts.filter((mount) => mount.as === undefined).flatMap(({ host }) => [host, realOf(host)]);

        if (this.bindings.showed(projectId, writable)) {
            this.insideGrew();
        }
        // Of the one that was asked: its answer may land after the project was bound elsewhere.
        this.bindings.showedAccounts(
            projectId,
            environment,
            mounts.some((mount) => mount.as === 'copy' && shares.some((share) => isWithin(mount.host, share.host)))
        );
        // After the news: a write that fails ends the preparation, and what runs in a new folder has to stop all the same.
        this.bindings.save();
    }

    /* What to run once the daemon lets go of the environments. */
    onDispose(run: () => void): void {
        this.endings.push(run);
    }

    /* Ends every relay and file guest; the environments themselves keep running, as a person left them. */
    dispose(): void {
        this.installs.dispose();
        for (const projectId of [...this.prepared.keys()]) {
            this.drop(projectId);
        }
        this.preparer.dispose();
        this.endings.splice(0).forEach((run) => run());
    }

    /* What the environment of a start's project is called, ready or not; null for a project that runs on the machine. */
    private boundTitle(owner: StartOwner): string | null {
        return owner.kind === 'project' ? (this.linkOf(owner.projectId)?.title ?? null) : null;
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
            const prepared = await this.preparer.prepare(
                provider,
                target,
                (mounts) => this.showed(target, provider.id, mounts),
                (lease, reason) => {
                    if (this.prepared.get(projectId)?.relay !== lease) {
                        return;
                    }
                    this.drop(projectId);
                    this.announce(failed(projectId, provider.id, reason));
                }
            );

            if (generation !== this.generationOf(projectId)) {
                // A bind or control came between: this placement may be of the old state, so it is not kept.
                prepared.relay?.end();

                return { projectId, environment: provider.id, state: 'running', ready: false };
            }
            this.prepared.set(projectId, { ...prepared, files: this.open(projectId, prepared, target) });
            this.bindings.ranIn(projectId, prepared.placement.container);
            this.saveSeen();
            this.ready.set(projectKey(projectId), true);
            this.work.moved(projectKey(projectId));
        } else {
            this.reopen(projectId, target);
        }

        return this.settle(generation, this.readyStatus(projectId));
    }

    private open(projectId: string, prepared: Prepared, target: EnvironmentTarget): BoundFiles {
        const key = projectKey(projectId);

        return this.guests.open(key, prepared, target, () => this.work.moved(key));
    }

    /*
     * Tries again to reach the folders of a project whose terminals ran on meanwhile. Asked for by a refresh alone, so a guest
     * that keeps failing never loops.
     */
    private reopen(projectId: string, target: EnvironmentTarget): void {
        const prepared = this.prepared.get(projectId);

        if (prepared?.files.isClosed === true) {
            prepared.files = this.open(projectId, prepared, target);
        }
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

    /*
     * Whatever was ready or being made ready for the project is no longer true. An install is left alone: a status that failed
     * says nothing about the installer inside, and only a bind and a control end it.
     */
    private invalidate(projectId: string): void {
        this.generations.set(projectId, this.generationOf(projectId) + 1);
        this.drop(projectId);
    }

    /* With what a person has to know before the environment is rebuilt or removed, in any state. */
    private withLosses(status: EnvironmentStatus, together: readonly string[] = [status.projectId]): EnvironmentStatus {
        const { accountsCopied: _copied, worktreesInside: _worktrees, ...rest } = status;
        const { projectId, environment } = rest;

        if (environment === null) {
            return rest;
        }

        const worktrees = together
            .flatMap((each) => this.bindings.worktreesInside(each, this.bindingOf(each) ?? environment))
            .filter((path) => path.length <= MAX_ENVIRONMENT_PATH)
            .slice(0, MAX_WORKTREES_INSIDE);

        return {
            ...rest,
            ...(this.bindings.accountsCopied(projectId, environment) ? { accountsCopied: true } : {}),
            ...(worktrees.length === 0 ? {} : { worktreesInside: worktrees })
        };
    }

    /* Asks the container about the worktrees git listed and those remembered, and remembers what it says. */
    private async listedWorktrees(projectId: string, repository: string, worktrees: readonly string[], more: boolean): Promise<Standings> {
        const environment = this.bindingOf(projectId);
        const placement = this.prepared.get(projectId)?.placement;

        if (environment === null || placement === undefined) {
            return new Map();
        }

        const paths = [...new Set([...this.bindings.worktreesOf(projectId, environment, repository), ...worktrees])];
        const inside = paths.map((path) => readInsideOnly(path)?.path ?? path);
        const answers = paths.length === 0 ? null : await standingWorktrees(this.runner, placement, inside).catch(() => null);

        // Of the container before, when it was replaced meanwhile.
        if (this.prepared.get(projectId)?.placement !== placement) {
            return new Map();
        }

        const standing: Standings = answers === null ? new Map() : new Map(paths.map((path, index) => [path, answers.get(inside[index]!) ?? 'unknown']));

        this.bindings.listedWorktrees(projectId, environment, repository, { worktrees, standing, more });
        this.saveSeen();

        return standing;
    }

    /* What was only seen costs no answer when it cannot be written: it counts until a restart, and the next write takes it along. */
    private saveSeen(): void {
        try {
            this.bindings.save();
        } catch (e) {
            this.options.log(`Writing down what is known of an environment failed: ${errorText(e)}`);
        }
    }

    private readyStatus(projectId: string): EnvironmentStatus {
        const placement = this.prepared.get(projectId)?.placement;
        const install = this.installs.of(projectId);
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
                installable: this.agents.installLineOf(cli) !== null
            })),
            ...(install === undefined ? {} : { install })
        };
    }

    /* What is being done to the project's environment, for the reason a start gives that has to wait for it. */
    private controlled(projectId: string): string | undefined {
        const environment = this.bindingOf(projectId);
        const action = environment === null ? undefined : this.controlling.get(controlKey(projectId, environment));

        return action === undefined ? undefined : `it is ${CONTROLLED[action]}. Try again once that is done.`;
    }

    /* What a control under way is announced as, and what its request answers. */
    controllingStatus(projectId: string, environment: string, action: EnvironmentAction): EnvironmentStatus {
        return this.withLosses({ projectId, environment, state: controlState(action), ready: false, busy: true });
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
        if (prepared !== undefined) {
            prepared.files.end();
            prepared.relay?.end();
            this.work.moved(projectKey(projectId));
        }
    }

    private announce(status: EnvironmentStatus): void {
        if (status.state === 'failed' && status.detail !== undefined) {
            this.failures.set(status.projectId, status.detail);
        } else {
            this.failures.delete(status.projectId);
        }
        const told = this.withLosses(status);

        for (const listener of this.listeners) {
            listener(told);
        }
    }
}

function realOf(folder: string): string {
    try {
        return realpathSync(folder);
    } catch {
        return folder;
    }
}

const CONTROLLED: Record<EnvironmentAction, string> = {
    start: 'starting',
    stop: 'stopping',
    restart: 'restarting',
    rebuild: 'being rebuilt',
    remove: 'being removed'
};

function controlKey(projectId: string, environment: string): string {
    return `${projectId}\0${environment}`;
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
