import { realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { posix } from 'node:path';
import { spawnChatProcess, type SpawnChatProcess } from '@adecore/agents/chat';
import { isWithin } from '@adecore/utils/path';
import { ANSWER_TIMEOUT_MS, type EnvironmentManageAction } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import { AgentsInside } from './agents-inside.ts';
import { EnvironmentBindings } from './bindings.ts';
import type { Mount } from './boot.ts';
import { BoundGuests, type BoundFiles } from './bound-files.ts';
import { shortDetail } from './bounded-output.ts';
import { ChatStarts } from './chat-starts.ts';
import { startGuestFs } from './guest-client.ts';
import type { InsideProcess } from './inside-process.ts';
import { InsideRunner } from './inside-runner.ts';
import { InsideStarts, type InsideTerminal, type TerminalStart } from './inside-starts.ts';
import { EnvironmentInstalls } from './installs.ts';
import { InstanceGuests, type InstanceFiles, type StartFileGuest } from './instance-files.ts';
import { InstanceMounts } from './instance-mounts.ts';
import { LocatedFiles, type InstanceHost, type ReadyInstance } from './located-files.ts';
import { rootsOf, type InsideLocation } from './location.ts';
import { PlaceResolver, type PlacedStart, type SeenFolder } from './place-resolver.ts';
import type { LivesInside, Placement, PlaceLookup } from './placement.ts';
import { EnvironmentPreparer, type Prepared } from './preparer.ts';
import {
    controlState,
    type EnvironmentAction,
    type EnvironmentAgents,
    type EnvironmentInstance,
    type EnvironmentProvider,
    type EnvironmentProviders,
    type EnvironmentStatus,
    type EnvironmentTarget
} from './provider.ts';
import { ReadySignal } from './ready-signal.ts';
import { ownerOfNode, type StartOwner } from './start-owner.ts';
import { EnvironmentUnits, type LocatedProject, type Unit } from './units.ts';
import { WorkPlaces, type WritingProject } from './work-places.ts';
import { InsideWorktreeRoots } from './worktree-roots.ts';

// Status, prepare and relay together end within the wait of the request that asked, so the person reads the machine's reason.
const READY_DEADLINE_MS = ANSWER_TIMEOUT_MS - 5_000;
// A terminal's create waits for its environment and then writes its variables inside, both within the create's own wait.
const TERMINAL_DEADLINE_MS = ANSWER_TIMEOUT_MS - 2_000;

export interface EnvironmentsOptions {
    // `$RUIMTE_HOME/environments.json`; absent keeps the bindings in memory, as a test does.
    path?: string;
    // `$RUIMTE_HOME/environment-worktrees.json`, the worktree root decided for each folder inside; absent keeps them in memory.
    worktreesPath?: string;
    // `$RUIMTE_HOME/environment-mounts.json`, the folders here each instance was seen to show; absent keeps them in memory.
    mountsPath?: string;
    startFs?: StartFileGuest;
    spawn?: SpawnChatProcess;
    connect(port: number): Socket;
    // The project's folder now, on this machine or inside its instance; null for a project it does not know.
    folderOf(projectId: string): string | null;
    // The projects that hold a node, a chat or a view now.
    projectsHolding(nodeId: string): readonly string[];
    // The projects of this machine that live inside an instance, open or not.
    located(): readonly LocatedProject[];
    // The machine's own variables, which a launch's are compared to so only what it added goes inside.
    machineEnv: Readonly<Record<string, string | undefined>>;
    log(message: string): void;
}

/* Where a terminal runs, settled within one deadline: the terminal inside, ready to spawn, or why it cannot. */
export type TerminalPlace = { kind: 'machine' } | { kind: 'inside'; terminal: InsideTerminal } | { kind: 'blocked'; reason: string };

/* The files of a unit as programs inside have them: all of an instance's, or the folders of a bound project it shows. */
type UnitFiles = { kind: 'instance'; files: InstanceFiles } | { kind: 'bound'; files: BoundFiles };

interface ReadyUnit extends Prepared {
    reach: UnitFiles;
}

/* How a unit is, before it is told to a project of it. */
type UnitStatus = Omit<EnvironmentStatus, 'projectId' | 'environment' | 'location'>;

/*
 * The environments of this machine: which project runs in which, whether each is ready, and how a process gets
 * inside. A binding is a person's and lives under `$RUIMTE_HOME`, never in `project.json`, which an agent with a
 * shell could rewrite to leave the environment. A bound project whose environment is not ready runs nothing on the
 * machine instead: its start is refused with the reason. A project that lives inside an instance (its location, in the
 * registry) runs there by that, with its own path as its cwd, and its files are reached through `files`.
 *
 * What is made ready, started and stopped is a unit (`units.ts`): a bound folder, or an instance with every project that
 * lives in it. Every bind and control moves the unit's generation, and a refresh that started before it throws its result away,
 * so a slow answer about the old state never marks the new one ready.
 */
export class Environments implements InstanceHost {
    /* Whether each unit is ready, for whoever keeps something running inside. */
    readonly ready = new ReadySignal();
    /* The files of every project, on the machine or inside. */
    readonly files: LocatedFiles;
    /* Where the commands Ruimte runs for a project run. */
    readonly work: WorkPlaces;
    /* How each kind of chat starts where its project runs. */
    readonly chats: ChatStarts;
    private readonly options: EnvironmentsOptions;
    private readonly bindings: EnvironmentBindings;
    private readonly instanceMounts: InstanceMounts;
    private readonly units: EnvironmentUnits;
    private readonly guests: InstanceGuests;
    private readonly boundGuests: BoundGuests;
    private readonly worktreeRoots: InsideWorktreeRoots;
    private readonly agents: AgentsInside;
    private readonly starts: InsideStarts;
    private readonly preparer: EnvironmentPreparer;
    private readonly places: PlaceResolver;
    private readonly installs: EnvironmentInstalls;
    private readonly prepared = new Map<PlaceKey, ReadyUnit>();
    private readonly refreshing = new Map<PlaceKey, { generation: number; done: Promise<UnitStatus> }>();
    private readonly generations = new Map<PlaceKey, number>();
    // By unit and environment: a project bound elsewhere meanwhile has nothing to do with the control of the one before.
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    // Why a unit is not ready, for the reason a refused start gives.
    private readonly failures = new Map<PlaceKey, string>();
    private readonly growthListeners = new Set<() => void>();
    // What `insideFolders` answered when the projects last changed.
    private counted: ReadonlySet<string> = new Set();
    private readonly endings: (() => void)[] = [];
    private source: EnvironmentProviders | null = null;

    constructor(options: EnvironmentsOptions) {
        this.options = options;
        const spawn = options.spawn ?? spawnChatProcess;
        const runner = new InsideRunner(spawn, options.machineEnv);

        this.bindings = new EnvironmentBindings(options.path);
        this.instanceMounts = new InstanceMounts(options.mountsPath);
        this.units = new EnvironmentUnits(this.bindings, () => options.located());
        this.worktreeRoots = new InsideWorktreeRoots(options.worktreesPath);
        const startFs = options.startFs ?? startGuestFs;
        this.boundGuests = new BoundGuests(runner, startFs);
        this.guests = new InstanceGuests(runner, startFs, this.worktreeRoots, options.log);
        this.files = new LocatedFiles(this, this.guests, runner, this.worktreeRoots);
        this.agents = new AgentsInside(options.machineEnv);
        this.starts = new InsideStarts(runner, this.agents, options.log);
        this.preparer = new EnvironmentPreparer(runner, this.agents, options.connect, options.log);
        this.places = new PlaceResolver(this.bindings, this.units, {
            prepared: (key) => this.prepared.get(key)?.placement,
            failure: (key) => this.failures.get(key),
            title: (environment) => this.provider(environment)?.title ?? environment,
            livesAt: (key, projectId) => this.livesAt(key, projectId)
        });
        this.work = new WorkPlaces({
            unreadable: this.bindings.unreadable,
            unitOf: (projectId) => this.units.of(projectId),
            writing: () => this.writing(),
            lookupAt: (location) => this.files.lookupAt(location),
            boundFiles: (key) => {
                const reach = this.prepared.get(key)?.reach;

                return reach?.kind === 'bound' ? reach.files : undefined;
            },
            notReady: (unit) => this.places.notReady(unit),
            settled: async (key) => await this.refreshing.get(key)?.done
        });
        this.installs = new EnvironmentInstalls(runner, this.agents, {
            settled: async (key) => {
                await this.refreshing.get(key)?.done;

                return this.prepared.get(key)?.placement;
            },
            replace: (key, placement, next) => {
                const prepared = this.prepared.get(key);

                if (prepared?.placement !== placement) {
                    return false;
                }
                prepared.placement = next;

                return true;
            },
            changed: (key) => {
                const unit = this.units.all().find((each) => each.key === key);

                // One that is not ready has a status of its own, and its reason stands.
                if (unit !== undefined && this.prepared.has(key)) {
                    this.announce(unit, this.readyStatus(key));
                }
            }
        });
        this.chats = new ChatStarts(
            {
                ownerOf: (chatId) => this.ownerOf(chatId),
                placeNow: (start) => this.placeNow(start),
                boundTitle: (owner) => this.boundTitle(owner)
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
        for (const key of [...this.prepared.keys()]) {
            this.drop(key);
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

    list(): { id: string; title: string; description: string; actions: EnvironmentManageAction[]; instances: boolean }[] {
        return (this.source?.environments() ?? []).map(({ id, title, description, actions, instances }) => ({
            id,
            title,
            description,
            actions: [...actions],
            instances: instances !== null
        }));
    }

    /* The environments that say they fit a project's folder, for a picker to offer first. */
    async detect(project: Omit<EnvironmentTarget, 'shares'>): Promise<string[]> {
        const target = { ...project, shares: this.agents.shares() };
        const fits = await Promise.all(
            (this.source?.environments() ?? []).map(async (provider) => ((await provider.detect(target).catch(() => false)) ? provider.id : null))
        );

        return fits.filter((id): id is string => id !== null);
    }

    /* The instances a project can live in, as the provider lists them; none for a provider that lists none. */
    async instances(environment: string): Promise<EnvironmentInstance[]> {
        const provider = this.provider(environment);

        if (provider === null) {
            throw new Error(`No environment ${environment} on this machine`);
        }

        return provider.instances === null ? [] : await provider.instances();
    }

    /* The project's environment: the one it lives in, or the one a person bound its folder to. */
    bindingOf(projectId: string): string | null {
        return this.units.of(projectId)?.environment ?? null;
    }

    /* The environment a folder of this machine is linked to, ready or not; null for one that is not and for a project that lives inside. */
    linkOf(projectId: string): { environment: string; title: string } | null {
        const unit = this.units.of(projectId);

        return unit?.kind === 'bound' ? { environment: unit.environment, title: this.titleOf(unit) } : null;
    }

    /* The instance a project lives in; null for a folder on the machine. */
    locationOf(projectId: string): InsideLocation | null {
        return this.units.locationOf(projectId);
    }

    /* The instance the files of a project are in; null for a folder on the machine, bound or not. */
    placeOf(projectId: string): PlaceKey | null {
        const location = this.locationOf(projectId);

        return location === null ? null : this.units.at(location).key;
    }

    /* The projects that live in an instance. */
    projectsIn(place: PlaceKey): string[] {
        return this.units.livingIn(place).map((project) => project.projectId);
    }

    /* A person's choice; null runs the project on the machine again. Processes already running stay where they are. */
    async bind(projectId: string, environment: string | null): Promise<EnvironmentStatus> {
        if (this.locationOf(projectId) !== null) {
            throw new Error('This project lives inside its environment, so it runs nowhere else');
        }
        if (environment !== null && this.provider(environment) === null) {
            throw new Error(`No environment ${environment} on this machine`);
        }
        this.bindings.set(projectId, environment);
        if (environment !== null) {
            this.insideGrew();
        }
        this.installs.stop(projectKey(projectId));
        this.invalidate(projectKey(projectId));
        this.work.moved(projectKey(projectId));

        return await this.refresh(projectId);
    }

    async control(projectId: string, action: EnvironmentAction): Promise<EnvironmentStatus> {
        const unit = this.units.of(projectId);
        const provider = unit === null ? null : this.provider(unit.environment);
        const target = unit === null ? null : this.targetOf(unit);

        if (unit === null || provider === null || target === null) {
            throw new Error('This project runs on the machine, with no environment to start or stop');
        }
        if ((action === 'rebuild' || action === 'remove') && !provider.actions.includes(action)) {
            throw new Error(`${provider.title} cannot ${action} itself`);
        }
        const control = controlKey(unit);

        if (this.controlling.has(control)) {
            throw new Error(`${provider.title} is already starting or stopping`);
        }
        this.installs.stop(unit.key);
        this.invalidate(unit.key);
        this.controlling.set(control, action);
        this.announce(unit, controllingStatus(action));
        let failure: UnitStatus | null = null;

        try {
            await provider.control(target, action);
        } catch (e) {
            failure = failed(e);
        }
        this.controlling.delete(control);

        // Bound elsewhere while it ran: how it ended is no news about the environment the project has now.
        if (this.units.isCurrent(unit)) {
            this.invalidate(unit.key);
            if (failure !== null) {
                this.announce(unit, failure);

                return this.statusFor(unit, projectId, failure);
            }
        }

        return await this.refresh(projectId);
    }

    /*
     * Installs a CLI in the project's ready environment with its provider's own install line, as the user programs run as
     * there. It answers at once; how it ended comes as `environment.changed`, with the CLIs found inside afterwards.
     */
    install(projectId: string, kind: string): EnvironmentStatus {
        const unit = this.units.of(projectId);

        if (unit === null) {
            throw new Error('This project runs on the machine, with no environment to install in');
        }
        this.installs.start(unit.key, kind, this.prepared.get(unit.key)?.placement);
        const status = this.readyStatus(unit.key);

        this.announce(unit, status);

        return this.statusFor(unit, projectId, status);
    }

    /* Asks the provider and, when it runs, makes it ready. */
    async refresh(projectId: string): Promise<EnvironmentStatus> {
        const unit = this.units.of(projectId);

        if (unit === null) {
            const status: EnvironmentStatus = {
                projectId,
                environment: null,
                ...(this.bindings.unreadable === null ? { state: 'unknown', ready: false } : failed(this.bindings.unreadable))
            };

            this.tell([status]);

            return status;
        }

        return this.statusFor(unit, projectId, await this.refreshUnit(unit));
    }

    /* Asks the provider again every time: an environment stopped outside Ruimte is not ready any more. */
    status(projectId: string): Promise<EnvironmentStatus> {
        return this.refresh(projectId);
    }

    /* Whether a running extension defines the project's environment, which a start or stop needs. */
    serves(projectId: string): boolean {
        return this.providerOf(projectId) !== null;
    }

    /* Whether the provider of the project's environment can do this beyond start and stop. */
    offers(projectId: string, action: EnvironmentManageAction): boolean {
        return this.providerOf(projectId)?.actions.includes(action) ?? false;
    }

    isControlling(projectId: string): boolean {
        const unit = this.units.of(projectId);

        return unit !== null && this.controlling.has(controlKey(unit));
    }

    /* Whose start of a node, a chat or a session it is; `named` is the project a client says it is for, refused when another holds the node. */
    ownerOf(nodeId: string, named?: string): StartOwner {
        return ownerOfNode(
            this.options.projectsHolding(nodeId),
            named,
            (projectId) => this.options.folderOf(projectId) !== null || this.locationOf(projectId) !== null
        );
    }

    /* The folder of a process that runs already, as the machine (null) or an instance has it. */
    folderAt(start: PlacedStart, place: PlaceKey | null): SeenFolder {
        return this.places.folderAt(start, place);
    }

    /* Where a start runs, from what is known now; what a chat's start, which cannot wait, goes by. */
    placeNow(start: PlacedStart): PlaceLookup {
        return this.places.placeNow(start);
    }

    /* Where a start runs, after making its environment ready when that is not known to be: what every start that can wait asks. */
    async place(start: PlacedStart): Promise<PlaceLookup> {
        const { owner } = start;
        const unit = owner.kind === 'project' ? this.units.of(owner.projectId) : null;

        if (unit !== null && !this.prepared.has(unit.key)) {
            await this.refreshUnit(unit);
        }

        return this.placeNow(start);
    }

    /* What reaches a process inside that its caller starts itself through the placement's exec prefix, under the pid file this names. */
    processIn(placement: Placement, id: string): InsideProcess {
        return this.starts.process(id, placement);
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

    /* Whether a process inside an environment can write any folder of this machine, or may: a file that will not read says nothing. */
    mayWriteHere(): boolean {
        return this.bindings.unreadable !== null || this.bindings.projects().length > 0 || this.instanceMounts.any();
    }

    /*
     * The folders of this machine a process inside an environment can write, by their real paths: that of every bound project,
     * and what its environments, and the instances a project lives in, were seen to show in a way that can be written. Null
     * while a file that says so will not read, since nobody can tell then.
     */
    insideFolders(): string[] | null {
        if (this.bindings.unreadable !== null || this.instanceMounts.unreadable) {
            return null;
        }

        const ofInstances = this.options.located().flatMap(({ location }) => this.instanceMounts.of(this.units.at(location).key));

        return [...new Set([...this.writing().flatMap(({ folders }) => folders), ...ofInstances.map(realOf)])];
    }

    /* Every bound project with the folders of this machine its environments can write, its own first. */
    private writing(): WritingProject[] {
        return this.bindings.projects().map((projectId) => {
            // The folder of a project that lives inside is a path there, whatever the same path is here.
            const folder = this.locationOf(projectId) === null ? this.options.folderOf(projectId) : null;
            const own = folder === null ? null : realOf(folder);

            return { projectId, own, folders: [...new Set([...(own === null ? [] : [own]), ...this.bindings.foldersOf(projectId).map(realOf)])] };
        });
    }

    /*
     * The projects of this machine are others than before, or lie elsewhere. One that came to live in an instance makes what
     * that shows count, also when the instance is ready already and tells nothing new, and a bound one may have another folder.
     */
    projectsChanged(): void {
        const before = this.counted;
        const folders = this.insideFolders();

        this.counted = new Set(folders ?? []);
        if (folders?.some((folder) => !before.has(folder)) === true) {
            this.insideGrew();
        }
    }

    /* Whenever a folder of this machine more can be written inside, for whoever keeps a program running in one of them. */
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
    private showed(unit: Unit, { shares }: EnvironmentTarget, mounts: readonly Mount[]): void {
        const writable = mounts.filter((mount) => mount.as === undefined).flatMap(({ host }) => [host, realOf(host)]);

        if (unit.kind === 'bound' ? this.bindings.showed(unit.projectId, writable) : this.instanceMounts.showed(unit.key, writable)) {
            this.insideGrew();
        }
        const copied = mounts.some((mount) => mount.as === 'copy' && shares.some((share) => isWithin(mount.host, share.host)));

        if (unit.kind === 'bound') {
            // Of the one that was asked: its answer may land after the project was bound elsewhere.
            this.bindings.showedAccounts(unit.projectId, unit.environment, copied);
        } else {
            this.instanceMounts.showedAccounts(unit.key, copied);
        }
        // After the news: a write that fails ends the preparation, and what runs in a new folder has to stop all the same.
        (unit.kind === 'bound' ? this.bindings : this.instanceMounts).save();
    }

    /* What to run once the daemon lets go of the environments. */
    onDispose(run: () => void): void {
        this.endings.push(run);
    }

    /* The instance a project lives in as it is now, or why it is not ready. */
    instanceAt(location: InsideLocation): ReadyInstance | { notReady: string } {
        const unit = this.units.at(location);
        const prepared = this.prepared.get(unit.key);

        return prepared?.reach.kind === 'instance' ? { placement: prepared.placement, files: prepared.reach.files } : { notReady: this.places.notReady(unit) };
    }

    refreshAt(location: InsideLocation): Promise<unknown> {
        return this.refreshUnit(this.units.at(location));
    }

    /* Ends every relay and file guest; the environments themselves keep running, as a person left them. */
    dispose(): void {
        this.installs.dispose();
        for (const key of [...this.prepared.keys()]) {
            this.drop(key);
        }
        this.preparer.dispose();
        this.endings.splice(0).forEach((run) => run());
    }

    /* What the environment of a start's project is called, ready or not; null for a project that runs on the machine. */
    private boundTitle(owner: StartOwner): string | null {
        const environment = owner.kind === 'project' ? this.bindingOf(owner.projectId) : null;

        return environment === null ? null : (this.provider(environment)?.title ?? environment);
    }

    private refreshAll(): void {
        for (const unit of this.units.all()) {
            void bestEffort(`Refreshing the environment ${unit.key}`, this.refreshUnit(unit));
        }
    }

    /* One refresh at a time per unit and generation, every caller sharing it. */
    private refreshUnit(unit: Unit): Promise<UnitStatus> {
        const generation = this.generationOf(unit.key);
        const running = this.refreshing.get(unit.key);

        if (running !== undefined && running.generation === generation) {
            return running.done;
        }

        const done = this.refreshNow(unit, generation).finally(() => {
            if (this.refreshing.get(unit.key)?.done === done) {
                this.refreshing.delete(unit.key);
            }
        });

        this.refreshing.set(unit.key, { generation, done });

        return done;
    }

    private async refreshNow(unit: Unit, generation: number): Promise<UnitStatus> {
        const provider = this.provider(unit.environment);
        const target = this.targetOf(unit);
        const action = this.controlling.get(controlKey(unit));

        if (action !== undefined) {
            // A start or stop under way says how it ended itself; asking now would only report the middle of it.
            return controllingStatus(action);
        }
        if (provider === null || target === null) {
            this.drop(unit.key);

            return this.settle(unit, generation, {
                state: 'unknown',
                ready: false,
                detail: target === null ? 'The project is not open on this machine' : 'Its extension is not running'
            });
        }

        try {
            return await withDeadline(this.makeReady(unit, generation, provider, target), READY_DEADLINE_MS, `${provider.title} did not answer in time`);
        } catch (e) {
            const status = failed(e);

            if (generation !== this.generationOf(unit.key)) {
                return status;
            }
            // Moved on, so whatever a refresh past its deadline still prepares is thrown away when it lands.
            this.invalidate(unit.key);
            this.announce(unit, status);

            return status;
        }
    }

    private async makeReady(unit: Unit, generation: number, provider: EnvironmentProvider, target: EnvironmentTarget): Promise<UnitStatus> {
        const { state, detail } = await provider.status(target);
        const reported: UnitStatus = {
            state,
            ready: false,
            ...(detail === undefined ? {} : { detail: shortDetail(detail) })
        };

        // Bound or controlled since: what is ready now is not this answer's to take away.
        if (generation !== this.generationOf(unit.key)) {
            return reported;
        }
        if (state !== 'running') {
            this.drop(unit.key);

            return this.settle(unit, generation, reported);
        }
        if (this.prepared.get(unit.key)?.instance !== provider.instance) {
            this.drop(unit.key);
            const prepared = await this.prepare(unit, provider, target);

            if (generation !== this.generationOf(unit.key)) {
                // A bind or control came between: this placement may be of the old state, so it is not kept.
                letGo(prepared);

                return { state: 'running', ready: false };
            }
            this.prepared.set(unit.key, prepared);
            if (prepared.reach.kind === 'instance') {
                this.watchGuest(unit, prepared, prepared.reach.files);
            }
            this.ready.set(unit.key, true);
            if (unit.kind === 'bound') {
                this.work.moved(unit.key);
            }
        } else {
            this.reopenBound(unit.key, target);
        }

        return this.settle(unit, generation, this.readyStatus(unit.key));
    }

    private async prepare(unit: Unit, provider: EnvironmentProvider, target: EnvironmentTarget): Promise<ReadyUnit> {
        const prepared = await this.preparer.prepare(
            provider,
            target,
            (mounts) => this.showed(unit, target, mounts),
            (lease, reason) => {
                if (this.prepared.get(unit.key)?.relay === lease) {
                    this.lose(unit, reason);
                }
            }
        );

        if (unit.kind === 'bound') {
            return { ...prepared, reach: this.openBound(unit.key, prepared.placement, target) };
        }

        try {
            const folders = this.units.livingIn(unit.key).map((project) => project.folder);

            return { ...prepared, reach: { kind: 'instance', files: await this.guests.open(unit.key, prepared.placement, prepared.home, folders) } };
        } catch (e) {
            prepared.relay?.end();
            throw e;
        }
    }

    private openBound(key: PlaceKey, placement: Placement, target: EnvironmentTarget): UnitFiles {
        return { kind: 'bound', files: this.boundGuests.open(key, placement, target, () => this.work.moved(key)) };
    }

    /* Tries again to reach the folders of a bound project, whose terminals ran on meanwhile. Asked for by a refresh alone, so a guest that keeps failing never loops. */
    private reopenBound(key: PlaceKey, target: EnvironmentTarget): void {
        const prepared = this.prepared.get(key);

        if (prepared?.reach.kind === 'bound' && prepared.reach.files.isClosed) {
            prepared.reach = this.openBound(key, prepared.placement, target);
        }
    }

    /* A file guest that ends takes the instance out of ready, as a relay does; the next start that waits makes it ready again. */
    private watchGuest(unit: Unit, prepared: ReadyUnit, files: InstanceFiles): void {
        void files.fs.ended.then((reason) => {
            if (this.prepared.get(unit.key) === prepared) {
                this.lose(unit, `Its files cannot be reached: ${reason}`);
            }
        });
    }

    /* Something a ready unit needs ended by itself. */
    private lose(unit: Unit, reason: string): void {
        this.drop(unit.key);
        this.announce(unit, failed(reason));
    }

    /* Announces a status only while nothing changed the unit since the refresh began. */
    private settle(unit: Unit, generation: number, status: UnitStatus): UnitStatus {
        if (generation === this.generationOf(unit.key)) {
            this.announce(unit, status);
        }

        return status;
    }

    private livesAt(key: PlaceKey, projectId: string): LivesInside | { missing: string } {
        const folder = this.units.livingIn(key).find((project) => project.projectId === projectId)?.folder;

        if (folder === undefined) {
            return { missing: 'This project' };
        }

        return this.isMissing(key, folder) ? { missing: folder } : { hostCwd: process.cwd(), folders: rootsOf(folder, this.worktreeRoots.rootOf(key, folder)) };
    }

    private isMissing(key: PlaceKey, folder: string): boolean {
        const reach = this.prepared.get(key)?.reach;

        return reach?.kind === 'instance' && reach.files.missing.has(posix.resolve(folder));
    }

    private provider(id: string): EnvironmentProvider | null {
        return this.source?.environments().find((provider) => provider.id === id) ?? null;
    }

    private providerOf(projectId: string): EnvironmentProvider | null {
        const environment = this.bindingOf(projectId);

        return environment === null ? null : this.provider(environment);
    }

    /* What the provider is asked about; null for a bound project that is not open here. An instance goes by the first project that lives in it. */
    private targetOf(unit: Unit): EnvironmentTarget | null {
        const shares = this.agents.shares();

        if (unit.kind === 'instance') {
            const [first] = this.units.livingIn(unit.key);

            return { projectId: first?.projectId ?? '', folder: first?.folder ?? '/', instance: unit.location.instance, shares };
        }

        const folder = this.options.folderOf(unit.projectId);

        return folder === null ? null : { projectId: unit.projectId, folder, shares };
    }

    private generationOf(key: PlaceKey): number {
        return this.generations.get(key) ?? 0;
    }

    /*
     * What a bind or a control does first: whatever was ready or under way about the unit is no longer true. An install is
     * left alone: a status that failed says nothing about the installer inside, and only a bind and a control end it.
     */
    private invalidate(key: PlaceKey): void {
        this.generations.set(key, this.generationOf(key) + 1);
        this.drop(key);
    }

    private readyStatus(key: PlaceKey): UnitStatus {
        const placement = this.prepared.get(key)?.placement;
        const install = this.installs.of(key);
        const status: UnitStatus = { state: 'running', ready: true };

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

    /* What a control under way is announced as, and what its request answers. */
    controllingStatus(projectId: string, environment: string, action: EnvironmentAction): EnvironmentStatus {
        const unit = this.units.of(projectId);
        const status = controllingStatus(action);

        return unit === null ? { projectId, environment, ...status } : this.statusFor(unit, projectId, status);
    }

    /* The placements of providers that are gone or were defined again, which may run a different exec than the one prepared. */
    private dropReplaced(): void {
        for (const [key, prepared] of [...this.prepared]) {
            if (this.provider(prepared.placement.environment)?.instance !== prepared.instance) {
                this.drop(key);
            }
        }
    }

    private drop(key: PlaceKey): void {
        const prepared = this.prepared.get(key);

        // Out of the map first, so the relay's end is no news about a placement still in use, and whoever keeps something
        // running inside hears it before the way there is let go of.
        this.prepared.delete(key);
        this.ready.set(key, false);
        if (prepared !== undefined) {
            letGo(prepared);
            if (prepared.reach.kind === 'bound') {
                this.work.moved(key);
            }
        }
    }

    /* Tells every project of the unit how it is now. */
    private announce(unit: Unit, status: UnitStatus): void {
        if (status.state === 'failed' && status.detail !== undefined) {
            this.failures.set(unit.key, status.detail);
        } else {
            this.failures.delete(unit.key);
        }

        const projects = unit.kind === 'bound' ? [unit.projectId] : this.units.livingIn(unit.key).map((project) => project.projectId);

        this.tell(projects.map((projectId) => this.statusFor(unit, projectId, status)));
    }

    private tell(statuses: readonly EnvironmentStatus[]): void {
        for (const listener of this.listeners) {
            statuses.forEach((status) => listener(status));
        }
    }

    /* A unit's status as one project of it reads it, which is not ready while its own folder is not inside. */
    private statusFor(unit: Unit, projectId: string, status: UnitStatus): EnvironmentStatus {
        const told: EnvironmentStatus = { projectId, environment: unit.environment, ...status };

        // What a person has to know before the environment is rebuilt or removed, in any state.
        if (this.accountsCopied(unit)) {
            told.accountsCopied = true;
        }
        if (unit.kind === 'bound') {
            return told;
        }
        told.location = { ...unit.location };

        const lives = status.ready ? this.livesAt(unit.key, projectId) : null;

        return lives !== null && 'missing' in lives ? { ...told, ready: false, detail: `${lives.missing} is not inside ${this.titleOf(unit)}` } : told;
    }

    private accountsCopied(unit: Unit): boolean {
        return unit.kind === 'instance' ? this.instanceMounts.accountsCopied(unit.key) : this.bindings.accountsCopied(unit.projectId, unit.environment);
    }

    private titleOf(unit: Unit): string {
        return this.provider(unit.environment)?.title ?? unit.environment;
    }
}

/* Ends what a placement holds inside. */
function letGo({ reach, relay }: ReadyUnit): void {
    if (reach.kind === 'instance') {
        reach.files.fs.end();
    } else {
        reach.files.end();
    }
    relay?.end();
}

function realOf(folder: string): string {
    try {
        return realpathSync(folder);
    } catch {
        return folder;
    }
}

function controlKey(unit: Unit): string {
    return `${unit.key}\0${unit.environment}`;
}

function controllingStatus(action: EnvironmentAction): UnitStatus {
    return { state: controlState(action), ready: false, busy: true };
}

function failed(reason: unknown): UnitStatus {
    return { state: 'failed', ready: false, detail: shortDetail(errorText(reason)) };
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
