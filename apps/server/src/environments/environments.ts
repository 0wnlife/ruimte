import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { spawnChatProcess, type ChatSpawnOptions, type SpawnChatProcess } from '@adecore/agents/chat';
import type { LaunchDecorator } from '@adecore/agents/providers';
import { ANSWER_TIMEOUT_MS, type AgentKind } from '@ruimte/contracts';
import { z } from 'zod';
import { defaultConfigFolder, hookPathIn, mergeHooks } from '../agents/install.ts';
import { bestEffort } from '../best-effort.ts';
import { hostFs, type ProjectFs } from '../disk/project-fs.ts';
import { errorText } from '../error-text.ts';
import { JsonFileStore } from '../json-file-store.ts';
import {
    bootArgs,
    type CliHome,
    exportScript,
    FIND_CLIS_SCRIPT,
    forwardedEnv,
    heldInside,
    INSIDE_TEMP,
    INSTALL_SCRIPT,
    hostPath,
    integrationArgs,
    insideArg,
    insideCommand,
    insidePath,
    isWithin,
    pidFileOf,
    PREPARE_SCRIPT,
    preparedOf,
    removeArgs,
    shareInside,
    signInEnv,
    stdinLine,
    stopArgs,
    type BootRun,
    type Mount,
    type ShellIntegration
} from './boot.ts';
import { startGuestFs, type StartGuestFsOptions } from './guest-client.ts';
import { locationKey, LocationNotReady, repositoryOf, rootsOf, type InsideLocation, type ProjectFsSource, type WorktreeRootOf } from './location.ts';
import { Relay, type RelayLease, relayGuestArgs, SharedRelays } from './relay.ts';
import { InsideWorktreeRoots, WORKTREE_PROBE_SCRIPT } from './worktree-roots.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

export type EnvironmentState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'unknown';
export type EnvironmentAction = 'start' | 'stop' | 'restart' | EnvironmentManageAction;
// What only some providers can do, each listed on the provider: recreate it from its configuration, or delete what start created.
export type EnvironmentManageAction = 'rebuild' | 'remove';
export type InsideSignal = 'INT' | 'HUP' | 'TERM' | 'KILL';

/* A host folder the machine asks an environment to show inside, at a POSIX path the machine chose (`shareInside`). */
export interface EnvironmentShare {
    host: string;
    inside: string;
}

/* The project an environment is asked about. */
export interface EnvironmentTarget {
    // Empty when the machine asks about an instance no project lives in yet.
    projectId: string;
    // The project folder on the machine, or its path inside for a project that lives in `instance`.
    folder: string;
    // The instance (`instances`) a project lives in; absent for a folder project bound to the environment.
    instance?: string;
    // The config folders of the CLIs' accounts on this machine, which a provider that binds folders shows at `inside`, so
    // a CLI there signs in as Ruimte's account does here. Only folders that exist.
    shares: readonly EnvironmentShare[];
}

/* One agent CLI Ruimte drives, as its provider describes it. */
export interface EnvironmentCli {
    kind: string;
    title: string;
    // The name its launches start it by, looked for on the PATH inside.
    executable: string;
    // The provider's own install line for Linux; null for a CLI it gives none for.
    install: string | null;
    home: CliHome | null;
}

/* The agent CLIs and their accounts, known once the providers are; the environments are made before them. */
export interface EnvironmentAgents {
    clis(): readonly EnvironmentCli[];
    // Every account's config folder on this machine, the default accounts' included, with the kind of CLI it is for.
    accountFolders(): readonly { kind: string; folder: string }[];
}

/* A CLI as an environment's status shows it. */
export interface EnvironmentCliStatus {
    kind: string;
    title: string;
    installed: boolean;
    installable: boolean;
}

/* An install of a CLI inside, under way or how it ended. */
export interface EnvironmentInstall {
    kind: string;
    state: 'installing' | 'failed';
    detail?: string;
}

/*
 * One kind of environment, as an extension defines it (`defineEnvironment`): how to tell its state, start and stop it,
 * the command that runs a program inside, and which host folders it shows there. Everything else is the machine's.
 */
export interface EnvironmentProvider {
    readonly id: string;
    // Moves each time the extension defines it again (a restart, a new version), so a placement of the one before is dropped.
    readonly instance: number;
    readonly title: string;
    readonly description: string;
    // The exec prefix hands the rest to a shell as one string (`ssh host`), so the command inside goes quoted into one argument.
    readonly joinsArguments: boolean;
    // What it can do beyond start, stop and restart; `control` is only asked for one of these when it is listed.
    readonly actions: readonly EnvironmentManageAction[];
    // `host`: its loopback is the machine's (a container on the host network), so nothing is relayed.
    network(target: EnvironmentTarget): Promise<'isolated' | 'host'>;
    detect(target: EnvironmentTarget): Promise<boolean>;
    status(target: EnvironmentTarget): Promise<{ state: EnvironmentState; detail?: string }>;
    control(target: EnvironmentTarget, action: EnvironmentAction): Promise<void>;
    exec(target: EnvironmentTarget, options: { tty: boolean }): Promise<string[]>;
    mounts(target: EnvironmentTarget): Promise<Mount[]>;
    // The instances a project can live in (running containers, ssh hosts); null for a provider that lists none, which
    // supports only folders on the machine it mounts.
    readonly instances: (() => Promise<EnvironmentInstance[]>) | null;
}

/* One instance as its provider lists it. */
export interface EnvironmentInstance {
    id: string;
    title: string;
    detail?: string;
}

/* Where the providers come from: the extension host, which adds and drops them as extensions start and stop. */
export interface EnvironmentProviders {
    environments(): readonly EnvironmentProvider[];
    onEnvironmentsChanged(listener: () => void): () => void;
}

export interface EnvironmentStatus {
    projectId: string;
    environment: string | null;
    state: EnvironmentState;
    // Whether processes started now run inside: running, with its relay and hooks in place.
    ready: boolean;
    detail?: string;
    // Which CLIs a ready environment has inside.
    clis?: EnvironmentCliStatus[];
    install?: EnvironmentInstall;
    // The instance of a project inside.
    location?: InsideLocation;
}

/* What a process started inside needs, settled once the environment is ready. */
export interface Placement {
    readonly environment: string;
    readonly title: string;
    readonly tty: readonly string[];
    readonly pipe: readonly string[];
    readonly joinsArguments: boolean;
    readonly mounts: readonly Mount[];
    // The PATH of a login shell inside, which a program Ruimte starts there without a shell gets too.
    readonly path: string;
    // The executables of the CLIs that PATH finds.
    readonly clis: ReadonlySet<string>;
    // Whether every account folder the machine asked for is inside.
    readonly sharesSignIn: boolean;
}

/* Where a folder's processes run: on the machine, inside a ready environment, or nowhere until a person starts it. */
/* `hostCwd` is where its exec client runs on the machine, for a project inside whose cwd means nothing here; null runs it in its own folder. */
/* `roots` are the folders inside of a project that lives there (its path and worktree root), whose paths go in as they are; none for a mounted one. */
export type PlaceLookup =
    | { kind: 'machine' }
    | { kind: 'inside'; placement: Placement; cwd: string; hostCwd: string | null; roots: readonly string[] }
    | { kind: 'blocked'; reason: string };

/* A terminal inside: its program on the machine, and what reaches the process inside. */
export interface InsideTerminal {
    shell: string;
    args: string[];
    // Where its exec client runs on the machine, when its cwd is a path only inside has.
    hostCwd?: string;
    // For a folder of the machine bound to the environment: the folder here a path inside stands for (`hostPath` in boot.ts).
    hostPath?(path: string): string | null;
    stop(signal: InsideSignal): void;
    // The process inside ended: its pid file goes, so a later stop can never reach another process with that pid.
    ended(): void;
    // The terminal never started: its variable file, which holds its hook token, goes.
    discard(): void;
}

// Only the environment per project: the folder is the project index's at every lookup, so a moved project is never matched by an old path.
const BindingsSchema = z.record(z.string(), z.object({ environment: z.string() }));
type Bindings = z.infer<typeof BindingsSchema>;

// One short program inside; an exec that hangs, or an ssh that asks for a password, must not hold a start forever.
const RUN_TIMEOUT_MS = 15_000;
// A CLI's installer downloads it first, so it gets far longer; it reports how it ended as `environment.changed`.
const INSTALL_TIMEOUT_MS = 10 * 60_000;
// Status, prepare and relay together end within the wait of the request that asked, so the person reads the machine's reason.
const READY_DEADLINE_MS = ANSWER_TIMEOUT_MS - 5_000;
// A terminal's create waits for its environment and then writes its variables inside, both within the create's own wait.
const TERMINAL_DEADLINE_MS = ANSWER_TIMEOUT_MS - 2_000;

// The CLIs whose hooks go inside whether their folder is there yet; another one's only where its folder already is.
const ALWAYS_HOOKED: readonly AgentKind[] = ['claude', 'codex'];
const HOOKED: readonly AgentKind[] = ['claude', 'codex', 'grok', 'copilot', 'antigravity'];

/* A project that lives inside an instance, as the registry holds it. */
export interface LocatedProject {
    projectId: string;
    location: InsideLocation;
    // Its path inside.
    folder: string;
}

/* The file guest of an instance, as `prepare` starts it (`startGuestFs`). */
export interface FileGuest extends ProjectFs {
    readonly ended: Promise<string>;
    end(): void;
    allow(roots: readonly string[]): Promise<void>;
}

export type StartFileGuest = (options: StartGuestFsOptions) => Promise<FileGuest>;

export interface EnvironmentsOptions {
    // `$RUIMTE_HOME/environments.json`; absent keeps the bindings in memory, as a test does.
    path?: string;
    // `$RUIMTE_HOME/environment-worktrees.json`, the worktree root decided for each folder inside; absent keeps them in memory.
    worktreesPath?: string;
    spawn?: SpawnChatProcess;
    connect(port: number): Socket;
    // The project's folder on this machine now; null for a project it does not know.
    folderOf(projectId: string): string | null;
    // The projects that live inside an instance, read from the registry at every lookup; none when absent.
    located?(): readonly LocatedProject[];
    // The project a node runs in (the one a person placed it in, else its canvas's); null for one no project holds.
    projectOfNode?(nodeId: string): string | null;
    // Where the exec client of a process inside runs on the machine, since a path inside means nothing here.
    hostCwd?: string;
    startFs?: StartFileGuest;
    // The machine's own variables, which a launch's are compared to so only what it added goes inside.
    machineEnv: Readonly<Record<string, string | undefined>>;
    log(message: string): void;
}

interface Prepared {
    // Replaced, not changed, when an install finds a CLI it did not have, so a process placed before keeps what it was given.
    placement: Placement;
    // Its hold on the relay of its network inside, which other placements in that network share.
    relay: RelayLease | null;
    // The provider's `instance` it was made with.
    instance: number;
    // An instance's file guest; none for a folder project bound to an environment, whose files are on the machine.
    fs: FileGuest | null;
    // The paths of projects inside that were not there when it was made ready.
    missing: Set<string>;
    // The home folder of the user processes run as inside, where worktrees go when beside a folder they cannot.
    home: string;
    // What two placements share that listen on the same loopback: `machine` on the machine's own network.
    network: string;
}

/*
 * What is made ready, started and stopped as one: a folder project bound to an environment, keyed by its id, or an
 * instance of an environment, keyed by `inside:<environment>/<instance>`, which every project living in it shares.
 */
interface Unit {
    key: string;
    environment: string;
    location: InsideLocation | null;
    // The bound project's id; empty for an instance, whose status each of its projects reads with its own id (`forProject`).
    projectId: string;
}

/* Where a terminal of a folder runs, settled within one deadline: the terminal inside, ready to spawn, or why it cannot. */
export type TerminalPlace = { kind: 'machine' } | { kind: 'inside'; terminal: InsideTerminal } | { kind: 'blocked'; reason: string };

// What `environment.browse` lists of one folder at most.
const BROWSE_LIMIT = 5000;
const BROWSE_SCRIPT =
    'd="$1"; [ -z "$d" ] && d="$HOME"; cd -- "$d" 2>/dev/null || { echo "$d is no folder" >&2; exit 3; }; pwd -P; for e in * .[!.]* ..?*; do [ -d "$e" ] && printf "%s\\0" "$e"; done; exit 0';

/*
 * The environments of this machine: which project runs in which, whether each is ready, and how a process gets
 * inside. A binding is a person's and lives under `$RUIMTE_HOME`, never in `project.json`, which an agent with a
 * shell could rewrite to leave the environment. A bound project whose environment is not ready runs nothing on the
 * machine instead: its start is refused with the reason.
 *
 * A project that lives inside an instance (its location, in the registry) is bound to it by that: its processes run
 * there with its own path as their cwd, and its files are reached through the instance's file guest (`fsAt`).
 *
 * Every bind and control moves the unit's generation, and a refresh that started before it throws its result away,
 * so a slow answer about the old state never marks the new one ready.
 */
export class Environments implements ProjectFsSource {
    private readonly options: EnvironmentsOptions;
    private readonly store: JsonFileStore<Bindings>;
    private readonly bindings: Bindings;
    private readonly prepared = new Map<string, Prepared>();
    private readonly refreshing = new Map<string, { generation: number; done: Promise<EnvironmentStatus> }>();
    private readonly generations = new Map<string, number>();
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    private readonly readyListeners = new Set<(key: string) => void>();
    // Why a unit is not ready, for the reason a refused start gives.
    private readonly failures = new Map<string, string>();
    private readonly installs = new Map<string, EnvironmentInstall>();
    // The project a chat's start named for its cwd (`place`), which its synchronous spawn, given only the cwd, goes by.
    private readonly hints = new Map<string, string>();
    private readonly spawn: SpawnChatProcess;
    private readonly startFs: StartFileGuest;
    private readonly relays = new SharedRelays();
    private readonly worktreeRoots: InsideWorktreeRoots;
    // Where each placement holds a shell integration's files, by the script that wrote them; a write that failed is tried again.
    private readonly integrations = new WeakMap<Placement, Map<string, Promise<string | null>>>();
    private source: EnvironmentProviders | null = null;
    private agents: EnvironmentAgents | null = null;
    private port: number | null = null;

    constructor(options: EnvironmentsOptions) {
        this.options = options;
        this.store = new JsonFileStore(options.path, BindingsSchema, 'every project runs on the machine');
        this.bindings = this.store.read() ?? {};
        this.spawn = options.spawn ?? spawnChatProcess;
        this.startFs = options.startFs ?? startGuestFs;
        this.worktreeRoots = new InsideWorktreeRoots(options.worktreesPath);
    }

    /* Where the worktrees of a folder inside an instance go, keyed by the instance's file system (`ProjectFs.key`). */
    readonly worktreeRootOf: WorktreeRootOf = (place, path) => this.worktreeRoots.rootOf(place, path);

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
        this.agents = agents;
        for (const key of [...this.prepared.keys()]) {
            this.drop(key);
        }
        this.refreshAll();
    }

    /* The machine's port, known once it serves; the relay carries connections to it. */
    serving(port: number): void {
        this.port = port;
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
        const target = { ...project, shares: this.shares() };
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

    /* The project's environment: its location's, or the one a person bound its folder to. */
    bindingOf(projectId: string): string | null {
        return this.locationOf(projectId)?.environment ?? this.bindings[projectId]?.environment ?? null;
    }

    /* The instance a project lives in; null for a folder on the machine. */
    locationOf(projectId: string): InsideLocation | null {
        const located = this.located().find((project) => project.projectId === projectId);

        return located === undefined ? null : located.location;
    }

    /* A person's choice; null runs the project on the machine again. Processes already running stay where they are. */
    async bind(projectId: string, environment: string | null): Promise<EnvironmentStatus> {
        if (this.locationOf(projectId) !== null) {
            throw new Error('This project lives inside its environment, so it runs nowhere else');
        }
        if (environment !== null && this.provider(environment) === null) {
            throw new Error(`No environment ${environment} on this machine`);
        }
        this.invalidate(projectId);
        if (environment === null) {
            delete this.bindings[projectId];
        } else {
            this.bindings[projectId] = { environment };
        }
        this.store.write(this.bindings);

        return await this.status(projectId);
    }

    async control(projectId: string, action: EnvironmentAction): Promise<EnvironmentStatus> {
        const unit = this.unitOf(projectId);
        const provider = unit === null ? null : this.provider(unit.environment);

        if (unit === null || provider === null) {
            throw new Error('This project runs on the machine, with no environment to start or stop');
        }

        const target = this.targetOf(unit);

        if ((action === 'rebuild' || action === 'remove') && !provider.actions.includes(action)) {
            throw new Error(`${provider.title} cannot ${action} itself`);
        }
        if (this.controlling.has(unit.key)) {
            throw new Error(`${provider.title} is already starting or stopping`);
        }
        this.invalidate(unit.key);
        this.controlling.set(unit.key, action);
        this.announce(unit, this.controllingStatus(unit, action));
        try {
            await provider.control(target, action);
        } catch (e) {
            const status: EnvironmentStatus = { ...this.blank(unit), state: 'failed', ready: false, detail: errorText(e) };

            this.announce(unit, status);

            return this.forProject(status, projectId);
        } finally {
            this.controlling.delete(unit.key);
            this.invalidate(unit.key);
        }

        return this.forProject(await this.refreshUnit(unit), projectId);
    }

    /*
     * Installs a CLI in the project's ready environment with its provider's own install line, as the user programs run as
     * there. It answers at once; how it ended comes as `environment.changed`, with the CLIs found inside afterwards.
     */
    install(projectId: string, kind: string): EnvironmentStatus {
        const cli = this.cliOf(kind);
        const unit = this.unitOf(projectId);
        const prepared = unit === null ? undefined : this.prepared.get(unit.key);

        if (cli === null) {
            throw new Error(`Ruimte drives no CLI ${kind}, so it has nothing to install inside an environment`);
        }
        if (cli.install === null) {
            throw new Error(
                `Ruimte has no way to install ${cli.title} inside an environment: its provider gives no install line that runs on Linux, and ${cli.executable} on this machine is not from an npm package. Install it there by hand.`
            );
        }
        if (unit === null || prepared === undefined) {
            throw new Error('The environment is not ready; start it first');
        }
        if (this.installs.get(unit.key)?.state === 'installing') {
            throw new Error(`${this.cliOf(this.installs.get(unit.key)!.kind)?.title ?? 'A CLI'} is already being installed`);
        }

        const generation = this.generationOf(unit.key);

        this.installs.set(unit.key, { kind, state: 'installing' });
        const status = this.readyStatus(unit);
        this.announce(unit, status);
        void this.installNow(unit, generation, prepared, cli, cli.install);

        return this.forProject(status, projectId);
    }

    private async installNow(unit: Unit, generation: number, prepared: Prepared, cli: EnvironmentCli, line: string): Promise<void> {
        const { placement } = prepared;
        let failed: string | null = null;

        try {
            await this.run(placement, ['sh', '-c', INSTALL_SCRIPT, 'ruimte', placement.path, line], undefined, INSTALL_TIMEOUT_MS);
        } catch (e) {
            failed = errorText(e);
        }

        let found: ReadonlySet<string> = placement.clis;

        try {
            const executables = [...new Set(this.clis().map((each) => each.executable))];

            found = new Set(
                (await this.run(placement, ['sh', '-c', FIND_CLIS_SCRIPT, 'ruimte', placement.path, ...executables])).trim().split(/\s+/).filter(Boolean)
            );
        } catch (e) {
            failed ??= errorText(e);
        }
        if (failed === null && !found.has(cli.executable)) {
            failed = `The installer ended, but ${cli.executable} is not on the PATH inside ${placement.title}`;
        }
        // A bind, start or stop came between: what it installed is found again when the environment is next made ready.
        if (generation !== this.generationOf(unit.key) || this.prepared.get(unit.key) !== prepared) {
            this.installs.delete(unit.key);

            return;
        }

        prepared.placement = { ...placement, clis: found };
        if (failed === null) {
            this.installs.delete(unit.key);
        } else {
            this.installs.set(unit.key, { kind: cli.kind, state: 'failed', detail: failed });
        }
        this.announce(unit, this.readyStatus(unit));
    }

    /* Asks the provider and, when it runs, makes it ready: one at a time per unit and generation, every caller sharing it. */
    refresh(projectId: string): Promise<EnvironmentStatus> {
        const unit = this.unitOf(projectId);

        if (unit === null) {
            return Promise.resolve(this.machineStatus(projectId));
        }

        return this.refreshUnit(unit).then((status) => this.forProject(status, projectId));
    }

    /* Asks the provider again every time: an environment stopped outside Ruimte is not ready any more. */
    status(projectId: string): Promise<EnvironmentStatus> {
        return this.refresh(projectId);
    }

    /* Whether a running extension defines the environment, which a start or stop needs. */
    serves(projectId: string): boolean {
        const unit = this.unitOf(projectId);

        return unit !== null && this.provider(unit.environment) !== null;
    }

    /* Whether the provider of the environment can do this beyond start and stop. */
    offers(projectId: string, action: EnvironmentManageAction): boolean {
        const unit = this.unitOf(projectId);

        return (unit === null ? null : this.provider(unit.environment))?.actions.includes(action) ?? false;
    }

    isControlling(projectId: string): boolean {
        const unit = this.unitOf(projectId);

        return unit !== null && this.controlling.has(unit.key);
    }

    /*
     * Where a process of a project runs, from what is known now; what a chat's start, which cannot wait, goes by. A
     * project inside runs there with its cwd as it is; any other folder by the bound project whose folder holds it.
     * Without a word about its project, the one a start named for this cwd (`place`) counts first.
     */
    placeNow(place: { projectId?: string | null; cwd: string }): PlaceLookup {
        const projectId = place.projectId === undefined ? (this.hints.get(place.cwd) ?? null) : place.projectId;
        const location = projectId === null ? null : this.locationOf(projectId);

        if (projectId !== null && location !== null) {
            return this.placeInside(projectId, location, place.cwd);
        }

        const bound = this.boundProjectOf(place.cwd);

        if (bound === null) {
            return { kind: 'machine' };
        }

        const { projectId: boundId, environment } = bound;
        const prepared = this.prepared.get(boundId);
        const title = this.provider(environment)?.title ?? environment;

        if (prepared === undefined) {
            const failure = this.failures.get(boundId);

            return {
                kind: 'blocked',
                reason:
                    failure === undefined
                        ? `This project runs in ${title}, which is not ready. Start it from the Run menu.`
                        : `${title} is not ready: ${failure}`
            };
        }

        const inside = insidePath(resolve(place.cwd), prepared.placement.mounts);

        if (inside === null) {
            return {
                kind: 'blocked',
                reason: `${place.cwd} is not shared with ${title}. A worktree of this project runs there only when ${title} mounts the worktree folder too.`
            };
        }

        return { kind: 'inside', placement: prepared.placement, cwd: inside, hostCwd: null, roots: [] };
    }

    /*
     * A terminal of a node, its environment made ready and its variables written inside, all within one deadline. With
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
            const lookup = await this.place({ projectId: this.options.projectOfNode?.(sessionId) ?? null, cwd });

            if (lookup.kind !== 'inside') {
                return lookup;
            }

            const lacking = agent === undefined ? null : this.lacking(lookup.placement, this.cliOf(agent));

            return lacking === null ? { kind: 'inside', terminal: await this.terminal(lookup, sessionId, env, run) } : { kind: 'blocked', reason: lacking };
        };

        try {
            return await withDeadline(placing(), TERMINAL_DEADLINE_MS, 'its environment did not get ready in time');
        } catch (e) {
            return { kind: 'blocked', reason: `This terminal cannot start inside its environment: ${errorText(e)}` };
        }
    }

    /* Where a process runs, after making an environment ready that is not known to be: what every start that can wait asks. */
    async place(place: { projectId?: string | null; cwd: string }): Promise<PlaceLookup> {
        const projectId = place.projectId ?? null;

        if (projectId !== null) {
            this.hint(place.cwd, projectId);
        }

        const located = projectId === null ? null : this.unitOf(projectId);
        const unit = located?.location != null ? located : this.boundUnitOf(place.cwd);

        if (unit !== null && !this.prepared.has(unit.key)) {
            await this.refreshUnit(unit);
        }

        return this.placeNow(place);
    }

    /* The program, folder and variables of a terminal inside, its variables going through a file written first. */
    async terminal(
        lookup: Extract<PlaceLookup, { kind: 'inside' }>,
        sessionId: string,
        env: Readonly<Record<string, string | undefined>>,
        run: BootRun
    ): Promise<InsideTerminal> {
        const { placement } = lookup;
        const file = await this.writeEnvFile(placement, this.insideEnv(env, placement, lookup.roots));
        // One file per life of the session: a removal queued by the life before must not take the next one's.
        const pidFile = pidFileOf(`${sessionId}-${randomBytes(4).toString('hex')}`);
        // A terminal whose exec failed before the boot script ran leaves its variable file; it goes with the pid file.
        const stops = this.stopsOf(placement, pidFile, [file]);
        /*
         * A project that lives inside reports its cwd as a path there, which is its own. A folder of the machine bound to an
         * environment reports its mount inside, which the session maps back here through the mounts (`hostPath`).
         */
        const integration = run.kind === 'shell' && run.integration !== undefined ? await this.integrationIn(placement, run.integration) : null;
        const bound = lookup.roots.length === 0;
        const [shell, ...args] = insideCommand(
            placement.tty,
            bootArgs({ file }, pidFile, lookup.cwd, insideRun(run, placement.mounts, lookup.roots), integration),
            placement.joinsArguments
        );

        return {
            shell: shell!,
            args,
            ...(lookup.hostCwd === null ? {} : { hostCwd: lookup.hostCwd }),
            ...(bound ? { hostPath: (path: string) => hostPath(path, placement.mounts) } : {}),
            stop: stops.stop,
            ended: stops.ended,
            discard: () => {
                void this.inside(placement, removeArgs(file), 'remove a variable file');
            }
        };
    }

    /*
     * Runs a chat's CLI inside when its project is bound or lives inside, decided at every start, since a project may be
     * bound after the launch was made: the launch's own `spawn` (a test's) or the real one, on the exec prefix, with its
     * variables on the first line of stdin. Composed after `withRuimteMcp`, whose server keeps its loopback address, which
     * the relay answers inside.
     */
    readonly decorate: LaunchDecorator = (launch) => {
        const base = launch.spawn ?? this.spawn;

        return { ...launch, spawn: (options) => this.spawnChat(base, options) };
    };

    /* Ends every relay and file guest; the environments themselves keep running, as a person left them. */
    dispose(): void {
        for (const key of [...this.prepared.keys()]) {
            this.drop(key);
        }
    }

    /* The file system of a project: the machine's for a folder here, its instance's file guest for one inside. */
    fsFor(projectId: string): ProjectFs {
        return this.fsAt(this.locationOf(projectId));
    }

    fsAt(location: InsideLocation | null): ProjectFs {
        if (location === null) {
            return hostFs;
        }

        const unit = this.unitAt(location);
        const fs = this.prepared.get(unit.key)?.fs;

        if (fs === undefined || fs === null) {
            throw new LocationNotReady(this.notReadyReason(unit));
        }

        return fs;
    }

    readyAt(location: InsideLocation): boolean {
        return (this.prepared.get(this.unitAt(location).key)?.fs ?? null) !== null;
    }

    /*
     * What a ready instance told of itself: the home folder of its user, and the network its services listen on, which is
     * `machine` where it shares the machine's; null while it is not ready.
     */
    insideOf(location: InsideLocation): { home: string; network: string } | null {
        const prepared = this.prepared.get(this.unitAt(location).key);

        return prepared === undefined ? null : { home: prepared.home, network: prepared.network };
    }

    prepareAt(location: InsideLocation): void {
        const unit = this.unitAt(location);

        if (!this.prepared.has(unit.key)) {
            void bestEffort(`Making the environment ${unit.key} ready`, this.refreshUnit(unit));
        }
    }

    onReadyChange(listener: (key: string) => void): () => void {
        this.readyListeners.add(listener);

        return () => {
            this.readyListeners.delete(listener);
        };
    }

    async admit(location: InsideLocation, path: string): Promise<void> {
        const unit = this.unitAt(location);

        // Making a running instance ready is not starting it: a project opens there as soon as the provider says it runs.
        if ((this.prepared.get(unit.key)?.fs ?? null) === null) {
            await this.refreshUnit(unit);
        }

        const prepared = this.prepared.get(unit.key);

        if (prepared === undefined || prepared.fs === null) {
            throw new LocationNotReady(this.notReadyReason(this.unitAt(location)));
        }
        await this.decideWorktreeRoots(unit.key, prepared.fs.key, prepared, [path]);
        await prepared.fs.allow(rootsOf(path, this.worktreeRootOf(prepared.fs.key, path)));
        await this.allowRepositoryRoots(prepared.fs, prepared, [path]);
        prepared.missing.delete(posix.resolve(path));
    }

    /*
     * The folders inside a ready instance, for a person picking where a project lives; never files. Made ready first when
     * it runs, never started.
     */
    async browse(
        location: InsideLocation,
        path: string
    ): Promise<{ path: string; parent: string | null; folders: { name: string; path: string }[]; truncated: boolean }> {
        if (path !== '' && !path.startsWith('/')) {
            throw new Error(`${path} is not an absolute path inside`);
        }

        const unit = this.unitAt(location);

        if (!this.prepared.has(unit.key)) {
            await this.refreshUnit(unit);
        }

        const prepared = this.prepared.get(unit.key);

        if (prepared === undefined) {
            throw new LocationNotReady(this.notReadyReason(unit));
        }

        const printed = await this.run(prepared.placement, ['sh', '-c', BROWSE_SCRIPT, 'ruimte', path]);
        const end = printed.indexOf('\n');
        const folder = (end < 0 ? printed : printed.slice(0, end)).trim();
        const names = (end < 0 ? '' : printed.slice(end + 1))
            .split('\0')
            .filter((name) => name !== '' && name !== '.' && name !== '..')
            .sort((left, right) => left.localeCompare(right));

        if (!folder.startsWith('/')) {
            throw new Error(`${prepared.placement.title} did not say where ${path || 'its home folder'} is`);
        }

        return {
            path: folder,
            parent: folder === '/' ? null : posix.dirname(folder),
            folders: names.slice(0, BROWSE_LIMIT).map((name) => ({ name, path: posix.join(folder, name) })),
            truncated: names.length > BROWSE_LIMIT
        };
    }

    private placeInside(projectId: string, location: InsideLocation, cwd: string): PlaceLookup {
        const unit = this.unitAt(location);
        const prepared = this.prepared.get(unit.key);

        if (prepared === undefined) {
            return { kind: 'blocked', reason: this.notReadyReason(unit) };
        }

        const folder = this.options.folderOf(projectId);

        if (folder !== null && prepared.missing.has(posix.resolve(folder))) {
            return { kind: 'blocked', reason: `${folder} is not inside ${prepared.placement.title}` };
        }

        return {
            kind: 'inside',
            placement: prepared.placement,
            cwd,
            hostCwd: this.hostCwd(),
            roots: folder === null ? [] : rootsOf(folder, this.worktreeRootOf(locationKey(location), folder))
        };
    }

    /*
     * Widens a guest's jail to the repository each project in a subfolder of one is in and its worktree root
     * (`repositoryRootsOf`), deciding that root first.
     */
    private async allowRepositoryRoots(fs: FileGuest, prepared: Pick<Prepared, 'placement' | 'home'>, paths: readonly string[]): Promise<void> {
        const repositories = [...new Set((await Promise.all(paths.map((path) => repositoryOf(fs, path)))).filter((top) => top !== null))];

        if (repositories.length === 0) {
            return;
        }
        await this.decideWorktreeRoots(fs.key, fs.key, prepared, repositories);
        await fs.allow([...new Set(repositories.flatMap((top) => rootsOf(top, this.worktreeRootOf(fs.key, top))))]);
    }

    /*
     * Decides once where the worktrees of each folder go (`InsideWorktreeRoots`), probing as the user processes run as
     * inside, through a short exec rather than the guest, whose jail holds only roots already decided.
     */
    private async decideWorktreeRoots(unitKey: string, place: string, prepared: Pick<Prepared, 'placement' | 'home'>, paths: readonly string[]): Promise<void> {
        await this.worktreeRoots.decide(place, paths, prepared.home, (args) =>
            this.run(prepared.placement, ['sh', '-c', WORKTREE_PROBE_SCRIPT, 'ruimte', ...args]).catch((e: unknown) => {
                this.options.log(`Where worktrees go inside ${unitKey} could not be told: ${errorText(e)}`);
                throw e;
            })
        );
    }

    private notReadyReason(unit: Unit): string {
        const title = this.provider(unit.environment)?.title ?? unit.environment;
        const failure = this.failures.get(unit.key);

        if (failure !== undefined) {
            return `${title} is not ready: ${failure}`;
        }

        return unit.location === null
            ? `This project runs in ${title}, which is not ready. Start it from the Run menu.`
            : `This project lives in ${title}, which is not ready. Start it first.`;
    }

    private hint(cwd: string, projectId: string): void {
        this.hints.delete(cwd);
        this.hints.set(cwd, projectId);
        // Only the latest few: a hint matters between a chat's admit and its spawn.
        if (this.hints.size > 256) {
            this.hints.delete(this.hints.keys().next().value!);
        }
    }

    private hostCwd(): string {
        return this.options.hostCwd ?? process.cwd();
    }

    private spawnChat(base: SpawnChatProcess, options: ChatSpawnOptions): ChatProcess {
        const lookup = this.placeNow({ cwd: options.cwd });

        if (lookup.kind === 'machine') {
            return base(options);
        }
        if (lookup.kind === 'blocked') {
            throw new Error(lookup.reason);
        }

        const { placement } = lookup;
        const argv = options.command.map((arg) => insideArg(arg, placement.mounts, lookup.roots));
        // The machine may start a CLI by its path here, which is not where the one inside is: that one goes by its name.
        if (argv[0] !== undefined && isAbsolute(argv[0]) && !heldInside(argv[0], lookup.roots) && insidePath(argv[0], placement.mounts) === null) {
            argv[0] = basename(argv[0]);
        }

        const lacking = this.lacking(placement, this.cliByExecutable(argv[0]));

        if (lacking !== null) {
            throw new Error(lacking);
        }

        const stops = this.stopsOf(placement, pidFileOf(randomBytes(8).toString('hex')));
        const child = base({
            ...options,
            // A path inside means nothing on the machine, where the exec client runs.
            cwd: lookup.hostCwd ?? options.cwd,
            command: insideCommand(placement.pipe, bootArgs('stdin', stops.pidFile, lookup.cwd, { kind: 'argv', argv }), placement.joinsArguments),
            env: definedEnv(this.options.machineEnv),
            onExit: (code, signal) => {
                stops.ended();
                options.onExit(code, signal);
            }
        });

        // Started without a shell, so it gets the PATH a login shell inside has, where a CLI a person installed there is.
        child.stdin.write(stdinLine({ ...this.insideEnv(options.env, placement, lookup.roots), ...(placement.path === '' ? {} : { PATH: placement.path }) }));

        return {
            pid: child.pid,
            stdin: child.stdin,
            stdout: child.stdout,
            ...(child.stderr === undefined ? {} : { stderr: child.stderr }),
            kill: (signal) => {
                stops.stop(signal === 'SIGKILL' ? 'KILL' : 'TERM');
                child.kill(signal);
            }
        };
    }

    /*
     * The stops of one process inside and the removal of its pid file, one after another: the exec client ends at once on
     * a stop, and a removal that ran beside the stop could take the pid before the kill read it.
     */
    private stopsOf(placement: Placement, pidFile: string, leftovers: string[] = []): { pidFile: string; stop(signal: InsideSignal): void; ended(): void } {
        let queue: Promise<void> = Promise.resolve();
        const next = (argv: readonly string[], what: string) => {
            queue = queue.then(() => this.inside(placement, argv, what));
        };

        return {
            pidFile,
            stop: (signal) => next(stopArgs(pidFile, signal), 'stop a process'),
            ended: () => next(removeArgs(pidFile, ...leftovers), 'remove what it left')
        };
    }

    private refreshAll(): void {
        const units = new Map<string, Unit>();

        for (const projectId of Object.keys(this.bindings)) {
            const unit = this.unitOf(projectId);

            if (unit !== null) {
                units.set(unit.key, unit);
            }
        }
        for (const { location } of this.located()) {
            const unit = this.unitAt(location);

            units.set(unit.key, unit);
        }
        for (const unit of units.values()) {
            void bestEffort(`Refreshing the environment ${unit.key}`, this.refreshUnit(unit));
        }
    }

    private refreshUnit(unit: Unit): Promise<EnvironmentStatus> {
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

    private async refreshNow(unit: Unit, generation: number): Promise<EnvironmentStatus> {
        const provider = this.provider(unit.environment);
        const target = unit.location === null && this.options.folderOf(unit.projectId) === null ? null : this.targetOf(unit);
        const action = this.controlling.get(unit.key);

        if (action !== undefined) {
            // A start or stop under way says how it ended itself; asking now would only report the middle of it.
            return this.controllingStatus(unit, action);
        }
        if (provider === null || target === null) {
            this.drop(unit.key);
            const detail = target === null ? 'The project is not open on this machine' : 'Its extension is not running';

            return this.settle(unit, generation, { ...this.blank(unit), state: 'unknown', ready: false, detail });
        }

        try {
            return await withDeadline(this.makeReady(unit, generation, provider, target), READY_DEADLINE_MS, `${provider.title} did not answer in time`);
        } catch (e) {
            const status: EnvironmentStatus = { ...this.blank(unit), state: 'failed', ready: false, detail: errorText(e) };

            if (generation !== this.generationOf(unit.key)) {
                return status;
            }
            // Moved on, so whatever a refresh past its deadline still prepares is thrown away when it lands.
            this.invalidate(unit.key);
            this.announce(unit, status);

            return status;
        }
    }

    private async makeReady(unit: Unit, generation: number, provider: EnvironmentProvider, target: EnvironmentTarget): Promise<EnvironmentStatus> {
        const reported = await provider.status(target);

        if (reported.state !== 'running') {
            if (generation === this.generationOf(unit.key)) {
                this.drop(unit.key);
            }

            return this.settle(unit, generation, { ...this.blank(unit), ...reported, ready: false });
        }
        if (this.prepared.get(unit.key)?.instance !== provider.instance) {
            this.drop(unit.key);
            const prepared = await this.prepare(unit, provider, target);

            if (generation !== this.generationOf(unit.key)) {
                // A bind or control came between: this placement may be of the old state, so it is not kept.
                prepared.relay?.end();
                prepared.fs?.end();

                return { ...this.blank(unit), state: 'running', ready: false };
            }
            this.prepared.set(unit.key, prepared);
            if (prepared.fs !== null) {
                this.watchGuest(unit, prepared);
                this.readyChanged(unit);
            }
        }

        return this.settle(unit, generation, this.readyStatus(unit));
    }

    /* Announces a status only while nothing changed the unit since the refresh began. */
    private settle(unit: Unit, generation: number, status: EnvironmentStatus): EnvironmentStatus {
        if (generation === this.generationOf(unit.key)) {
            this.announce(unit, status);
        }

        return status;
    }

    private async prepare(unit: Unit, provider: EnvironmentProvider, target: EnvironmentTarget): Promise<Prepared> {
        const [tty, pipe, mounts, network] = await Promise.all([
            provider.exec(target, { tty: true }),
            provider.exec(target, { tty: false }),
            provider.mounts(target),
            provider.network(target)
        ]);

        if (tty.length === 0 || pipe.length === 0) {
            throw new Error(`${provider.title} gave no command to run a program inside`);
        }

        // A project inside is no folder of the machine, so no mount has to show it; the mounts only carry the sign-in.
        const shared = unit.location === null ? await sharedMounts(target.folder, mounts) : [...mounts];

        if (shared === null) {
            throw new Error(`${provider.title} does not share the project folder ${target.folder}`);
        }

        const base = { environment: provider.id, title: provider.title, tty, pipe, joinsArguments: provider.joinsArguments, mounts: shared };
        const executables = [...new Set(this.clis().map((cli) => cli.executable))];
        const printed = preparedOf(
            await this.run({ ...base, path: '', clis: new Set(), sharesSignIn: false }, [
                'sh',
                '-c',
                PREPARE_SCRIPT,
                'ruimte',
                network === 'isolated' ? 'relay' : 'host',
                ...executables
            ])
        );
        const lacking = printed.missing.filter((tool) => tool !== 'curl');

        if (lacking.length > 0) {
            throw new Error(`${provider.title} lacks what Ruimte needs inside: ${lacking.join(', ')}`);
        }
        if (printed.missing.includes('curl')) {
            this.options.log(`${provider.title} has no curl, so the agents inside report no status`);
        }

        const placement: Placement = {
            ...base,
            path: printed.path,
            clis: new Set(printed.found),
            sharesSignIn: target.shares.every((share) => insidePath(share.host, shared) !== null)
        };

        if (!placement.sharesSignIn) {
            this.options.log(`${provider.title} does not show every account folder of this machine, so the CLIs inside use their own sign-in`);
        }

        await this.installHooks(placement, printed.home);

        const relay = network === 'isolated' ? await this.openRelay(placement, unit, printed.network) : null;
        const listensOn = network === 'isolated' ? (printed.network ?? unit.key) : 'machine';

        if (unit.location === null) {
            return { placement, relay, instance: provider.instance, fs: null, missing: new Set(), home: printed.home, network: listensOn };
        }

        try {
            const { fs, missing } = await this.openFiles(unit, unit.location, placement, printed.home);

            return { placement, relay, instance: provider.instance, fs, missing, home: printed.home, network: listensOn };
        } catch (e) {
            relay?.end();
            throw e;
        }
    }

    /*
     * The file guest of an instance, jailed to the paths of the projects living there and their worktree roots, and which
     * of those paths are not there. A project whose folder is missing does not make the instance fail: the others still run.
     */
    private async openFiles(unit: Unit, location: InsideLocation, placement: Placement, home: string): Promise<{ fs: FileGuest; missing: Set<string> }> {
        const key = locationKey(location);
        const paths = this.located()
            .filter((project) => locationKey(project.location) === key)
            .map((project) => posix.resolve(project.folder));

        await this.decideWorktreeRoots(unit.key, key, { placement, home }, paths);

        const fs = await this.startFs({
            key,
            prefix: placement.pipe,
            joinsArguments: placement.joinsArguments,
            roots: paths.flatMap((path) => rootsOf(path, this.worktreeRootOf(key, path))),
            spawn: this.spawn,
            env: definedEnv(this.options.machineEnv),
            cwd: this.hostCwd()
        });
        const missing = new Set<string>();

        try {
            for (const path of paths) {
                const found = await fs.stat(path).then(
                    (stat) => stat.kind === 'directory',
                    () => false
                );

                if (!found) {
                    missing.add(path);
                    this.options.log(`${path} is not inside ${placement.title} (${unit.key})`);
                }
            }
            await this.allowRepositoryRoots(
                fs,
                { placement, home },
                paths.filter((path) => !missing.has(path))
            );
        } catch (e) {
            fs.end();
            throw e;
        }

        return { fs, missing };
    }

    /* A file guest that ends takes the instance out of ready, as a relay does; the next start that waits makes it ready again. */
    private watchGuest(unit: Unit, prepared: Prepared): void {
        void prepared.fs?.ended.then((reason) => {
            if (this.prepared.get(unit.key) !== prepared) {
                return;
            }
            this.drop(unit.key);
            this.announce(unit, { ...this.blank(unit), state: 'failed', ready: false, detail: `Its files cannot be reached: ${reason}` });
        });
    }

    /*
     * A hold on the relay of the network the placement runs in: the one already there when another placement reached the
     * same network (`network`, from `PREPARE_SCRIPT`), else a new one; a network not known gets a relay of its own.
     */
    private async openRelay(placement: Placement, unit: Unit, network: string | null): Promise<RelayLease> {
        const port = this.port;

        if (port === null) {
            throw new Error('The machine is not serving yet');
        }

        // The exec client runs on the machine, in the project folder there or, for an instance, wherever the machine runs.
        const cwd = unit.location === null ? (this.options.folderOf(unit.projectId) ?? this.hostCwd()) : this.hostCwd();
        const lease: RelayLease = this.relays.lease(
            network === null ? null : `${port}\0${network}`,
            (onEnd) =>
                new Relay(insideCommand(placement.pipe, relayGuestArgs(port), placement.joinsArguments), cwd, port, {
                    spawn: this.spawn,
                    connect: this.options.connect,
                    env: definedEnv(this.options.machineEnv),
                    onEnd
                }),
            // Never started again by itself: a guest that keeps failing would loop. The next start that waits asks again.
            (reason) => {
                if (this.prepared.get(unit.key)?.relay !== lease) {
                    return;
                }
                this.drop(unit.key);
                this.announce(unit, { ...this.blank(unit), state: 'failed', ready: false, detail: reason });
            }
        );

        try {
            await lease.ready;
        } catch (e) {
            lease.end();
            throw e;
        }

        return lease;
    }

    /* Ruimte's hooks in the CLIs' own folders inside, which a CLI there reads instead of the machine's. */
    private async installHooks(placement: Placement, home: string): Promise<void> {
        if (!isAbsolute(home)) {
            throw new Error(`${placement.title} has no home folder for the CLIs' hooks`);
        }

        for (const kind of HOOKED) {
            const folder = defaultConfigFolder(kind, { HOME: home });
            const path = folder === null ? null : hookPathIn(kind, folder);

            if (folder === null || path === null) {
                continue;
            }
            if (
                !ALWAYS_HOOKED.includes(kind) &&
                (await this.run(placement, ['sh', '-c', '[ -d "$1" ] && echo yes; exit 0', 'ruimte', folder])).trim() !== 'yes'
            ) {
                continue;
            }

            const text = await this.run(placement, ['sh', '-c', 'cat "$1" 2>/dev/null; exit 0', 'ruimte', path]);
            let existing: unknown = {};

            try {
                existing = text.trim() === '' ? {} : JSON.parse(text);
            } catch {
                this.options.log(`${path} inside ${placement.title} is no JSON, so its hooks are left alone`);
                continue;
            }

            const merged = mergeHooks(existing, kind);

            if (merged.changed && !merged.refused) {
                await this.run(
                    placement,
                    ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'ruimte', path],
                    `${JSON.stringify(merged.config, null, 4)}\n`
                );
            }
        }
    }

    /*
     * The folder inside that holds a shell integration's files, written once per placement and content; null when they
     * could not be written, and the shell then starts without them, as a shell on the machine whose integration is missing.
     */
    private integrationIn(placement: Placement, integration: ShellIntegration): Promise<string | null> {
        const { argv, input } = integrationArgs(integration);
        const key = argv.join('\0');
        const written = this.integrations.get(placement) ?? new Map<string, Promise<string | null>>();
        this.integrations.set(placement, written);
        const known = written.get(key);

        if (known !== undefined) {
            return known;
        }

        const writing = this.run(placement, argv, input).then(
            (folder) => (folder.trim().startsWith('/') ? folder.trim() : null),
            (e: unknown) => {
                this.options.log(`Could not put the shell integration inside ${placement.title}: ${errorText(e)}`);
                return null;
            }
        );
        written.set(key, writing);
        void writing.then((folder) => {
            if (folder === null) {
                written.delete(key);
            }
        });

        return writing;
    }

    /* Puts a terminal's variables in a file inside that only its user reads, which the boot script reads and removes. */
    private async writeEnvFile(placement: Placement, env: Readonly<Record<string, string>>): Promise<string> {
        const file = (
            await this.run(
                placement,
                ['sh', '-c', `umask 077; f=$(mktemp "${INSIDE_TEMP}/ruimte-env.XXXXXX") && cat > "$f" && printf %s "$f"`],
                exportScript(env)
            )
        ).trim();

        if (file === '') {
            throw new Error(`Could not hand the variables to ${placement.title}`);
        }

        return file;
    }

    /* A program inside whose failure only goes to the log, such as a stop or a cleanup. */
    private inside(placement: Placement, argv: readonly string[], what: string): Promise<void> {
        return bestEffort(`Trying to ${what} inside ${placement.title}`, this.run(placement, argv));
    }

    /* One short program inside, with its stdout whole; killed past `timeoutMs`, and its error carries what it said. */
    private run(placement: Placement, argv: readonly string[], input?: string, timeoutMs = RUN_TIMEOUT_MS): Promise<string> {
        return new Promise((done, failed) => {
            let child: ChatProcess;
            let collected: Promise<[string, string]> = Promise.resolve(['', '']);
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                failed(new Error(`${argv[0]} inside ${placement.title} did not end in time`));
            }, timeoutMs);

            try {
                child = this.spawn({
                    command: insideCommand(placement.pipe, argv, placement.joinsArguments),
                    cwd: process.cwd(),
                    env: definedEnv(this.options.machineEnv),
                    onExit: (code) => {
                        // The deadline holds until the pipes end too: a background child inside may keep them open.
                        void collected.then(([stdout, stderr]) => {
                            clearTimeout(timer);
                            const said = stderr.trim().split('\n').slice(-3).join(' ');

                            if (code === 0) {
                                done(stdout);
                            } else {
                                failed(new Error(`${argv[0]} inside ${placement.title} ended with ${code ?? 'a signal'}${said === '' ? '' : `: ${said}`}`));
                            }
                        });
                    },
                    onError: (error) => {
                        clearTimeout(timer);
                        failed(error);
                    }
                });
            } catch (e) {
                clearTimeout(timer);
                failed(e);

                return;
            }

            collected = Promise.all([new Response(child.stdout).text(), child.stderr === undefined ? '' : new Response(child.stderr).text()]);

            if (input !== undefined) {
                child.stdin.write(input);
            }
            child.stdin.end();
        });
    }

    /*
     * The bound project a folder belongs to: the one whose folder holds it, or, for a git worktree, the one whose folder
     * and the worktree's main checkout hold each other. The most specific folder wins, so two projects in one repository
     * each keep their own worktrees.
     */
    private boundProjectOf(cwd: string): { projectId: string; environment: string } | null {
        const bindings = Object.entries(this.bindings);

        if (bindings.length === 0) {
            return null;
        }

        const path = resolve(cwd);
        // Read at every start, never cached: a worktree made since the last look must not run on the machine.
        const worktree = worktreeOf(path);
        let best: { projectId: string; environment: string; folder: string } | null = null;

        for (const [projectId, { environment }] of bindings) {
            const folder = this.options.folderOf(projectId);

            if (folder !== null && holdsFolder(folder, path, worktree) && (best === null || folder.length > best.folder.length)) {
                best = { projectId, environment, folder };
            }
        }

        return best === null ? null : { projectId: best.projectId, environment: best.environment };
    }

    private provider(id: string): EnvironmentProvider | null {
        return this.source?.environments().find((provider) => provider.id === id) ?? null;
    }

    private located(): readonly LocatedProject[] {
        return this.options.located?.() ?? [];
    }

    /* A project's unit: its instance when it lives inside one, else its binding; null for a project on the machine. */
    private unitOf(projectId: string): Unit | null {
        const location = this.locationOf(projectId);

        if (location !== null) {
            return this.unitAt(location);
        }

        const environment = this.bindings[projectId]?.environment;

        return environment === undefined ? null : { key: projectId, environment, location: null, projectId };
    }

    private unitAt(location: InsideLocation): Unit {
        return { key: `inside:${locationKey(location)}`, environment: location.environment, location, projectId: '' };
    }

    private boundUnitOf(cwd: string): Unit | null {
        const bound = this.boundProjectOf(cwd);

        return bound === null ? null : { key: bound.projectId, environment: bound.environment, location: null, projectId: bound.projectId };
    }

    private targetOf(unit: Unit): EnvironmentTarget {
        if (unit.location === null) {
            return { projectId: unit.projectId, folder: this.options.folderOf(unit.projectId) ?? '', shares: this.shares() };
        }

        const key = locationKey(unit.location);
        const first = this.located().find((project) => locationKey(project.location) === key);

        return { projectId: first?.projectId ?? '', folder: first?.folder ?? '/', instance: unit.location.instance, shares: this.shares() };
    }

    /*
     * The account folders that exist, each at a POSIX path inside the machine chose, never its own path: a Windows path
     * means nothing inside a Linux container. A bind of a folder that is not there fails a container's start.
     */
    private shares(): EnvironmentShare[] {
        const shares = new Map<string, EnvironmentShare>();

        for (const { kind, folder } of this.agents?.accountFolders() ?? []) {
            if (!isAbsolute(folder)) {
                continue;
            }

            const host = resolve(folder);

            if (!shares.has(host) && existsSync(host)) {
                shares.set(host, { host, inside: shareInside(kind, host) });
            }
        }

        return [...shares.values()].sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
    }

    private clis(): readonly EnvironmentCli[] {
        return this.agents?.clis() ?? [];
    }

    private cliOf(kind: string): EnvironmentCli | null {
        return this.clis().find((cli) => cli.kind === kind) ?? null;
    }

    private cliByExecutable(executable: string | undefined): EnvironmentCli | null {
        return executable === undefined ? null : (this.clis().find((cli) => cli.executable === executable) ?? null);
    }

    /* Why a CLI cannot start inside, or null when it can (or is none Ruimte knows, which the environment answers for itself). */
    private lacking(placement: Placement, cli: EnvironmentCli | null): string | null {
        if (cli === null || placement.clis.has(cli.executable)) {
            return null;
        }

        return cli.install === null
            ? `${cli.title} is not installed in ${placement.title}. Install it there to use it in this project.`
            : `${cli.title} is not installed in ${placement.title}. Install it from Run, Environment.`;
    }

    /* The variables of a process inside: what the launch added, and the sign-in of its account. */
    private insideEnv(env: Readonly<Record<string, string | undefined>>, placement: Placement, roots: readonly string[]): Record<string, string> {
        const homes = this.clis().flatMap((cli) => (cli.home === null ? [] : [cli.home]));

        return { ...forwardedEnv(env, this.options.machineEnv, placement.mounts, roots), ...signInEnv(env, homes, placement.mounts) };
    }

    private generationOf(key: string): number {
        return this.generations.get(key) ?? 0;
    }

    /* What a bind or a control does first: whatever was ready or under way about the unit is no longer true. */
    private invalidate(key: string): void {
        this.generations.set(key, this.generationOf(key) + 1);
        this.installs.delete(key);
        this.drop(key);
    }

    /* A status of a unit with nothing known yet: a project's, or an instance's, which `forProject` names a project in. */
    private blank(unit: Unit): Pick<EnvironmentStatus, 'projectId' | 'environment' | 'location'> {
        return { projectId: unit.projectId, environment: unit.environment, ...(unit.location === null ? {} : { location: { ...unit.location } }) };
    }

    /* A unit's status as one project reads it: its own id, and for an instance not ready while its folder is not inside. */
    private forProject(status: EnvironmentStatus, projectId: string): EnvironmentStatus {
        const location = status.location;

        if (location === undefined || !status.ready) {
            return { ...status, projectId };
        }

        const folder = this.options.folderOf(projectId);
        const prepared = this.prepared.get(this.unitAt(location).key);

        if (folder !== null && prepared?.missing.has(posix.resolve(folder))) {
            return { ...status, projectId, ready: false, detail: `${folder} is not inside ${prepared.placement.title}` };
        }

        return { ...status, projectId };
    }

    /* The status of a project that runs on the machine, with no environment. */
    private machineStatus(projectId: string): EnvironmentStatus {
        return { projectId, environment: null, state: 'unknown', ready: false };
    }

    private readyStatus(unit: Unit): EnvironmentStatus {
        const placement = this.prepared.get(unit.key)?.placement;
        const install = this.installs.get(unit.key);
        const status: EnvironmentStatus = { ...this.blank(unit), state: 'running', ready: true };

        if (placement === undefined) {
            return status;
        }
        if (!placement.sharesSignIn) {
            status.detail = `${placement.title} does not show this machine's account folders, so the CLIs inside use their own sign-in. Recreate it to share them.`;
        }

        return {
            ...status,
            clis: this.clis().map((cli) => ({
                kind: cli.kind,
                title: cli.title,
                installed: placement.clis.has(cli.executable),
                installable: cli.install !== null
            })),
            ...(install === undefined ? {} : { install })
        };
    }

    private controllingStatus(unit: Unit, action: EnvironmentAction): EnvironmentStatus {
        return { ...this.blank(unit), state: controlState(action), ready: false };
    }

    /* The placements of providers that are gone or were defined again, which may run a different exec than the one prepared. */
    private dropReplaced(): void {
        for (const [key, prepared] of [...this.prepared]) {
            const environment = prepared.placement.environment;

            if (this.provider(environment)?.instance !== prepared.instance) {
                this.drop(key);
            }
        }
    }

    private drop(key: string): void {
        const prepared = this.prepared.get(key);

        // Out of the map first, so the relay's end is no news about a placement still in use.
        this.prepared.delete(key);
        prepared?.relay?.end();
        if (prepared?.fs != null) {
            prepared.fs.end();
            for (const listener of this.readyListeners) {
                listener(key.slice('inside:'.length));
            }
        }
    }

    private readyChanged(unit: Unit): void {
        if (unit.location === null) {
            return;
        }
        for (const listener of this.readyListeners) {
            listener(locationKey(unit.location));
        }
    }

    /* Tells a unit's status: a bound project's as it is, an instance's to every project living there, each with its own id. */
    private announce(unit: Unit, status: EnvironmentStatus): void {
        if (status.state === 'failed' && status.detail !== undefined) {
            this.failures.set(unit.key, status.detail);
        } else {
            this.failures.delete(unit.key);
        }

        const statuses = unit.location === null ? [status] : [];

        if (unit.location !== null) {
            const key = locationKey(unit.location);

            for (const project of this.located()) {
                if (locationKey(project.location) === key) {
                    statuses.push(this.forProject(status, project.projectId));
                }
            }
        }
        for (const listener of this.listeners) {
            for (const each of statuses) {
                listener(each);
            }
        }
    }
}

/*
 * Whether a project folder holds a path: directly, or as the same place in a git worktree of the checkout the folder is
 * in, so a worktree of a repository's root project is the root's and one of its `web` subfolder project is that one's.
 * A folder above the repository holds all of its worktrees.
 */
function holdsFolder(folder: string, path: string, worktree: { root: string; main: string } | null): boolean {
    if (isWithin(folder, path)) {
        return true;
    }
    if (worktree === null) {
        return false;
    }
    if (isWithin(worktree.main, folder)) {
        return isWithin(join(worktree.root, relative(worktree.main, folder)), path);
    }

    return isWithin(folder, worktree.main);
}

/* The git worktree a folder sits in, its root and main checkout read from its `.git` file; null for any other folder. */
function worktreeOf(path: string): { root: string; main: string } | null {
    try {
        for (let folder = path; ; folder = dirname(folder)) {
            const dotGit = join(folder, '.git');

            if (existsSync(dotGit)) {
                if (statSync(dotGit).isDirectory()) {
                    return null;
                }

                const main = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(readFileSync(dotGit, 'utf8'))?.[1];

                // Git writes a relative gitdir with `worktree.useRelativePaths`, relative to the worktree's own folder.
                return main === undefined ? null : { root: folder, main: resolve(folder, main) };
            }
            if (dirname(folder) === folder) {
                return null;
            }
        }
    } catch {
        // A folder that cannot be read is in no worktree Ruimte can tell; its own folder still decides.
        return null;
    }
}

/*
 * The mounts with the project folder as given, also when the provider named its real path (a symlink, such as macOS's
 * `/tmp`); null when the folder is not shared at all.
 */
async function sharedMounts(folder: string, mounts: readonly Mount[]): Promise<Mount[] | null> {
    if (insidePath(folder, mounts) !== null) {
        return [...mounts];
    }

    const inside = insidePath(await realpath(folder).catch(() => folder), mounts);

    return inside === null ? null : [...mounts, { host: folder, inside }];
}

/* What an environment is while a control runs: going away for a stop or a remove, coming up for the rest. */
export function controlState(action: EnvironmentAction): 'starting' | 'stopping' {
    return action === 'stop' || action === 'remove' ? 'stopping' : 'starting';
}

function withDeadline<Value>(work: Promise<Value>, ms: number, reason: string): Promise<Value> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_done, failed) => {
        timer = setTimeout(() => failed(new Error(reason)), ms);
    });

    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function insideRun(run: BootRun, mounts: readonly Mount[], roots: readonly string[]): BootRun {
    return run.kind === 'argv' ? { kind: 'argv', argv: run.argv.map((arg) => insideArg(arg, mounts, roots)) } : run;
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
