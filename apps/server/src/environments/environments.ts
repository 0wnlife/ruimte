import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnChatProcess, type ChatSpawnOptions, type SpawnChatProcess } from '@adecore/agents/chat';
import type { LaunchDecorator } from '@adecore/agents/providers';
import { ANSWER_TIMEOUT_MS, type AgentKind } from '@ruimte/contracts';
import { z } from 'zod';
import { defaultConfigFolder, hookPathIn, mergeHooks } from '../agents/install.ts';
import { bestEffort } from '../best-effort.ts';
import { errorText } from '../error-text.ts';
import { JsonFileStore } from '../json-file-store.ts';
import {
    bootArgs,
    type CliHome,
    exportScript,
    FIND_CLIS_SCRIPT,
    forwardedEnv,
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
import { Relay, type RelayLease, relayGuestArgs, SharedRelays } from './relay.ts';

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
    projectId: string;
    folder: string;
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
export type PlaceLookup = { kind: 'machine' } | { kind: 'inside'; placement: Placement; cwd: string } | { kind: 'blocked'; reason: string };

/* A terminal inside: its program on the machine, and what reaches the process inside. */
export interface InsideTerminal {
    shell: string;
    args: string[];
    // The folder here a path inside stands for (`hostPath` in boot.ts); null for one no mount shows.
    hostPath(path: string): string | null;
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

interface Prepared {
    // Replaced, not changed, when an install finds a CLI it did not have, so a process placed before keeps what it was given.
    placement: Placement;
    // Its hold on the relay of its network inside, which other placements in that network share.
    relay: RelayLease | null;
    // The provider's `instance` it was made with.
    instance: number;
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
    private readonly store: JsonFileStore<Bindings>;
    private readonly bindings: Bindings;
    private readonly prepared = new Map<string, Prepared>();
    private readonly refreshing = new Map<string, { generation: number; done: Promise<EnvironmentStatus> }>();
    private readonly generations = new Map<string, number>();
    private readonly controlling = new Map<string, EnvironmentAction>();
    private readonly listeners = new Set<(status: EnvironmentStatus) => void>();
    // Why a bound project is not ready, for the reason a refused start gives.
    private readonly failures = new Map<string, string>();
    private readonly installs = new Map<string, EnvironmentInstall>();
    private readonly spawn: SpawnChatProcess;
    private readonly relays = new SharedRelays();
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
        this.agents = agents;
        for (const projectId of [...this.prepared.keys()]) {
            this.drop(projectId);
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

    list(): { id: string; title: string; description: string; actions: EnvironmentManageAction[] }[] {
        return (this.source?.environments() ?? []).map(({ id, title, description, actions }) => ({ id, title, description, actions: [...actions] }));
    }

    /* The environments that say they fit a project's folder, for a picker to offer first. */
    async detect(project: Omit<EnvironmentTarget, 'shares'>): Promise<string[]> {
        const target = { ...project, shares: this.shares() };
        const fits = await Promise.all(
            (this.source?.environments() ?? []).map(async (provider) => ((await provider.detect(target).catch(() => false)) ? provider.id : null))
        );

        return fits.filter((id): id is string => id !== null);
    }

    bindingOf(projectId: string): string | null {
        return this.bindings[projectId]?.environment ?? null;
    }

    /* A person's choice; null runs the project on the machine again. Processes already running stay where they are. */
    async bind(projectId: string, environment: string | null): Promise<EnvironmentStatus> {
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

    /*
     * Installs a CLI in the project's ready environment with its provider's own install line, as the user programs run as
     * there. It answers at once; how it ended comes as `environment.changed`, with the CLIs found inside afterwards.
     */
    install(projectId: string, kind: string): EnvironmentStatus {
        const cli = this.cliOf(kind);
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
            throw new Error(`${this.cliOf(this.installs.get(projectId)!.kind)?.title ?? 'A CLI'} is already being installed`);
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
        return this.controlling.has(projectId);
    }

    /* Where a folder runs, from what is known now; what a chat's start, which cannot wait, goes by. */
    placeNow(cwd: string): PlaceLookup {
        const bound = this.boundProjectOf(cwd);

        if (bound === null) {
            return { kind: 'machine' };
        }

        const { projectId, environment } = bound;
        const prepared = this.prepared.get(projectId);
        const title = this.provider(environment)?.title ?? environment;

        if (prepared === undefined) {
            const failure = this.failures.get(projectId);

            return {
                kind: 'blocked',
                reason:
                    failure === undefined
                        ? `This project runs in ${title}, which is not ready. Start it from the Run menu.`
                        : `${title} is not ready: ${failure}`
            };
        }

        const inside = insidePath(resolve(cwd), prepared.placement.mounts);

        if (inside === null) {
            return {
                kind: 'blocked',
                reason: `${cwd} is not shared with ${title}. A worktree of this project runs there only when ${title} mounts the worktree folder too.`
            };
        }

        return { kind: 'inside', placement: prepared.placement, cwd: inside };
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

            const lacking = agent === undefined ? null : this.lacking(lookup.placement, this.cliOf(agent));

            return lacking === null ? { kind: 'inside', terminal: await this.terminal(lookup, sessionId, env, run) } : { kind: 'blocked', reason: lacking };
        };

        try {
            return await withDeadline(placing(), TERMINAL_DEADLINE_MS, 'its environment did not get ready in time');
        } catch (e) {
            return { kind: 'blocked', reason: `This terminal cannot start inside its environment: ${errorText(e)}` };
        }
    }

    /* Where a folder runs, after making a bound environment ready that is not known to be: what every start that can wait asks. */
    async place(cwd: string): Promise<PlaceLookup> {
        const bound = this.boundProjectOf(cwd);

        if (bound !== null && !this.prepared.has(bound.projectId)) {
            await this.refresh(bound.projectId);
        }

        return this.placeNow(cwd);
    }

    /* The program, folder and variables of a terminal inside, its variables going through a file written first. */
    async terminal(
        lookup: Extract<PlaceLookup, { kind: 'inside' }>,
        sessionId: string,
        env: Readonly<Record<string, string | undefined>>,
        run: BootRun
    ): Promise<InsideTerminal> {
        const { placement } = lookup;
        const file = await this.writeEnvFile(placement, this.insideEnv(env, placement));
        // One file per life of the session: a removal queued by the life before must not take the next one's.
        const pidFile = pidFileOf(`${sessionId}-${randomBytes(4).toString('hex')}`);
        // A terminal whose exec failed before the boot script ran leaves its variable file; it goes with the pid file.
        const stops = this.stopsOf(placement, pidFile, [file]);
        const integration = run.kind === 'shell' && run.integration !== undefined ? await this.integrationIn(placement, run.integration) : null;
        const [shell, ...args] = insideCommand(
            placement.tty,
            bootArgs({ file }, pidFile, lookup.cwd, insideRun(run, placement.mounts), integration),
            placement.joinsArguments
        );

        return {
            shell: shell!,
            args,
            // It reports its cwd as its mount inside, which the session maps back here through the mounts.
            hostPath: (path) => hostPath(path, placement.mounts),
            stop: stops.stop,
            ended: stops.ended,
            discard: () => {
                void this.inside(placement, removeArgs(file), 'remove a variable file');
            }
        };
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

    private spawnChat(base: SpawnChatProcess, options: ChatSpawnOptions): ChatProcess {
        const lookup = this.placeNow(options.cwd);

        if (lookup.kind === 'machine') {
            return base(options);
        }
        if (lookup.kind === 'blocked') {
            throw new Error(lookup.reason);
        }

        const { placement } = lookup;
        const argv = options.command.map((arg) => insideArg(arg, placement.mounts));
        // The machine may start a CLI by its path here, which is not where the one inside is: that one goes by its name.
        if (argv[0] !== undefined && isAbsolute(argv[0]) && insidePath(argv[0], placement.mounts) === null) {
            argv[0] = basename(argv[0]);
        }

        const lacking = this.lacking(placement, this.cliByExecutable(argv[0]));

        if (lacking !== null) {
            throw new Error(lacking);
        }

        const stops = this.stopsOf(placement, pidFileOf(randomBytes(8).toString('hex')));
        const child = base({
            ...options,
            command: insideCommand(placement.pipe, bootArgs('stdin', stops.pidFile, lookup.cwd, { kind: 'argv', argv }), placement.joinsArguments),
            env: definedEnv(this.options.machineEnv),
            onExit: (code, signal) => {
                stops.ended();
                options.onExit(code, signal);
            }
        });

        // Started without a shell, so it gets the PATH a login shell inside has, where a CLI a person installed there is.
        child.stdin.write(stdinLine({ ...this.insideEnv(options.env, placement), ...(placement.path === '' ? {} : { PATH: placement.path }) }));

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
        for (const projectId of Object.keys(this.bindings)) {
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
            const prepared = await this.prepare(provider, target);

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

    private async prepare(provider: EnvironmentProvider, target: EnvironmentTarget): Promise<Prepared> {
        const [tty, pipe, mounts, network] = await Promise.all([
            provider.exec(target, { tty: true }),
            provider.exec(target, { tty: false }),
            provider.mounts(target),
            provider.network(target)
        ]);

        if (tty.length === 0 || pipe.length === 0) {
            throw new Error(`${provider.title} gave no command to run a program inside`);
        }
        const shared = await sharedMounts(target.folder, mounts);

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

        return { placement, relay: network === 'isolated' ? await this.openRelay(placement, target, printed.network) : null, instance: provider.instance };
    }

    /*
     * A hold on the relay of the network the placement runs in: the one already there when another placement reached the
     * same network (`network`, from `PREPARE_SCRIPT`), else a new one; a network not known gets a relay of its own.
     */
    private async openRelay(placement: Placement, target: EnvironmentTarget, network: string | null): Promise<RelayLease> {
        const port = this.port;

        if (port === null) {
            throw new Error('The machine is not serving yet');
        }

        const lease: RelayLease = this.relays.lease(
            network === null ? null : `${port}\0${network}`,
            (onEnd) =>
                new Relay(insideCommand(placement.pipe, relayGuestArgs(port), placement.joinsArguments), target.folder, port, {
                    spawn: this.spawn,
                    connect: this.options.connect,
                    env: definedEnv(this.options.machineEnv),
                    onEnd
                }),
            // Never started again by itself: a guest that keeps failing would loop. The next start that waits asks again.
            (reason) => {
                if (this.prepared.get(target.projectId)?.relay !== lease) {
                    return;
                }
                this.drop(target.projectId);
                this.announce({ projectId: target.projectId, environment: placement.environment, state: 'failed', ready: false, detail: reason });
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

    private boundProvider(projectId: string): EnvironmentProvider | null {
        const environment = this.bindingOf(projectId);

        return environment === null ? null : this.provider(environment);
    }

    private targetOf(projectId: string): EnvironmentTarget | null {
        const folder = this.options.folderOf(projectId);

        return folder === null ? null : { projectId, folder, shares: this.shares() };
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
    private insideEnv(env: Readonly<Record<string, string | undefined>>, placement: Placement): Record<string, string> {
        const homes = this.clis().flatMap((cli) => (cli.home === null ? [] : [cli.home]));

        return { ...forwardedEnv(env, this.options.machineEnv, placement.mounts), ...signInEnv(env, homes, placement.mounts) };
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
            clis: this.clis().map((cli) => ({
                kind: cli.kind,
                title: cli.title,
                installed: placement.clis.has(cli.executable),
                installable: cli.install !== null
            })),
            ...(install === undefined ? {} : { install })
        };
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

function insideRun(run: BootRun, mounts: readonly Mount[]): BootRun {
    return run.kind === 'argv' ? { kind: 'argv', argv: run.argv.map((arg) => insideArg(arg, mounts)) } : run;
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
