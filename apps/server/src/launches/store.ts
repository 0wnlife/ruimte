import { createHash } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
import { CodedError, SYSTEM_WATCH, type DirectoryWatcher, type Settled, type WatchSeams } from '@adecore/agents';
import { Serializer } from '@adecore/utils/async';
import { climbsOut, isWithin } from '@adecore/utils/path';
import {
    PRIVATE_DIR,
    PROJECT_DIR,
    isSecretReference,
    LAUNCH_SECRET_REFERENCE,
    LAUNCHES_VERSION,
    LaunchesPrivateFileSchema,
    LaunchesSharedFileSchema,
    launchCwdOf,
    launchGap,
    launchPortOf,
    launchUrlOf,
    readLaunchEntries,
    type LaunchConfig,
    type LaunchConfigEntry,
    type LaunchConfigOverlay,
    type LaunchFileEntry,
    type LaunchHeld,
    type LaunchStatus,
    type LaunchesDocument,
    type LaunchSuggestion,
    type LaunchesPrivateFile,
    type LaunchesSharedFile
} from '@ruimte/contracts';
import { ClientSinks } from '../client-sinks.ts';
import { isUnanswered } from '../disk/fs-error.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { toPosix } from '../disk/posix-path.ts';
import { errorText } from '../error-text.ts';
import { cachedRepos, counterpartOf } from '../git/machine.ts';
import { type WorktreePlace } from '../git/worktree-place.ts';
import type { WorktreePort } from '../git/worktree-ports.ts';
import { PairedWriteRaced, PairedWriteStuck, recoverPaired, writePaired, type PairedFile } from '../projects/paired-write.ts';
import {
    PROJECT_FILE,
    rawOf,
    readSides,
    readTextOf,
    inPersonalOrder,
    restOf,
    serializeJson as serialize,
    sidePathsIn,
    versionedParser,
    takeMovedFiles,
    watchOutsideEdits,
    writeGitignoreIfMissing,
    closeLoaded,
    type JsonDocumentRead,
    type TwoSidedFile
} from '../projects/project-files.ts';
import type { ProjectWriteIO } from '../projects/project-write.ts';
import type { SessionSink } from '../wire.ts';
import { detectLaunches, type DescribedPlace } from './detect.ts';

const LAUNCHES_FILE = 'launches.json';
const PENDING_FILE = 'pending-launches.json';

type LaunchErrorCode =
    | 'project-not-found'
    | 'launch-not-found'
    | 'launches-invalid'
    | 'rev-conflict'
    | 'cwd-outside-project'
    | 'launch-closed'
    | 'launch-stuck'
    | 'launch-not-a-task'
    | 'launch-changed'
    | 'launch-timeout'
    | 'environment-not-ready';

export class LaunchError extends CodedError<LaunchErrorCode> {}

// How a launch, a check on a path and a file inside each say that the environment is not there.
const ENVIRONMENT_AWAY: ReadonlySet<string> = new Set(['environment-not-ready', 'not-ready', 'ended']);

/* Whether this only says that the environment of the project is not ready, so the same question may have an answer later. */
export function waitsForEnvironment(e: unknown): boolean {
    return e instanceof CodedError && ENVIRONMENT_AWAY.has(e.code);
}

/*
 * Whether a run that failed ended because its environment did, which says nothing about its task. `ask` is a question about
 * the project that only its environment can answer.
 */
export async function endedWithEnvironment({ exitCode, stopped }: Pick<LaunchStatus, 'exitCode' | 'stopped'>, ask: () => Promise<unknown>): Promise<boolean> {
    if (stopped || exitCode === null || exitCode === 0) {
        return false;
    }

    try {
        await ask();

        return false;
    } catch (e) {
        return waitsForEnvironment(e);
    }
}

/* What the store needs of the projects: where a project lives on this machine. */
interface LaunchProjects {
    /* The folder of a project this machine knows, open or not; null for one it does not. */
    folderOf(projectId: string): string | null;
    /* The worktrees of the repository the folder is in, which a launch may run in as an agent's cwd may. */
    worktreePaths(folder: string): Promise<string[]>;
    /* The environment a project belongs to, ready or not, which every approval counts for (`Environments.environmentOf`); null is the machine. */
    environmentOf(projectId: string): string | null;
    /* Where the project's own files are read and its launches run. Refused with `environment-not-ready` while nobody can read them there. */
    describedIn(projectId: string): Promise<DescribedPlace>;
}

/* What the store needs of the approvals: `CommandApprovals`, keyed on a launch instead of a node. */
interface LaunchApprovals {
    has(folder: string, nodeId: string, command: string): boolean;
    approve(folder: string, nodeId: string, command: string): Promise<void>;
}

/* What the store tells the secrets: which of them the launches still refer to, after a person's save. */
interface LaunchSecrets {
    retain(projectId: string, referenced: readonly { launchId: string; variable: string }[]): Promise<void>;
}

/*
 * A task a person chose to run in the worktrees of a project, under `$RUIMTE_HOME`: after a worktree chat settles
 * (`after-settle.ts`), or before one starts in a new worktree (`before-start.ts`).
 */
export interface WorktreeTaskChoices {
    choiceOf(projectId: string): { launchId: string } | null;
    choose(projectId: string, launchId: string | null): Promise<void>;
}

export interface AgentSaveOptions {
    /* Only for an agent of this machine in Full access, which the action judges. */
    approve?: boolean;
    /* The environment that agent runs in, null for the machine: its save approves nothing for another place. Absent checks nothing. */
    ranIn?: string | null;
    /* The launch as the agent read it, null for a new one; absent checks nothing, for a caller that read nothing. */
    expected?: LaunchConfigEntry | null;
}

/*
 * What an agent's save came to: `saved` when this save approved the launch, `kept` when it was approved and the save did
 * not change what it runs, `held` when it waits on a person. `held` says why only for a save that could have approved:
 * the launch waited on a person before this save (`outside`), it is a group with a launch that waits (`group`), or the
 * agent runs somewhere else than the project does by now (`elsewhere`).
 */
export interface AgentSave {
    rev: number;
    approval: 'saved' | 'kept' | 'held';
    held: 'outside' | 'group' | 'elsewhere' | null;
    worktrees: boolean;
}

/* Whether a launch stands as an agent read it; both come from `documentOf`, so the same launch serializes the same. */
function sameEntry(current: LaunchConfigEntry | undefined, expected: LaunchConfigEntry | null): boolean {
    if (current === undefined || expected === null) {
        return current === undefined && expected === null;
    }

    return JSON.stringify(current) === JSON.stringify(expected);
}

/* A launch as it runs on this machine: its overlay laid over it and its folder made absolute. */
export interface ResolvedLaunch {
    projectId: string;
    folder: string;
    launch: LaunchConfig;
    shared: boolean;
    cwd: string;
    command: string;
    env: Record<string, string>;
    url: string | null;
    port: number | null;
    /* The environment it runs in, null for the machine. An approval counts for that one alone. */
    environment: string | null;
    /* Approved for where it runs: the project folder, or the project's worktrees when `worktree` names one. */
    approved: boolean;
    /* The worktree it runs in, or the folder of a worktree set; absent where its own folder says. */
    worktree?: string;
}

interface LoadedLaunches {
    folder: string;
    // What the clients were last told the approvals for.
    environment: string | null;
    rev: number;
    // The exact text last read or written, so the watcher tells our own write from someone else's.
    sharedText: string;
    privateText: string;
    shared: LaunchFileEntry[];
    // The top level of each file past what this release reads, written back as it was.
    sharedRest: Record<string, unknown>;
    private: LaunchFileEntry[];
    privateRest: Record<string, unknown>;
    order: string[];
    overlays: Record<string, LaunchConfigOverlay>;
    watchers: DirectoryWatcher[];
    settle: Settled | null;
}

function pendingPathIn(folder: string): string {
    return join(folder, PROJECT_DIR, PRIVATE_DIR, PENDING_FILE);
}

const LAUNCH_SIDES: TwoSidedFile<LaunchesSharedFile, LaunchesPrivateFile> = {
    file: LAUNCHES_FILE,
    noun: 'launch file',
    version: LAUNCHES_VERSION,
    parseShared: versionedParser<LaunchesSharedFile>(LaunchesSharedFileSchema, LAUNCHES_VERSION),
    parsePrivate: versionedParser<LaunchesPrivateFile>(LaunchesPrivateFileSchema, LAUNCHES_VERSION),
    refusal: (message) => new LaunchError('launches-invalid', message)
};

const SHARED_KEYS = ['version', 'launches'];

const PRIVATE_KEYS = ['version', 'rev', 'order', 'launches', 'overlays'];

function launchesOf(entries: readonly LaunchFileEntry[]): LaunchConfig[] {
    return entries.flatMap((entry) => ('launch' in entry ? [entry.launch] : []));
}

function stripEntry(entry: LaunchConfigEntry): LaunchConfig {
    const { shared: _shared, overlay: _overlay, ...launch } = entry;
    return launch;
}

function isEmptyOverlay(overlay: LaunchConfigOverlay | undefined): boolean {
    return (
        overlay === undefined ||
        Object.values(overlay).every((value) => value === undefined || (typeof value === 'object' && value !== null && Object.keys(value).length === 0))
    );
}

/*
 * What an approval is kept under. The same folder is in both places, and a yes to a command inside an environment says
 * nothing about the machine or another environment. For the machine it is the key from before there were environments.
 */
function placedKeyOf(scope: 'launch' | 'launch-worktrees', { launch, environment }: Pick<ResolvedLaunch, 'launch' | 'environment'>): string {
    return environment === null ? `${scope}:${launch.id}` : `${scope}-inside:${JSON.stringify([environment, launch.id])}`;
}

function approvalKeyOf(resolved: Pick<ResolvedLaunch, 'launch' | 'environment'>): string {
    return placedKeyOf('launch', resolved);
}

function worktreesKeyOf(resolved: Pick<ResolvedLaunch, 'launch' | 'environment'>): string {
    return placedKeyOf('launch-worktrees', resolved);
}

/*
 * What a run in a worktree is approved as: the command, the environment and the folder relative to the
 * project, since the worktree itself differs from run to run. Null for a launch that runs outside the
 * project folder, which has no place in a worktree.
 */
function worktreesDigestOf(resolved: Pick<ResolvedLaunch, 'folder' | 'command' | 'cwd' | 'env'>): string | null {
    const inside = relative(resolved.folder, resolved.cwd);
    if (climbsOut(inside)) {
        return null;
    }
    return JSON.stringify(['worktrees', resolved.command, toPosix(inside), sortedEnv(resolved.env)]);
}

function sortedEnv(env: Record<string, string>): [string, string][] {
    return Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/* The digest of a launch that may run in a worktree at all, refused for any other. */
function worktreesDigestIn(resolved: ResolvedLaunch): string {
    if (resolved.launch.kind !== 'task' || resolved.command.trim() === '') {
        throw new LaunchError('launch-not-a-task', `${resolved.launch.name} is no task with a command, and only a task runs in a worktree on its own`);
    }
    const digest = worktreesDigestOf(resolved);
    if (digest === null) {
        throw new LaunchError('cwd-outside-project', `${resolved.launch.name} runs outside the project folder, so it has no place in a worktree`);
    }
    return digest;
}

/* The address of a launch in the environment it runs with, and the port a service waits on. */
function addressOf(launch: LaunchConfig, env: Readonly<Record<string, string>>): Pick<ResolvedLaunch, 'url' | 'port'> {
    const url = launchUrlOf(launch.url, env);

    return { url, port: launch.kind === 'service' ? launchPortOf(url ?? undefined) : null };
}

/* A launch as it runs in a worktree that has a port of its own: the port wins over the same variable of the launch. */
export function withWorktreePort(resolved: ResolvedLaunch, { port, variable }: WorktreePort): ResolvedLaunch {
    const env = { ...resolved.env, [variable]: String(port) };

    return { ...resolved, env, ...addressOf(resolved.launch, env) };
}

/* Everything that decides what runs, approved as one, so a change to any of it asks again. */
function digestOf(resolved: Pick<ResolvedLaunch, 'command' | 'cwd' | 'env'>): string {
    return JSON.stringify([resolved.command, resolved.cwd, sortedEnv(resolved.env)]);
}

/* What starting a launch runs: the launch itself, or the launches of a group the project still has, each once and in its order. */
export function startedMembersOf(launch: ResolvedLaunch, all: readonly ResolvedLaunch[]): ResolvedLaunch[] {
    if (launch.launch.kind !== 'group') {
        return [launch];
    }

    return [...new Set(launch.launch.launches)].map((id) => all.find((candidate) => candidate.launch.id === id)).filter((member) => member !== undefined);
}

/* Whether a start of this launch waits on nobody: a group counts once every launch it starts is approved. */
export function startsApproved(launch: ResolvedLaunch, all: readonly ResolvedLaunch[]): boolean {
    const started = startedMembersOf(launch, all);

    return started.length > 0 && started.every((member) => member.approved);
}

/*
 * What a launch waiting on approval would run, as a person reads it before saying yes. The port of its worktree stands
 * beside the environment, since the approval counts in every worktree and each has a port of its own.
 */
export function launchHeldOf(resolved: ResolvedLaunch, port: WorktreePort | null): LaunchHeld {
    return {
        launchId: resolved.launch.id,
        command: resolved.command,
        cwd: resolved.cwd,
        ...(Object.keys(resolved.env).length > 0 ? { env: resolved.env } : {}),
        name: resolved.launch.name,
        ...(port === null || resolved.worktree === undefined ? {} : { worktreePort: { port: port.port, variable: port.variable } })
    };
}

/* A short fingerprint of everything a launch's approval covers, for an id that has to name exactly what was listed. */
export function launchDigest(resolved: Pick<ResolvedLaunch, 'command' | 'cwd' | 'env' | 'environment'>): string {
    const { environment } = resolved;
    const digest = environment === null ? digestOf(resolved) : JSON.stringify([environment, digestOf(resolved)]);

    return createHash('sha256').update(digest).digest('hex').slice(0, 32);
}

/*
 * The launches of every project on this machine: `.ruimte/launches.json`, which a team commits, and
 * `.ruimte/private/launches.json`, which holds the rev, the order of the menu over both files, this
 * person's own launches and what a shared one keeps on this machine. Every write goes against the
 * rev it read. Whether a launch may run here is not in either file: an agent with a shell can write
 * both, so the approval lives under `$RUIMTE_HOME`.
 */
export class LaunchStore {
    private readonly projects: LaunchProjects;
    private readonly approvals: LaunchApprovals;
    private readonly secrets: LaunchSecrets | null;
    private readonly afterSettle: WorktreeTaskChoices;
    private readonly beforeStart: WorktreeTaskChoices;
    private readonly seams: WatchSeams;
    private readonly io: ProjectWriteIO | undefined;
    private readonly sinks = new ClientSinks();
    private readonly loaded = new Map<string, LoadedLaunches>();
    private readonly writes = new Serializer();

    constructor(options: {
        projects: LaunchProjects;
        approvals: LaunchApprovals;
        secrets?: LaunchSecrets;
        afterSettle: WorktreeTaskChoices;
        beforeStart: WorktreeTaskChoices;
        seams?: WatchSeams;
        io?: ProjectWriteIO;
    }) {
        this.projects = options.projects;
        this.approvals = options.approvals;
        this.secrets = options.secrets ?? null;
        this.afterSettle = options.afterSettle;
        this.beforeStart = options.beforeStart;
        this.seams = options.seams ?? SYSTEM_WATCH;
        this.io = options.io;
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    read(projectId: string): Promise<LaunchesDocument> {
        return this.writes.run(async () => this.documentOf(projectId, await this.load(projectId)));
    }

    /*
     * A person's save of the whole list. Which launches are shared is theirs to say, and every launch
     * it adds or changes counts as approved on this machine, the way a `project.save` that sets a
     * terminal's command does. The ids in `imported` are the exception: an import read them from a file
     * nobody on this machine wrote them in, so the first run asks.
     */
    save(projectId: string, baseRev: number, launches: readonly LaunchConfigEntry[], imported: readonly string[] = []): Promise<number> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            if (baseRev !== state.rev) {
                throw new LaunchError('rev-conflict', `The launches are at rev ${state.rev}, the save was based on ${baseRev}`);
            }
            if (await this.takeBeforeWrite(projectId, state)) {
                throw new LaunchError('rev-conflict', `The launches changed on disk; they are now at rev ${state.rev}`);
            }
            const environment = this.environmentOf(projectId);
            const before = new Map(this.resolvedAll(projectId, state, environment).map((resolved) => [resolved.launch.id, digestOf(resolved)]));
            await this.writeEntries(state, launches);

            const after = this.resolvedAll(projectId, state, environment);
            for (const resolved of after) {
                if (resolved.launch.kind !== 'group' && !imported.includes(resolved.launch.id) && before.get(resolved.launch.id) !== digestOf(resolved)) {
                    await this.approveOwn(resolved);
                }
            }
            // A person removing a secret's variable, or its launch, removes the secret too.
            await this.secrets?.retain(projectId, secretSlotsOf(after, state.overlays)).catch((e: unknown) => {
                console.error(`Dropping the unused secrets of ${projectId} failed:`, errorText(e));
            });
            this.emitChanged(projectId, state);
            return state.rev;
        });
    }

    /*
     * An agent's save of one launch, new or changed, through a tool. A launch that exists stays in its file with its
     * overlay; a new one goes where `shared` says. It never drops a secret, which only a person does.
     *
     * A launch that no longer stands as `expected` is refused rather than saved over or approved along. With `approve`
     * the save approves only what it decided, under the same lock: a new launch, or its change of one that was approved. A
     * launch that waited on a person before keeps waiting. A task chosen to run in worktrees follows the same rule there.
     */
    saveByAgent(projectId: string, launch: LaunchConfig, shared: boolean, options: AgentSaveOptions = {}): Promise<AgentSave> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            await this.takeBeforeWrite(projectId, state);
            const entries = this.documentOf(projectId, state).launches;
            const index = entries.findIndex((entry) => entry.id === launch.id);
            const existing = entries[index];

            if (options.expected !== undefined && !sameEntry(existing, options.expected)) {
                throw new LaunchError(
                    'launch-changed',
                    existing === undefined || options.expected === null
                        ? `A launch ${launch.id} appeared or went since you read the launches; read them again and save once more`
                        : `${existing.name} changed since you read it; read it again and save once more`
                );
            }

            // One place for the whole save, since a person may move the project while the files are written.
            const environment = this.environmentOf(projectId);
            const mayApprove = options.approve === true && (options.ranIn === undefined || options.ranIn === environment);
            const before = existing === undefined ? null : this.resolvedOne(projectId, state, launch.id, environment);

            const entry: LaunchConfigEntry =
                existing === undefined
                    ? { ...launch, shared }
                    : { ...launch, shared: existing.shared, ...(existing.overlay === undefined ? {} : { overlay: existing.overlay }) };

            await this.writeEntries(state, existing === undefined ? [...entries, entry] : entries.with(index, entry));

            const after = this.resolvedOne(projectId, state, launch.id, environment);
            let approval: AgentSave['approval'] = 'held';
            let held: AgentSave['held'] = null;
            let worktrees = false;

            if (launch.kind === 'group') {
                approval = this.documentOf(projectId, state).approved.includes(launch.id) ? 'kept' : 'held';
                held = approval === 'held' ? 'group' : null;
            } else if (before !== null && before.approved && digestOf(before) === digestOf(after)) {
                approval = 'kept';
            } else if (mayApprove && (before === null || before.approved)) {
                await this.approveOwn(after);
                approval = 'saved';
            } else if (options.approve === true) {
                held = mayApprove ? 'outside' : 'elsewhere';
            }

            if (mayApprove && before !== null) {
                worktrees = await this.approveChosenForWorktrees(projectId, before, after);
            }

            this.emitChanged(projectId, state);

            return { rev: state.rev, approval, held, worktrees };
        });
    }

    /*
     * A task chosen to run in worktrees, approved there again when it was approved there as it stood and this save
     * changed what it runs in a worktree; true when it was.
     */
    private async approveChosenForWorktrees(projectId: string, before: ResolvedLaunch, after: ResolvedLaunch): Promise<boolean> {
        const chosen = [this.afterSettle, this.beforeStart].some((choices) => choices?.choiceOf(projectId)?.launchId === after.launch.id);

        if (after.launch.kind !== 'task' || !chosen) {
            return false;
        }

        const was = worktreesDigestOf(before);
        const now = worktreesDigestOf(after);

        if (was === null || now === null || was === now || !this.approvals.has(before.folder, worktreesKeyOf(before), was)) {
            return false;
        }

        await this.approvals.approve(after.folder, worktreesKeyOf(after), now);

        return true;
    }

    /* Writes the whole list in the files it says, against the state as loaded, after the same checks for every save. */
    private async writeEntries(state: LoadedLaunches, launches: readonly LaunchConfigEntry[]): Promise<void> {
        let unread = '';
        const worktrees = await this.projects.worktreePaths(state.folder).catch((e: unknown) => {
            unread = `. The worktrees of the project cannot be read now: ${errorText(e)}`;

            return [];
        });
        const problem = problemIn(state.folder, worktrees, launches, unread);
        if (problem) {
            throw new LaunchError('launches-invalid', problem);
        }
        const shared = launches.filter((entry) => entry.shared);
        const own = launches.filter((entry) => !entry.shared);
        const known = new Set([...launchesOf(state.shared), ...shared].map((launch) => launch.id));
        // A shared launch that only another branch has, or that this release cannot read, keeps what this machine holds of it.
        const absent = Object.entries(state.overlays).filter(([id]) => !known.has(id));
        const given = shared.filter((entry) => !isEmptyOverlay(entry.overlay)).map((entry) => [entry.id, entry.overlay!] as const);
        await this.write(state, {
            shared: shared.map(stripEntry),
            own: own.map(stripEntry),
            order: launches.map((entry) => entry.id),
            overlays: Object.fromEntries([...absent, ...given])
        });
    }

    /*
     * Writes the private file at the next rev, and the shared one when `shared` says what is in it, with the entries this
     * release cannot read kept after the given ones. A crash leaves both files before the write or both after it.
     */
    private async write(
        state: LoadedLaunches,
        next: { shared?: readonly LaunchConfig[]; own: readonly LaunchConfig[]; order: string[]; overlays: Record<string, LaunchConfigOverlay> }
    ): Promise<void> {
        const { folder } = state;
        const paths = sidePathsIn(folder, LAUNCHES_FILE);
        const files: PairedFile[] = [];
        const sharedFile = next.shared && { version: LAUNCHES_VERSION, ...state.sharedRest, launches: [...next.shared, ...rawOf(state.shared)] };
        const sharedText = sharedFile === undefined ? state.sharedText : serialize(sharedFile);
        // A project that never shared a launch gets no file for git to see.
        const writesShared = sharedText !== state.sharedText && (state.sharedText !== '' || next.shared?.length !== 0);
        if (writesShared) {
            files.push({ path: paths.shared, before: state.sharedText || null, after: sharedText });
        }
        const privateFile = {
            version: LAUNCHES_VERSION,
            ...state.privateRest,
            rev: state.rev + 1,
            order: next.order,
            launches: [...next.own, ...rawOf(state.private)],
            overlays: next.overlays
        };
        const privateText = serialize(privateFile);
        // Last, since it carries the rev: a recovery that finds it written knows the whole save landed.
        files.push({ path: paths.own, before: state.privateText || null, after: privateText });
        await writeGitignoreIfMissing(join(folder, PROJECT_DIR, PROJECT_FILE));
        try {
            await writePaired(pendingPathIn(folder), files, this.io);
        } catch (e) {
            if (e instanceof PairedWriteRaced) {
                throw new LaunchError('rev-conflict', 'The launches changed while you saved. Nothing was saved');
            }
            throw e;
        }
        if (sharedFile !== undefined) {
            state.shared = readLaunchEntries(sharedFile.launches);
        }
        if (writesShared) {
            state.sharedText = sharedText;
        }
        state.privateText = privateText;
        state.rev = privateFile.rev;
        state.private = readLaunchEntries(privateFile.launches);
        state.order = next.order;
        state.overlays = next.overlays;
    }

    /* Finishes a save that was cut off between its two files. */
    private async recover(folder: string): Promise<void> {
        try {
            await recoverPaired(pendingPathIn(folder), { root: folder, paths: Object.values(sidePathsIn(folder, LAUNCHES_FILE)) });
        } catch (e) {
            if (e instanceof PairedWriteStuck) {
                throw new LaunchError('launches-invalid', e.message);
            }
            throw e;
        }
    }

    private resolvedOne(projectId: string, state: LoadedLaunches, launchId: string, environment = this.environmentOf(projectId)): ResolvedLaunch {
        const found = this.resolvedAll(projectId, state, environment).find((resolved) => resolved.launch.id === launchId);

        if (!found) {
            throw new LaunchError('launch-not-found', `This project has no launch ${launchId}`);
        }

        return found;
    }

    /*
     * A person saved a secret for a variable of a launch through a card: the variable becomes a
     * reference to it, in this machine's own file, since the secret never travels with the project.
     * That save is the person's yes to the change in environment, but only for a launch that was
     * approved as it stood; anything else about it still waits on a person's approval.
     */
    bindSecret(projectId: string, launchId: string, variable: string): Promise<void> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            await this.takeBeforeWrite(projectId, state);
            const current = this.resolvedAll(projectId, state).find((resolved) => resolved.launch.id === launchId);
            if (!current || current.launch.kind === 'group') {
                throw new LaunchError('launch-not-found', `This project has no launch ${launchId} to keep a secret for`);
            }
            if (isSecretReference(current.env[variable])) {
                return;
            }
            const wasApproved = current.approved;
            let overlays = state.overlays;
            let own = launchesOf(state.private);
            if (current.shared) {
                const overlay = state.overlays[launchId] ?? {};
                overlays = { ...state.overlays, [launchId]: { ...overlay, env: { ...overlay.env, [variable]: LAUNCH_SECRET_REFERENCE } } };
            } else {
                own = own.map((launch) => (launch.id === launchId ? { ...launch, env: { ...launch.env, [variable]: LAUNCH_SECRET_REFERENCE } } : launch));
            }
            await this.write(state, { own, order: state.order, overlays });
            if (wasApproved) {
                await this.approveOwn(this.resolvedOne(projectId, state, launchId, current.environment));
            }
            this.emitChanged(projectId, state);
        });
    }

    /*
     * An answer given for a launch as it was listed: approves only while what would run still hashes to `digest`, and says whether it
     * did. A launch edited between the list and the yes stays unapproved.
     */
    approveIfUnchanged(projectId: string, launchId: string, digest: string): Promise<boolean> {
        return this.approveTogether(projectId, (all) => {
            const resolved = all.find((entry) => entry.launch.id === launchId);

            return resolved === undefined || resolved.launch.kind === 'group' || launchDigest(resolved) !== digest ? null : [resolved];
        });
    }

    /*
     * A yes to several launches at once: `select` names them from the launches as they stand, or answers null to approve
     * none. Both happen in one write, so nothing changes a launch between that check and the last approval. With `place`
     * the launches stand as they run in that worktree, and the yes counts for every worktree of the project.
     */
    approveTogether(
        projectId: string,
        select: (all: readonly ResolvedLaunch[]) => readonly ResolvedLaunch[] | null,
        place: WorktreePlace | null = null
    ): Promise<boolean> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            await this.takeOutsideEdits(projectId, state);
            const own = this.resolvedAll(projectId, state);
            const selected = select(await this.placed(own, place));

            if (selected === null) {
                return false;
            }

            for (const resolved of selected.filter((entry) => !entry.approved)) {
                if (resolved.worktree === undefined) {
                    await this.approveOwn(resolved);
                } else {
                    await this.approveForWorktrees(own.find((entry) => entry.launch.id === resolved.launch.id)!);
                }
            }

            this.emitChanged(projectId, state);

            return true;
        });
    }

    /* A person's yes to a launch in the project's worktrees, given in the launch menu; of a group, to every launch of it that has a place there. */
    approveWorktrees(projectId: string, launchId: string): Promise<void> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            await this.takeBeforeWrite(projectId, state);
            const all = this.resolvedAll(projectId, state);
            const launch = this.resolvedOne(projectId, state, launchId);
            const inside = startedMembersOf(launch, all).filter((member) => worktreesDigestOf(member) !== null);

            if (inside.length === 0) {
                throw new LaunchError('cwd-outside-project', `${launch.launch.name} runs outside the project folder, so it has no place in a worktree`);
            }

            for (const member of inside) {
                await this.approveForWorktrees(member);
            }

            this.emitChanged(projectId, state);
        });
    }

    /* A yes to the launch as it runs in the project folder, there and in the environment it was resolved for. */
    private approveOwn(own: ResolvedLaunch): Promise<void> {
        return this.approvals.approve(own.folder, approvalKeyOf(own), digestOf(own));
    }

    /* `own` is the launch as it stands in the project folder, which the approval for worktrees is relative to. */
    private async approveForWorktrees(own: ResolvedLaunch): Promise<void> {
        const digest = worktreesDigestOf(own);

        if (digest !== null && !this.approvals.has(own.folder, worktreesKeyOf(own), digest)) {
            await this.approvals.approve(own.folder, worktreesKeyOf(own), digest);
        }
    }

    private approvedForWorktrees(own: ResolvedLaunch): boolean {
        const digest = worktreesDigestOf(own);

        return own.launch.kind !== 'group' && digest !== null && this.approvals.has(own.folder, worktreesKeyOf(own), digest);
    }

    /*
     * The launches as they run in a worktree: each at the same folder there, under the approval for worktrees. One that
     * runs outside the project folder has no place in it and stays as it is.
     */
    private async placed(all: readonly ResolvedLaunch[], place: WorktreePlace | null): Promise<ResolvedLaunch[]> {
        if (place === null) {
            return [...all];
        }

        return Promise.all(
            all.map(async (own) => {
                const cwd = own.launch.kind === 'group' || worktreesDigestOf(own) === null ? null : await counterpartOf(place, own.cwd);

                return cwd === null ? own : { ...own, cwd, worktree: place.path, approved: this.approvedForWorktrees(own) };
            })
        );
    }

    /*
     * A person's choice of the task to run in a worktree chat's worktree once its turn settles, or of
     * none. Choosing one approves its command and environment for the project's worktrees as they
     * stand now, the way a save approves what it changes.
     */
    chooseAfterSettle(projectId: string, launchId: string | null): Promise<void> {
        return this.chooseForWorktrees(this.afterSettle, projectId, launchId);
    }

    /* The same choice for the task that runs in a new worktree before the first chat in it starts. */
    chooseBeforeStart(projectId: string, launchId: string | null): Promise<void> {
        return this.chooseForWorktrees(this.beforeStart, projectId, launchId);
    }

    private chooseForWorktrees(choices: WorktreeTaskChoices, projectId: string, launchId: string | null): Promise<void> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);

            if (launchId !== null) {
                const resolved = this.resolvedOne(projectId, state, launchId);
                await this.approvals.approve(state.folder, worktreesKeyOf(resolved), worktreesDigestIn(resolved));
            }

            await choices.choose(projectId, launchId);
            this.emitChanged(projectId, state);
        });
    }

    /* A task as it would run in the project folder of a worktree, and whether a person approved it for worktrees as it stands. */
    inWorktree(projectId: string, launchId: string, worktreeFolder: string): Promise<ResolvedLaunch> {
        return this.writes.run(async () => {
            const state = await this.load(projectId);
            const resolved = this.resolvedOne(projectId, state, launchId);
            const digest = worktreesDigestIn(resolved);
            return {
                ...resolved,
                cwd: join(worktreeFolder, relative(state.folder, resolved.cwd)),
                approved: this.approvals.has(state.folder, worktreesKeyOf(resolved), digest)
            };
        });
    }

    /* With `place`, the launches as they run in that worktree. */
    resolveAll(projectId: string, place: WorktreePlace | null = null): Promise<ResolvedLaunch[]> {
        return this.writes.run(async () => this.placed(this.resolvedAll(projectId, await this.load(projectId)), place));
    }

    /* What the project's own files describe, in the folder and each checkout the git panel knows. */
    async detect(projectId: string, sources?: readonly string[]): Promise<LaunchSuggestion[]> {
        const folder = this.projects.folderOf(projectId);
        if (folder === null) {
            throw new LaunchError('project-not-found', `No project ${projectId} on this machine`);
        }
        const place = await this.projects.describedIn(projectId);
        const { repos } = await cachedRepos(folder).catch(() => ({ repos: [] }));
        try {
            return await detectLaunches(
                folder,
                repos.map((repo) => repo.path),
                place,
                sources
            );
        } catch (e) {
            // Half a list would read as the whole one.
            if (isUnanswered(e)) {
                throw new LaunchError('environment-not-ready', errorText(e));
            }
            throw e;
        }
    }

    resolve(projectId: string, launchId: string): Promise<ResolvedLaunch> {
        return this.writes.run(async () => this.resolvedOne(projectId, await this.load(projectId), launchId));
    }

    /* Stops watching a project the last client closed; the next read loads it again. */
    closeProject(projectId: string): void {
        closeLoaded(this.loaded, projectId);
    }

    closeAll(): void {
        for (const projectId of [...this.loaded.keys()]) {
            this.closeProject(projectId);
        }
    }

    /* The environment the launches of a project belong to now; null is the machine. */
    environmentOf(projectId: string): string | null {
        return this.projects.environmentOf(projectId);
    }

    /* The place of a project may be another one now, where other approvals count, so who shows them hears it. */
    placeMoved(key: PlaceKey): void {
        for (const [projectId, state] of this.loaded) {
            if (projectKey(projectId) === key && state.environment !== this.environmentOf(projectId)) {
                this.emitChanged(projectId, state);
            }
        }
    }

    private resolvedAll(projectId: string, state: LoadedLaunches, environment = this.environmentOf(projectId)): ResolvedLaunch[] {
        const sharedIds = new Set(launchesOf(state.shared).map((launch) => launch.id));
        return ordered(state).map((launch) => {
            const shared = sharedIds.has(launch.id);
            const overlay = shared ? state.overlays[launch.id] : undefined;
            const cwd = launchCwdOf(state.folder, { cwd: launch.cwd, overlay });
            const env = { ...launch.env, ...overlay?.env };
            const command = launch.command ?? '';
            const resolved = {
                projectId,
                folder: state.folder,
                launch,
                shared,
                cwd,
                command,
                env,
                environment,
                ...addressOf(launch, env)
            };
            return { ...resolved, approved: launch.kind !== 'group' && this.approvals.has(state.folder, approvalKeyOf(resolved), digestOf(resolved)) };
        });
    }

    private documentOf(projectId: string, state: LoadedLaunches): LaunchesDocument {
        const resolved = this.resolvedAll(projectId, state);
        const afterSettle = this.worktreeTaskOf(this.afterSettle, projectId, state.folder, resolved);
        const beforeStart = this.worktreeTaskOf(this.beforeStart, projectId, state.folder, resolved);
        const forWorktrees = resolved.map((entry) => ({ ...entry, approved: this.approvedForWorktrees(entry) }));
        const worktrees = forWorktrees.filter((entry) => startsApproved(entry, forWorktrees)).map((entry) => entry.launch.id);

        return {
            rev: state.rev,
            launches: resolved.map(({ launch, shared }) => {
                const overlay = shared ? state.overlays[launch.id] : undefined;
                return { ...launch, shared, ...(overlay ? { overlay } : {}) };
            }),
            approved: resolved.filter((entry) => startsApproved(entry, resolved)).map((entry) => entry.launch.id),
            ...(afterSettle === null ? {} : { afterSettle }),
            ...(beforeStart === null ? {} : { beforeStart }),
            ...(worktrees.length === 0 ? {} : { worktrees })
        };
    }

    /* The task chosen for worktrees that the project still has, and whether it is approved there as it stands. */
    private worktreeTaskOf(
        choices: WorktreeTaskChoices | null,
        projectId: string,
        folder: string,
        resolved: readonly ResolvedLaunch[]
    ): { launchId: string; approved: boolean } | null {
        const launchId = choices?.choiceOf(projectId)?.launchId;
        const chosen = resolved.find((entry) => entry.launch.id === launchId);

        if (!chosen) {
            return null;
        }

        const digest = worktreesDigestOf(chosen);
        const approved = chosen.launch.kind === 'task' && digest !== null && this.approvals.has(folder, worktreesKeyOf(chosen), digest);

        return { launchId: chosen.launch.id, approved };
    }

    private emitChanged(projectId: string, state: LoadedLaunches): void {
        state.environment = this.environmentOf(projectId);
        this.sinks.emit({ event: 'launches.changed', payload: { projectId, document: this.documentOf(projectId, state) } });
    }

    private async load(projectId: string): Promise<LoadedLaunches> {
        const known = this.loaded.get(projectId);
        if (known) {
            return known;
        }
        const folder = this.projects.folderOf(projectId);
        if (folder === null) {
            throw new LaunchError('project-not-found', `No project ${projectId} on this machine`);
        }
        const state: LoadedLaunches = {
            folder,
            environment: this.environmentOf(projectId),
            rev: 0,
            sharedText: '',
            privateText: '',
            shared: [],
            sharedRest: {},
            private: [],
            privateRest: {},
            order: [],
            overlays: {},
            watchers: [],
            settle: null
        };
        await this.recover(folder);
        const [shared, own] = await readSides(folder, LAUNCH_SIDES, { setAside: 'unless-conflicted' });
        takeShared(state, shared);
        takePrivate(state, own);
        this.loaded.set(projectId, state);
        this.watch(projectId, state);
        return state;
    }

    /* Takes in a write the watcher has not reported yet; `unreadable` when a file does not parse, whatever the other one held. */
    private async takeOutsideEdits(projectId: string, state: LoadedLaunches): Promise<'none' | 'taken' | 'unreadable'> {
        await this.recover(state.folder);
        const [shared, own] = await readSides(state.folder, LAUNCH_SIDES, { setAside: false });
        const taken = takeMovedFiles(state, shared, own, takeShared, takePrivate);
        if (taken) {
            this.emitChanged(projectId, state);
        }
        if (readTextOf(shared) === null || readTextOf(own) === null) {
            return 'unreadable';
        }
        return taken ? 'taken' : 'none';
    }

    /*
     * The same before a write, which refuses a file that a merge left broken: writing over it would lose what came in.
     * Never as a `rev-conflict`: a client answers that by reading again, and every next try would fail the same way.
     */
    private async takeBeforeWrite(projectId: string, state: LoadedLaunches): Promise<boolean> {
        const outside = await this.takeOutsideEdits(projectId, state);
        if (outside === 'unreadable') {
            throw new LaunchError('launches-invalid', 'Could not read launches.json, perhaps after a merge conflict. Fix the file, then save again.');
        }
        return outside === 'taken';
    }

    private watch(projectId: string, state: LoadedLaunches): void {
        const { settle, watchers } = watchOutsideEdits({
            seams: this.seams,
            writes: this.writes,
            folder: state.folder,
            file: LAUNCHES_FILE,
            what: 'launches',
            current: () => this.loaded.get(projectId) === state,
            take: () => this.takeOutsideEdits(projectId, state)
        });
        state.settle = settle;
        state.watchers = watchers;
    }
}

/* The secrets the launches refer to, and those of an overlay whose launch the project does not have now. */
function secretSlotsOf(launches: readonly ResolvedLaunch[], overlays: Readonly<Record<string, LaunchConfigOverlay>>): { launchId: string; variable: string }[] {
    const envs = [
        ...launches.map((resolved) => [resolved.launch.id, resolved.env] as const),
        ...Object.entries(overlays).map(([launchId, overlay]) => [launchId, overlay.env ?? {}] as const)
    ];

    return envs.flatMap(([launchId, env]) =>
        Object.entries(env)
            .filter(([, value]) => isSecretReference(value))
            .map(([variable]) => ({ launchId, variable }))
    );
}

function takeShared(state: LoadedLaunches, read: JsonDocumentRead<LaunchesSharedFile>): void {
    if (read.kind !== 'ok') {
        if (read.kind === 'missing') {
            state.sharedText = '';
            state.shared = [];
            state.sharedRest = {};
        }
        return;
    }
    state.sharedText = read.text;
    state.shared = readLaunchEntries(read.document.launches);
    state.sharedRest = restOf(read.document, SHARED_KEYS);
}

function takePrivate(state: LoadedLaunches, read: JsonDocumentRead<LaunchesPrivateFile>): void {
    if (read.kind !== 'ok') {
        if (read.kind === 'missing') {
            state.privateText = '';
            state.private = [];
            state.order = [];
            state.overlays = {};
            state.privateRest = {};
        }
        return;
    }
    state.privateText = read.text;
    state.rev = read.document.rev;
    state.private = readLaunchEntries(read.document.launches ?? []);
    state.order = read.document.order ?? [];
    state.overlays = read.document.overlays ?? {};
    state.privateRest = restOf(read.document, PRIVATE_KEYS);
}

function ordered(state: LoadedLaunches): LaunchConfig[] {
    return inPersonalOrder([...launchesOf(state.shared), ...launchesOf(state.private)], state.order);
}

/*
 * The first rule a list of launches breaks, or null. A folder is held to the project here as far as
 * the words go; the start holds it to the real path again, since a symlink can move in between. `unread` ends what is
 * said of a folder outside the project when its worktrees could not be read, since it may be in one.
 */
function problemIn(folder: string, worktrees: readonly string[], launches: readonly LaunchConfigEntry[], unread = ''): string | null {
    const ids = new Set<string>();
    for (const launch of launches) {
        if (ids.has(launch.id)) {
            return `Two launches share the id "${launch.id}"`;
        }
        ids.add(launch.id);
    }
    const kinds = new Map(launches.map((launch) => [launch.id, launch.kind]));
    for (const launch of launches) {
        const gap = launchGap(launch);
        if (launch.kind === 'group') {
            const members = launch.launches ?? [];
            if (gap === 'members') {
                return `The group "${launch.name}" starts no launch`;
            }
            const missing = members.find((id) => !kinds.has(id));
            if (missing !== undefined) {
                return `The group "${launch.name}" starts "${missing}", which is not a launch`;
            }
            if (members.some((id) => kinds.get(id) === 'group')) {
                return `The group "${launch.name}" starts another group; a group only starts launches`;
            }
            continue;
        }
        if (gap === 'command') {
            return `The launch "${launch.name}" has no command`;
        }
        for (const cwd of [launch.cwd, launch.overlay?.cwd]) {
            if (cwd === undefined) {
                continue;
            }
            const path = launchCwdOf(folder, { cwd });
            if (!isWithin(folder, path) && !worktrees.some((root) => isWithin(root, path))) {
                return `The folder of "${launch.name}" is outside the project: ${path}${unread}`;
            }
        }
        if (launch.shared && launch.cwd !== undefined && isAbsolute(launch.cwd)) {
            return `The folder of "${launch.name}" is an absolute path, which other machines may not have. Keep this launch on this machine`;
        }
    }
    return null;
}
