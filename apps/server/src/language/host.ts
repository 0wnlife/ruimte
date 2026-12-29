import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import {
    ErrorCodes,
    LspError,
    fileUriToPath,
    pathToFileUri,
    planWorkspaceOperations,
    StaleResultError,
    TextMirror,
    watchesFile,
    type ApplyWorkspaceEditParams,
    type ApplyWorkspaceEditResult,
    type Diagnostic,
    type CreatedFile,
    type DeletedFile,
    type MessageActionItem,
    type RenamedFile,
    type ShowDocumentParams,
    type ShowDocumentResult,
    type ShowMessageRequestParams,
    type WorkspaceEdit,
    type WorkspaceEditPlan,
    type WorkspaceEditSource
} from '@adecore/lsp';
import { KeyedSerializer } from '@adecore/utils/async';
import { isWithin } from '@adecore/utils/path';
import {
    LANGUAGE_ERROR_CODES,
    LANGUAGE_METHODS,
    isPathBelow,
    resolveStoredPath,
    storedPathOf,
    type LanguageCommandResult,
    type LanguageDocumentOpenResult,
    type CustomLanguageServer,
    type CustomLanguageServerInput,
    type LanguageCustomCheckResult,
    type LanguageLogLine,
    type LanguageMethod,
    type LanguageRequestResult,
    type LanguageServerId,
    type LanguageServerKind,
    type LanguageServerState,
    type LanguageServerStatus
} from '@ruimte/contracts';
import type {
    LanguageCommandPayload,
    LanguageDiagnosticsEvent,
    LanguageDocumentChangePayload,
    LanguageDocumentOpenPayload,
    LanguageDocumentTargetPayload,
    LanguageEditAnswerPayload,
    LanguageMessageAnswerPayload,
    LanguageMessageEvent,
    LanguageRequestPayload,
    LanguageShowEvent,
    LanguageTraceValue,
    LanguageWillSavePayload
} from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import type { FileDownload } from '../disk/download.ts';
import { isUnanswered } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { ifInside } from '../disk/machine-start.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import { errorText } from '../error-text.ts';
import { realTimers, type Timers } from '../timers.ts';
import type { SessionEvent, SessionSink } from '../wire.ts';
import { CustomLanguageServers, customProfile, UnsavedRemoval } from './custom.ts';
import { ProjectFileWatcher, type FileChange } from './file-watch.ts';
import { pinnedItem, tagHierarchy } from './hierarchy.ts';
import { InsidePrograms } from './inside-programs.ts';
import { InsideStubs, type InsidePhpPaths } from './inside-stubs.ts';
import {
    catalogPrograms,
    insideProfile,
    insideProgram,
    insideSql,
    missingInside,
    missingOwnInside,
    NO_ENVIRONMENTS,
    sameHome,
    type InsideExec,
    type InsideHome,
    type LanguageInside,
    type WantedProgram
} from './inside.ts';
import { LanguageInstaller, type CheckoutRevision } from './installer.ts';
import { LanguageError } from './language-error.ts';
import { findManifests } from './manifests.ts';
import { MERGED_METHODS, mergeAnswers, mergeProviders } from './merge.ts';
import { nativeStorageOf, nativeStubsOf, type NativePolicy } from './native.ts';
import {
    activates,
    additionKindsForLanguage,
    alongsideKindsForPath,
    CATALOG_KINDS,
    componentServes,
    documentLanguageId,
    KIND_PROFILES,
    kindForLanguage,
    usesVue,
    type CatalogKind,
    type ComponentProfile,
    type KindProfile,
    type ProjectFacts,
    type ProjectSqlSettings
} from './profiles.ts';
import { LinkedFiles, MachineFiles, type AgentWorktrees, type MachineFilesOptions } from './project-files.ts';
import { bunRuntime, runCommand, spawnLanguageProcess, type LanguageRuntime, type RunCommand, type SpawnLanguageProcess } from './runtime.ts';
import { LanguageServer, levelOf, MERGE_DEADLINE_MS, titleOf, type LanguageServerHooks, type SharedDocument } from './server.ts';
import { StorageGate } from './storage-gate.ts';
import { BUILD_HELD_MESSAGE, WorktreeBuildChoices } from './worktree-build.ts';

/* How long an agent's call waits for a server of its file to come up, which a project that loads for a while can take. */
const AGENT_READY_MS = 30_000;

/* How long an agent's call waits for the first report of a server that pushes its diagnostics rather than being asked. */
const AGENT_PUSH_MS = 3_000;

/* One file as an agent's call holds it (`LanguageHost.forAgent`). */
export interface AgentDocument {
    absolutePath: string;
    text: string;
    /* Whether a client holds the file open with text that differs from what is on disk. */
    unsaved: boolean;
    servers: Array<{
        kind: LanguageServerId;
        state: LanguageServerState | 'not-installed';
        message?: string;
        buildHeld?: true;
        /* Why the environment of the project does not have the server, which no install on this machine changes. */
        missingInside?: string;
    }>;
    request(method: LanguageMethod, params: object): Promise<LanguageRequestResult>;
    /* What each process last found in the document, after asking those that are asked. */
    diagnostics(): Promise<Array<{ server: string; diagnostics: Diagnostic[] }>>;
}

function isCatalogKind(id: LanguageServerId): id is CatalogKind {
    return id in KIND_PROFILES;
}

/* What a kind builds of the code it reads (`KindProfile.runsBuildCode`); nothing for a server of a person's own. */
function buildCodeOf(kind: LanguageServerId): KindProfile['runsBuildCode'] {
    return isCatalogKind(kind) ? KIND_PROFILES[kind].runsBuildCode : undefined;
}

/* The wire still names a retired kind (`CatalogKind`), which has nothing to install, go back to or prefer. */
function catalogKindOf(kind: LanguageServerKind): CatalogKind {
    if (!isCatalogKind(kind)) {
        throw new LanguageError(LANGUAGE_ERROR_CODES.invalidServer, `No language server ${kind}`);
    }

    return kind;
}

const HELD_MESSAGE = 'Its command changed outside Ruimte. Check it and save it to start this server.';

/* Whether the project still holds the document, which a client or the project going may have ended during an await. */
function isOpenIn(project: ProjectLanguage, document: SharedDocument): boolean {
    return project.documents.get(document.absolutePath) === document;
}

function runsFor(server: CustomLanguageServer, folder: string): boolean {
    return server.projects === undefined || server.projects.includes(folder);
}

interface LanguageHostOptions extends MachineFilesOptions {
    /* `$RUIMTE_HOME/language-servers`. */
    root: string;
    folderOf(projectId: string): string | null;
    /* The clients that have the project open, which hear its diagnostics and statuses. */
    holders(projectId: string): string[];
    /* The line a client's file requests stop at; a file under the machine's own state is refused. */
    machineHome: { refuse(path: string): Promise<void> };
    runtime?: LanguageRuntime;
    spawn?: SpawnLanguageProcess;
    run?: RunCommand;
    /* Where a toolchain's program may be (`LanguageInstallerOptions.findProgram`). */
    findProgram?: (program: string) => string[];
    clock?: Timers;
    now?: () => number;
    /* The projects whose servers run inside an environment; without it those of every project run on the machine. */
    inside?: LanguageInside;
    /* The servers of a person's own; by default the file beside the installs. */
    custom?: CustomLanguageServers;
    /* Which repositories let their servers build code in the worktrees of agents; by default the file beside the installs. */
    worktreeBuild?: WorktreeBuildChoices;
    /* Native servers use a selected standalone checkout or the pinned release. */
    native?: NativePolicy;
    download?: FileDownload;
    /* How the revision of a checkout a native kind builds from is read; git by default. */
    checkoutRevision?: CheckoutRevision;
    /* What the project's SQL comes down to for the servers that read it; without it they start with none. */
    sqlSettings?: (projectId: string) => Promise<ProjectSqlSettings | null>;
}

export interface PhpCache {
    /* `language-servers/php-native/storage`, which holds `cache` and `stubs`. */
    storage: string;
    /* The stubs commits of the current and previous install. */
    keptStubs: string[];
    liveFolders(): string[];
    liveStubsDirs(): string[];
    anyLive(): boolean;
    hold<T>(work: () => Promise<T>): Promise<T>;
}

/* A project as far as where its files are and its servers run. */
interface MachinePlace {
    projectId: string;
    folder: string;
    inside: null;
    files: MachineFiles;
}

interface InsidePlace {
    projectId: string;
    folder: string;
    inside: InsideHome;
    files: LinkedFiles;
}

type ProjectPlace = MachinePlace | InsidePlace;

/* What a status says of a server apart from how it does. */
type ServerIdentity = Pick<LanguageServerStatus, 'server' | 'version' | 'name' | 'languages' | 'patterns' | 'update' | 'previous' | 'message'>;

/* The same inside, where nothing of the machine's install applies: not its version, its updates or why one failed. */
function insideIdentity({ update: _update, previous: _previous, message: _message, ...identity }: ServerIdentity): ServerIdentity {
    return { ...identity, version: '' };
}

type ProjectLanguage = ProjectPlace & {
    documents: Map<string, SharedDocument>;
    servers: Map<LanguageServerId, LanguageServer>;
    /* Whether the project uses Vue, which sends its scripts to the Vue kind; unknown until its `package.json` was read or a `.vue` file opened. */
    vue: boolean | undefined;
    vueCheck: Promise<boolean> | undefined;
    /* Per server, the commands of clients in the order they came. */
    commands: Map<LanguageServer, CommandLine>;
    /* Watches the project's files while a server of it asked to hear about them. */
    watcher: ProjectFileWatcher | null;
    /* Whether the project folder lies in a worktree of an agent whose build code a person has not allowed; as of the last document that asked. */
    buildHeld: boolean;
    /* Whether a person allowed building in the worktrees of agents of the project's repository, which has some; as of the same read. */
    buildAllowed: boolean;
};

/*
 * LSP ties no `workspace/applyEdit` to the request that caused it, so a server runs one command at a
 * time and an edit it asks for goes to the client of that command.
 */
interface CommandLine {
    clientId: string | null;
    tail: Promise<void>;
    waiting: number;
}

/* An edit a server asked for and a client has not answered yet. */
interface PendingEdit {
    projectId: string;
    clientId: string;
    settle(result: ApplyWorkspaceEditResult): void;
}

/* The problems a server holds for one file of the project, as a whole-project pull left them. */
interface WorkspaceProblems {
    server: string;
    path: string;
    absolutePath: string;
    diagnostics: Diagnostic[];
}

/* A `window/showMessageRequest` that waits for a person to pick one of its actions. */
interface PendingMessage {
    projectId: string;
    server: LanguageServer;
    items: readonly MessageActionItem[];
    settle(item: MessageActionItem | null): void;
}

const EDIT_ANSWER_MS = 30_000;

function withoutItemData(params: object): object {
    const { item } = params as { item: Record<string, unknown> };
    const { data: _data, ...rest } = item;
    return { ...params, item: rest };
}

/* How a shell calls the program of a server for a file. */
export interface ShellCall {
    /* The program as that shell finds it; null while it is not there. */
    program: string | null;
    file: string;
    /* Whether that shell has the files of this machine, such as a schema snapshot. */
    seesMachine: boolean;
    /* Why it is not there, for one that runs inside an environment. */
    missing?: string;
}

/* What a file operation leaves to the host: the operation itself (`move`: the move, the create or the delete) and the writing of a file no client holds open. */
export interface FileMove {
    move(): Promise<void>;
    /* Why an edit that writes, makes, moves or deletes these paths is left out whole; null when it may be made. Rejects when that cannot be told now. */
    refusal(paths: readonly string[]): Promise<string | null>;
    write(path: string, text: string): Promise<void>;
    /* Makes a file that is not there with its text, and fails when it is. */
    create(path: string, text: string): Promise<void>;
    /* Moves a file or folder a server's edit moves; `overwrite` replaces a file that is there. */
    rename(from: string, to: string, overwrite: boolean): Promise<void>;
    delete(path: string): Promise<void>;
}

function isUnavailable(error: unknown): boolean {
    return error instanceof LanguageError && error.code === LANGUAGE_ERROR_CODES.unavailable;
}

/* The text of the project's `package.json`; null as well while it cannot be read, since every open document is judged again once it can. */
async function packageJsonOf({ files, folder }: ProjectPlace): Promise<string | null> {
    try {
        return await files.read(join(folder, 'package.json'));
    } catch (error) {
        if (isUnavailable(error)) {
            return null;
        }

        throw error;
    }
}

/* What a failure of the LSP client is on the wire. */
function translated(error: unknown): unknown {
    if (error instanceof StaleResultError) {
        return new LanguageError(LANGUAGE_ERROR_CODES.staleDocument, error.message);
    }
    if (error instanceof LspError) {
        const code =
            error.code === ErrorCodes.ServerNotInitialized
                ? LANGUAGE_ERROR_CODES.unavailable
                : error.code === ErrorCodes.MethodNotFound
                  ? LANGUAGE_ERROR_CODES.unsupported
                  : error.code === ErrorCodes.RequestCancelled
                    ? LANGUAGE_ERROR_CODES.cancelled
                    : LANGUAGE_ERROR_CODES.failed;
        return new LanguageError(code, error.message);
    }
    return error;
}

/*
 * The language side of the daemon. It is the LSP client of every server, one per project per kind,
 * and the one owner of each document's text and version, so any number of clients share what a
 * server sees. A server starts when a document that needs it opens (and it is installed), and ends
 * only when its project closes, since starting one again for every file opened costs seconds of
 * indexing. Installing happens only through `install`, which a person's request calls, so no tool and
 * no agent reaches it.
 */
export class LanguageHost {
    private readonly options: LanguageHostOptions;
    /* The files of every project on the machine. */
    private readonly machine: MachineFiles;
    private readonly installer: LanguageInstaller;
    private readonly custom: CustomLanguageServers;
    private readonly worktreeBuild: WorktreeBuildChoices;
    /* One switch of build code at a time per main checkout, so two presses never save or apply out of order. */
    private readonly buildSwitches = new KeyedSerializer();
    private readonly clock: Timers;
    private readonly sinks = new ClientSinks((clientId) => this.dropClient(clientId));
    private readonly projects = new Map<string, ProjectLanguage>();
    private readonly ending = new Set<ProjectLanguage>();
    private readonly phpGate = new StorageGate();
    private readonly insideStubs = new InsideStubs();
    private readonly edits = new Map<string, PendingEdit>();
    private editCounter = 0;
    private agentCalls = 0;
    private readonly messages = new Map<string, PendingMessage>();
    private messageCounter = 0;
    /* What an agent's call waits on: a server that comes up or a report that comes in. */
    private readonly waiters = new Set<() => void>();
    private readonly inside: LanguageInside;
    /* The servers the environments of projects inside have. */
    private readonly programs: InsidePrograms;
    /* What follows an environment that came or went, or a project that was linked or unlinked, one at a time per project. */
    private readonly insideTurns = new KeyedSerializer();
    private readonly unhearPlaces: () => void;
    private readonly hooks: LanguageServerHooks = {
        status: (server) => {
            this.toHolders(server.projectId, { event: 'language.status', payload: { projectId: server.projectId, status: this.statusNow(server) } });

            // A prompt of a server that went down has nobody to answer it.
            if (server.state !== 'ready' && server.state !== 'indexing') {
                this.settleMessages((pending) => pending.server === server);
            }

            this.wake();
        },
        workspaceReport: (server, component, uri, diagnostics) => {
            const project = this.projects.get(server.projectId);
            const path = fileUriToPath(uri);

            if (project !== undefined && path !== null) {
                const payload: LanguageDiagnosticsEvent = {
                    projectId: server.projectId,
                    path: storedPathOf(project.folder, path),
                    server: component,
                    diagnostics
                };

                this.toHolders(server.projectId, { event: 'language.diagnostics', payload });
            }
        },
        message: (server, profile, params, request) => this.receiveMessage(server, profile, params, request),
        showDocument: (server, profile, params) => this.showDocumentOf(server, profile, params),
        diagnostics: (document, component, params) => {
            document.reported ??= new Map();
            document.reported.set(component, params.diagnostics);
            this.wake();
            const projectId = this.projectOf(document);
            if (projectId !== null) {
                const payload: LanguageDiagnosticsEvent = { projectId, path: document.storedPath, server: component, diagnostics: params.diagnostics };
                if (params.version !== undefined) {
                    payload.version = params.version;
                }
                this.toHolders(projectId, { event: 'language.diagnostics', payload });
            }
        },
        applyEdit: (server, params) => this.askForEdit(server, params),
        watching: (server) => this.syncWatcher(server.projectId),
        providers: (document) => {
            const projectId = this.projectOf(document);
            const project = projectId === null ? undefined : this.projects.get(projectId);
            if (projectId !== null && project) {
                this.toHolders(projectId, {
                    event: 'language.providers',
                    payload: { projectId, path: document.storedPath, providers: this.providersOf(project, document) }
                });
            }
        }
    };

    constructor(options: LanguageHostOptions) {
        this.options = options;
        this.machine = new MachineFiles(options);
        this.inside = options.inside ?? NO_ENVIRONMENTS;
        this.programs = new InsidePrograms({
            exec: (projectId, folder) => this.inside.exec(projectId, folder),
            wanted: (folder) => this.wantedInside(folder),
            changed: (projectId, servers) => this.insideProgramsChanged(projectId, servers)
        });
        this.unhearPlaces = this.inside.onChange((key) => this.placeChanged(key));
        this.custom = options.custom ?? new CustomLanguageServers({ path: join(options.root, 'custom.json') });
        this.worktreeBuild = options.worktreeBuild ?? new WorktreeBuildChoices({ path: join(options.root, 'worktree-build.json') });
        this.clock = options.clock ?? realTimers;
        this.installer = new LanguageInstaller({
            root: options.root,
            runtime: options.runtime ?? bunRuntime(),
            run: options.run ?? runCommand,
            now: options.now,
            native: options.native,
            download: options.download,
            onChange: (kind) => this.installChanged(kind),
            onSwitched: (kind) => this.installSwitched(kind),
            checkoutRevision: options.checkoutRevision,
            findProgram: options.findProgram
        });
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    /* Reads the servers of a person's own and what is installed. Call before a client can ask. */
    async load(): Promise<void> {
        await Promise.all([this.custom.load(), this.installer.load()]);
    }

    async status(projectId: string): Promise<LanguageServerStatus[]> {
        // A person looks at the servers here, which is when a checkout that changed since its build is worth knowing about.
        await this.installer.refreshCheckouts();
        await this.settlePlace(projectId);
        const project = this.projects.get(projectId) ?? null;
        const place = this.placeOf(projectId);
        // A server of a person's own runs inside too, its command looked up there (`wantedInside`).
        const own = place === null ? [] : this.custom.list().filter((server) => runsFor(server, place.folder));
        const standing =
            place === null ? { held: false, allowed: false } : project ? await this.refreshStanding(project) : await this.standingOf(place, place.folder);
        if (place !== null && place.inside !== null) {
            await this.programs.look(place);
        }
        return Promise.all([...CATALOG_KINDS, ...own.map((server) => server.id as LanguageServerId)].map((id) => this.statusOf(project, id, standing, place)));
    }

    /* Starts installing a kind, or updating it beside what it runs, and answers while it runs; the end comes as a `language.status` event. */
    async install(kind: LanguageServerKind): Promise<LanguageServerStatus> {
        const known = catalogKindOf(kind);
        void this.installer.install(known);
        return this.statusOf(null, known);
    }

    /* What a pass over the PHP server's index caches needs: where they are, what it must leave alone and the gate that keeps a start out meanwhile. */
    phpCache(): PhpCache {
        const storage = nativeStorageOf(this.installer.directoryOf('php-native'));
        const keptStubs = this.installer.keptStubsOf('php-native');
        // A closed project is gone from `projects` while its processes may still be exiting, and its caches stay in use until then.
        // A server inside keeps no cache in the storage on the machine.
        const liveFolders = (): string[] =>
            [...this.projects.values(), ...this.ending]
                .filter((project) => project.inside === null && project.servers.get('php-native')?.live)
                .map((project) => project.folder);

        return {
            storage,
            keptStubs,
            liveFolders,
            // A running server may still read the stubs of the install before the current one.
            liveStubsDirs: () => (liveFolders().length === 0 ? [] : keptStubs.map((commit) => nativeStubsOf(this.installer.directoryOf('php-native'), commit))),
            anyLive: () => liveFolders().length > 0,
            hold: (work) => this.phpGate.hold(work)
        };
    }

    /* How a shell calls the program of a kind for a file, where the programs of the project run. */
    async shellCallOf(projectId: string, kind: CatalogKind, path: string): Promise<ShellCall> {
        const place = this.placeOf(projectId);

        if (place === null || place.inside === null) {
            return { program: this.installer.launchOf(kind)?.executable ?? null, file: path, seesMachine: true };
        }

        const { files } = place;
        const isThere = await this.programs.has({ ...place, inside: place.inside }, kind);

        return {
            program: isThere ? insideProgram(kind) : null,
            // A file whose place inside cannot be told now goes by its name here, beside the reason why nothing runs.
            file: files.notReady() === null && files.shows(path) ? files.toProgram(path) : path,
            seesMachine: false,
            ...(isThere ? {} : { missing: this.missingReason(place, kind) ?? undefined })
        };
    }

    /* Goes back to the version a kind ran before, which a person asks for when an update does not work for them. */
    async rollback(kind: LanguageServerKind): Promise<LanguageServerStatus> {
        const known = catalogKindOf(kind);
        try {
            await this.installer.rollback(known);
        } catch (error) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.failed, errorText(error));
        }
        const status = await this.statusOf(null, known);
        this.sinks.emit({ event: 'language.status', payload: { projectId: null, status } });
        return status;
    }

    /* Refuses every kind: a released client can still ask, and no two kinds serve the same language. */
    async prefer(requested: LanguageServerKind): Promise<never> {
        throw new LanguageError(LANGUAGE_ERROR_CODES.invalidServer, `${catalogKindOf(requested)} has no alternative to choose it over`);
    }

    /* Ends the processes of the kind in the project and starts them again. A crashed kind leaves crashed that way only. */
    async restart(projectId: string, id: LanguageServerId): Promise<LanguageServerStatus> {
        const project = this.projects.get(projectId) ?? null;
        await project?.servers.get(id)?.restart();
        return this.statusOf(project, id);
    }

    /*
     * Lets the servers of the project's repository build code in the worktrees of agents, or keeps them
     * from it again. The servers it changes for start again, which is the press of the person who asked.
     */
    async setWorktreeBuild(projectId: string, on: boolean): Promise<LanguageServerStatus[]> {
        const place = this.placeOf(projectId);
        if (place === null) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.projectNotFound, `No project ${projectId}`);
        }
        const worktrees = await place.files.agentWorktrees(place.folder);
        if (worktrees === null) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, 'The project is not in a git repository');
        }
        await this.buildSwitches.run(worktrees.main, async () => {
            await this.worktreeBuild.set(worktrees.main, on);
            for (const project of this.projects.values()) {
                // One that cannot be read now has nothing running that builds, and takes the choice once its environment is back.
                if ((await this.worktreesOf(project).catch(() => null))?.main === worktrees.main) {
                    await this.applyBuildHold(project);
                }
            }
        });
        return this.status(projectId);
    }

    /*
     * The hold on build code changed for a project: its documents take the kinds they have now. A kind that cannot turn
     * building off stops under `project.buildHeld`, also while its first start is on its way. Any other server is judged
     * by the hold it started with, since any status read moves `project.buildHeld` as soon as the choice changed in
     * memory, and starts again when that differs.
     */
    private async applyBuildHold(project: ProjectLanguage): Promise<void> {
        await this.refreshStanding(project);
        for (const document of project.documents.values()) {
            await this.reroute(project, document);
        }
        for (const [kind, server] of [...project.servers]) {
            const build = buildCodeOf(kind);
            if (build === undefined || server.state === 'stopped') {
                continue;
            }

            // Whatever it started with: a first start still on its way has no hold yet, and stopping it ends that start too.
            if (project.buildHeld && build.off === undefined) {
                await server.stop();
                continue;
            }

            const applied = server.appliedBuildHeld;
            if (applied !== null && applied !== project.buildHeld) {
                void bestEffort('server.restart', server.restart());
            }
        }
        for (const kind of CATALOG_KINDS.filter((candidate) => buildCodeOf(candidate) !== undefined)) {
            await this.announce(project, kind);
        }
    }

    /* Tells the clients that have the project open where one of its kinds stands. */
    private async announce(project: ProjectLanguage, id: LanguageServerId): Promise<void> {
        const { projectId } = project;

        this.toHolders(projectId, { event: 'language.status', payload: { projectId, status: await this.statusOf(project, id) } });
    }

    async log(projectId: string, id: LanguageServerId): Promise<LanguageLogLine[]> {
        const server = this.projects.get(projectId)?.servers.get(id);
        return [...(isCatalogKind(id) ? this.installer.logOf(id).tail() : []), ...(server?.log.tail() ?? [])].sort((a, b) => a.at - b.at);
    }

    customList(): CustomLanguageServer[] {
        return this.custom.list();
    }

    customCheck(command: string): LanguageCustomCheckResult {
        return this.custom.check(command);
    }

    /* A person's save: it approves starting what the server names, and a document that waits for it gets it now. */
    async customSave(input: CustomLanguageServerInput): Promise<CustomLanguageServer> {
        const saved = await this.custom.save(input);
        await this.customChanged(saved.id);
        return saved;
    }

    async customSaveFor(extension: string, input: CustomLanguageServerInput): Promise<CustomLanguageServer> {
        const saved = await this.custom.saveFor(extension, input);
        await this.customChanged(saved.id);
        return saved;
    }

    /* Its servers stop also when the file did not take their removal, which then rejects. */
    async customRemoveOwned(extension: string): Promise<void> {
        let removed: readonly string[];
        let unsaved: UnsavedRemoval | null = null;

        try {
            removed = await this.custom.removeOwnedBy(extension);
        } catch (e) {
            if (!(e instanceof UnsavedRemoval)) {
                throw e;
            }

            removed = e.ids;
            unsaved = e;
        }

        for (const id of removed) {
            await this.customChanged(id);
        }

        if (unsaved !== null) {
            throw unsaved;
        }
    }

    customOwners(): string[] {
        return this.custom.owners();
    }

    async customRemove(id: string): Promise<void> {
        if (await this.custom.remove(id)) {
            await this.customChanged(id);
        }
    }

    async open(clientId: string, payload: LanguageDocumentOpenPayload): Promise<LanguageDocumentOpenResult> {
        return await this.openFor('clients', clientId, payload);
    }

    private async openFor(as: 'clients' | 'agents', holder: string, payload: LanguageDocumentOpenPayload): Promise<LanguageDocumentOpenResult> {
        const project = this.projectFor(payload.projectId);
        const absolutePath = await this.pathOf(project, payload.path);
        const storedPath = storedPathOf(project.folder, absolutePath);
        const { kinds, held } = await this.kindsFor(project, payload.languageId, storedPath);
        // A client that went or a project that ended meanwhile was already cleaned up, and would leave this document behind.
        if (this.projects.get(payload.projectId) !== project) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.projectNotFound, `No project ${payload.projectId}`);
        }
        if (as === 'clients' && !this.sinks.clientIds().includes(holder)) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, 'The client went away');
        }
        let document = project.documents.get(absolutePath);
        if (document) {
            document[as].add(holder);
            if (document.mirror.text !== payload.text) {
                // Two clients with different text take turns: whoever opens last sets what the servers see.
                const changes = [{ text: payload.text }];
                document.mirror.applyChanges(changes);
                document.version++;
                await Promise.all(this.serversOf(project, document).map((server) => server.change(document!, changes)));
            }
        } else {
            document = {
                absolutePath,
                uri: pathToFileUri(absolutePath),
                kinds,
                ...(held.length > 0 ? { buildHeld: held } : {}),
                storedPath,
                languageId: documentLanguageId(payload.languageId, storedPath),
                mirror: new TextMirror(payload.text),
                version: 1,
                clients: new Set(),
                agents: new Set()
            };
            document[as].add(holder);
            project.documents.set(absolutePath, document);
            project.watcher?.addDirectory(dirname(absolutePath));
            for (const kind of kinds) {
                this.ensureServer(project, kind).attach(document);
            }
            this.announceHeld(project, held);
        }
        return { version: document.version, servers: [...document.kinds], providers: this.providersOf(project, document) };
    }

    /* A kind kept off a file has no server to report that, so its status goes out on its own. */
    private announceHeld(project: ProjectLanguage, held: readonly LanguageServerId[]): void {
        for (const kind of held) {
            void bestEffort('tell the clients a kind is held', this.announce(project, kind));
        }
    }

    /* A save is about to write the document; the servers that asked hear it, and a failure is theirs to log. */
    async willSave(payload: LanguageWillSavePayload): Promise<void> {
        const { project, document } = this.documentOf(payload);

        await Promise.all(this.servingServers(project, document).map((server) => server.willSave(document, payload.reason)));
    }

    /*
     * A file was written. The servers hear `didSave` only when the text is the one they hold for that
     * document; any other write is not their document's, so nothing is sent.
     */
    async saved(absolutePath: string, text: string): Promise<void> {
        const path = resolve(absolutePath);

        await Promise.all(
            [...this.projects.values()].flatMap((project) => {
                const document = project.documents.get(path);

                if (document === undefined || document.mirror.text !== text) {
                    return [];
                }

                return this.serversOf(project, document).map((server) => server.saved(document));
            })
        );
    }

    async change(payload: LanguageDocumentChangePayload): Promise<{ version: number }> {
        const { project, document } = this.documentOf(payload);
        if (payload.baseVersion !== document.version) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.staleDocument, `The document is at version ${document.version}, not ${payload.baseVersion}`);
        }
        try {
            document.mirror.applyChanges(payload.changes);
        } catch (error) {
            // A change that does not fit the text means the client's text is not the daemon's.
            throw new LanguageError(LANGUAGE_ERROR_CODES.staleDocument, errorText(error));
        }
        const version = ++document.version;
        await Promise.all(this.serversOf(project, document).map((server) => server.change(document, payload.changes)));
        return { version };
    }

    async closeDocument(clientId: string, payload: LanguageDocumentTargetPayload): Promise<void> {
        const found = this.findDocument(payload);
        if (found) {
            await this.release(found.project, found.document, clientId);
        }
    }

    async request(payload: LanguageRequestPayload): Promise<LanguageRequestResult> {
        const { project, document } = this.documentOf(payload);
        if (payload.version !== undefined && payload.version !== document.version) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.staleDocument, `The document is at version ${document.version}, not ${payload.version}`);
        }
        const servers = this.servingServers(project, document);
        const params = typeof payload.params === 'object' && payload.params !== null ? payload.params : {};
        const pinned = pinnedItem(payload.method, params);
        const pinnedServer = pinned !== null && servers.some((server) => server.hasComponent(pinned.server)) ? pinned.server : undefined;
        // The data of a server that is gone means nothing to the one that answers instead.
        const routed = pinned === null ? params : pinnedServer === undefined ? withoutItemData(pinned.params) : pinned.params;
        try {
            const answer = await this.route(servers, document, payload.method, routed, payload.server ?? pinnedServer);
            return { ...answer, result: tagHierarchy(payload.method, answer.result, answer.server) };
        } catch (error) {
            throw translated(error);
        }
    }

    /*
     * A resolve or a command goes to the process that made it. A feature that adds up goes to every
     * server that offers it, and any other to the first, the one of the document's language before
     * the additions.
     */
    private async route(
        servers: readonly LanguageServer[],
        document: SharedDocument,
        method: string,
        params: object,
        hint?: string
    ): Promise<LanguageRequestResult> {
        if (hint) {
            const owner = servers.find((server) => server.hasComponent(hint));
            if (!owner) {
                throw new LspError(`No ${hint} server serves this document`, ErrorCodes.MethodNotFound);
            }
            return owner.request(document, method, params, hint);
        }
        const able = servers.filter((server) => server.canAnswer(document, method, params));
        if (MERGED_METHODS.has(method) && able.length > 1) {
            const [main, ...others] = able;
            const settled = await Promise.allSettled([
                main!.request(document, method, params),
                ...others.map((server) => this.beforeDeadline(server, method, server.request(document, method, params)))
            ]);
            const answers = settled.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
            if (answers.length === 0) {
                throw (settled[0] as PromiseRejectedResult).reason;
            }
            const merged = mergeAnswers(
                method,
                answers.map((answer) => ({ server: answer.server, result: answer.result, itemServers: answer.itemServers })),
                (id, error) => able.find((server) => server.hasComponent(id))?.log.push('host', `Completion default ignored: ${error.message}`)
            );
            return {
                result: merged.result,
                server: answers[0]!.server,
                version: answers[0]!.version,
                ...(merged.itemServers ? { itemServers: merged.itemServers } : {})
            };
        }
        // With nothing able to answer, the first server says why not: it is down, or it does not do that.
        return (able[0] ?? servers[0]!).request(document, method, params);
    }

    /*
     * A server that has not answered when the deadline passes is left out of a merged answer and its late
     * one dropped, so a slow ESLint or Tailwind never holds up the server of the language, which has no deadline.
     */
    private beforeDeadline<T>(server: LanguageServer, method: string, answer: Promise<T>): Promise<T> {
        let cancel = (): void => undefined;
        const expired = new Promise<never>((_, reject) => {
            cancel = this.clock.set(() => {
                server.log.push('host', `Left out of a ${method} answer, which it did not give within ${MERGE_DEADLINE_MS} ms`);
                reject(new LspError(`The ${server.kind} server did not answer ${method} in time`, ErrorCodes.RequestCancelled));
            }, MERGE_DEADLINE_MS);
        });
        return Promise.race([answer, expired]).finally(cancel);
    }

    /* Runs a command of a server for a client, which may be asked to make edits while it runs. */
    async command(clientId: string, payload: LanguageCommandPayload): Promise<LanguageCommandResult> {
        const { project, document } = this.documentOf(payload);
        const servers = this.servingServers(project, document);
        const server =
            (payload.server ? servers.find((candidate) => candidate.hasComponent(payload.server!)) : undefined) ??
            servers.find((candidate) => candidate.canAnswer(document, 'workspace/executeCommand')) ??
            servers[0]!;
        const line = project.commands.get(server) ?? { clientId: null, tail: Promise.resolve(), waiting: 0 };
        project.commands.set(server, line);
        line.waiting++;
        const turn = line.tail.then(async () => {
            if (!this.sinks.clientIds().includes(clientId)) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, 'The client went away');
            }
            line.clientId = clientId;
            try {
                return await server.executeCommand(document, payload.command, payload.arguments, payload.server);
            } finally {
                line.clientId = null;
            }
        });
        line.tail = turn
            .catch(() => undefined)
            .then(() => {
                line.waiting--;
                if (line.waiting === 0 && project.commands.get(server) === line) {
                    project.commands.delete(server);
                }
            });
        try {
            return await turn;
        } catch (error) {
            throw translated(error);
        }
    }

    answerEdit(clientId: string, payload: LanguageEditAnswerPayload): void {
        const pending = this.edits.get(payload.editId);
        if (pending && pending.clientId === clientId && pending.projectId === payload.projectId) {
            pending.settle({ applied: payload.applied, ...(payload.failureReason ? { failureReason: payload.failureReason } : {}) });
        }
    }

    /*
     * What the project's SQL comes down to changed: a binding, a connection or where a snapshot is. Every
     * server of the project that reads it is told at once; one that is not running takes it at its start.
     */
    async sqlChanged(projectId: string): Promise<void> {
        const project = this.projects.get(projectId);
        // One whose environment is away hears of it once that is back.
        if (!project || this.options.sqlSettings === undefined || project.files.notReady() !== null) {
            return;
        }
        const readers = [...project.servers.values()].filter((server) => server.readsSettings());
        if (readers.length === 0) {
            return;
        }
        const settings = await this.sqlSettingsOf(project);
        await Promise.all(readers.map((server) => server.reconfigure(settings)));
    }

    private async sqlSettingsOf(project: ProjectLanguage): Promise<ProjectSqlSettings | null> {
        const settings = (await this.options.sqlSettings?.(project.projectId)) ?? null;

        if (settings === null || project.inside === null) {
            return settings;
        }

        const { files } = project;

        return insideSql(settings, (path) => (files.shows(path) ? files.toProgram(path) : null));
    }

    /* Files outside the project folder that the servers of every project may watch changed, such as a schema snapshot the daemon wrote. */
    async outsideFilesChanged(changes: readonly FileChange[]): Promise<void> {
        await Promise.all(
            [...this.projects.values()]
                .filter((project) => project.inside === null)
                .flatMap((project) => [...project.servers.values()].map((server) => server.filesChanged(changes)))
        );
    }

    /*
     * One file as an agent asks about it. The daemon joins the document as a client of its own for as long
     * as `work` runs, the way a person opening the file would: a document a client holds keeps the text in
     * its editor, and one nobody holds opens with the text on disk. A server that is installed starts if it
     * has to and is waited on up to `AGENT_READY_MS`; one that is not installed stays so.
     */
    async forAgent<T>(
        projectId: string,
        request: { path: string; languageId: string; disk: string; owner: string },
        work: (document: AgentDocument) => Promise<T>
    ): Promise<T> {
        const project = this.projectFor(projectId);
        const absolutePath = await this.pathOf(project, request.path);
        const storedPath = storedPathOf(project.folder, absolutePath);
        // One agent may ask twice about a file at the same time, and the first call to end must not close it under the other.
        const call = `${request.owner}:${++this.agentCalls}`;
        let document = project.documents.get(absolutePath);
        if (document) {
            document.agents.add(call);
        } else {
            await this.openFor('agents', call, { projectId, path: storedPath, languageId: request.languageId, text: request.disk });
            document = project.documents.get(absolutePath)!;
        }
        const held = document;
        try {
            const kinds = held.kinds;
            const installed = await Promise.all(kinds.map((kind) => this.isInstalledFor(project, kind)));
            await this.waitFor(
                () =>
                    kinds.every((kind, index) => {
                        const state = project.servers.get(kind)?.state;
                        return !installed[index] || state === 'ready' || state === 'indexing' || state === 'crashed';
                    }),
                AGENT_READY_MS
            );
            const running: AgentDocument['servers'] = kinds.map((kind, index) => {
                const server = project.servers.get(kind);
                const state: LanguageServerState | 'not-installed' = installed[index] ? (server?.state ?? 'stopped') : 'not-installed';
                const buildHeld = project.buildHeld && buildCodeOf(kind) !== undefined;
                const message = server?.message ?? (buildHeld ? BUILD_HELD_MESSAGE : undefined);
                const missing = installed[index] || project.inside === null ? undefined : this.insideStatus(project, project, kind).message;

                return {
                    kind,
                    state,
                    ...(message ? { message } : {}),
                    ...(buildHeld ? { buildHeld: true as const } : {}),
                    ...(missing === undefined ? {} : { missingInside: missing })
                };
            });
            // A kind kept off the file says why, or the agent would take the silence for a server that is not there.
            const left: AgentDocument['servers'] = (held.buildHeld ?? []).map((kind) => ({
                kind,
                state: 'stopped',
                message: BUILD_HELD_MESSAGE,
                buildHeld: true
            }));
            const servers = [...running, ...left];
            return await work({
                absolutePath,
                text: held.mirror.text,
                unsaved: held.mirror.text !== request.disk,
                servers,
                request: (method, params) => this.request({ projectId, path: storedPath, method, params }),
                diagnostics: () => this.diagnosticsFor(project, held)
            });
        } finally {
            await bestEffort('release', this.release(project, held, call));
        }
    }

    /* What every running server finds in the document: asked of the ones that are asked, waited on a while for the ones that push. */
    private async diagnosticsFor(project: ProjectLanguage, document: SharedDocument): Promise<Array<{ server: string; diagnostics: Diagnostic[] }>> {
        const servers = this.serversOf(project, document).filter((server) => server.state === 'ready' || server.state === 'indexing');
        await Promise.all(servers.map((server) => server.pullNow(document)));
        const pushers = servers.flatMap((server) => server.pushers(document));
        await this.waitFor(() => pushers.every((name) => document.reported?.has(name) === true), AGENT_PUSH_MS);
        return [...(document.reported?.entries() ?? [])].map(([server, diagnostics]) => ({ server, diagnostics }));
    }

    /* Settles once `done` holds, checked again at every status and report, or once `ms` passed. */
    private waitFor(done: () => boolean, ms: number): Promise<void> {
        if (done()) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            const check = (): void => {
                if (done()) {
                    finish();
                }
            };
            const cancel = this.clock.set(() => finish(), ms);
            const finish = (): void => {
                cancel();
                this.waiters.delete(check);
                resolve();
            };
            this.waiters.add(check);
        });
    }

    private wake(): void {
        for (const waiter of [...this.waiters]) {
            waiter();
        }
    }

    /* The project closed on the machine, which is its last client going: its servers end with it. */
    async end(projectId: string): Promise<void> {
        const project = this.projects.get(projectId);
        if (!project) {
            return;
        }
        this.projects.delete(projectId);
        this.programs.forget(projectId);
        this.ending.add(project);
        project.watcher?.close();
        project.watcher = null;
        project.documents.clear();

        try {
            await Promise.all([...project.servers.values()].map((server) => server.stop()));
        } finally {
            this.ending.delete(project);
        }
    }

    /*
     * Ends every server in a folder where nothing may start on this machine anymore, since a project went into an
     * environment or that one shows another folder. A server reads its folder for as long as it runs, not only at its start.
     * One that runs inside an environment is where it belongs and goes on.
     */
    async stopRefused(): Promise<void> {
        const projects = [...this.projects.values(), ...this.ending];

        await Promise.all(projects.flatMap((project) => [...project.servers.values()].map((server) => server.stopIfRefused())));
    }

    /* The worktrees of agents in the repository of a folder. None where git may not start: no server runs there either, and says so itself. */
    private worktreesOf({ files, folder }: ProjectPlace): Promise<AgentWorktrees | null> {
        return files.agentWorktrees(folder).catch(ifInside(null));
    }

    async close(): Promise<void> {
        this.unhearPlaces();
        await Promise.all([...this.projects.keys()].map((projectId) => this.end(projectId)));
    }

    private projectFor(projectId: string): ProjectLanguage {
        const existing = this.projects.get(projectId);
        if (existing) {
            return existing;
        }
        const place = this.placeOf(projectId);
        if (place === null) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.projectNotFound, `No project ${projectId}`);
        }
        const project: ProjectLanguage = {
            ...place,
            documents: new Map(),
            servers: new Map(),
            vue: undefined,
            vueCheck: undefined,
            commands: new Map(),
            watcher: null,
            buildHeld: false,
            buildAllowed: false
        };
        this.projects.set(projectId, project);
        return project;
    }

    /*
     * The kind that serves a document. In a project that uses Vue the scripts go to the Vue kind, whose
     * one TypeScript server loads Vue's plugin, so a `.ts` file importing a `.vue` one is typed and only one
     * tsserver runs. A `.vue` file opening in a project that did not say so makes it one.
     */
    private async primaryKindFor(project: ProjectLanguage, kind: CatalogKind | null): Promise<CatalogKind | null> {
        // Vue's pair leans on a TypeScript SDK in the install on the machine, so inside its scripts stay with TypeScript.
        if (project.inside !== null) {
            return kind === 'vue' ? null : kind;
        }
        if (kind === 'vue') {
            await this.markVue(project);
            return 'vue';
        }
        return kind === 'typescript' && (await this.projectUsesVue(project)) ? 'vue' : kind;
    }

    /*
     * The kinds that serve a document: the one of its language, then the additions the project calls for.
     * `held` are the kinds that would serve it but build code, in a worktree whose build code a person has not allowed.
     */
    private async kindsFor(project: ProjectLanguage, languageId: string, storedPath: string): Promise<{ kinds: LanguageServerId[]; held: LanguageServerId[] }> {
        const { files } = project;
        const judged = await this.judgeKinds(project, languageId, storedPath);

        // Linked or unlinked meanwhile: what was judged for the place the project left says nothing about where it is now.
        return project.files === files ? judged : await this.kindsFor(project, languageId, storedPath);
    }

    private async judgeKinds(
        project: ProjectLanguage,
        languageId: string,
        storedPath: string
    ): Promise<{ kinds: LanguageServerId[]; held: LanguageServerId[] }> {
        if (!project.files.shows(resolve(project.folder, storedPath))) {
            return { kinds: [], held: [] };
        }
        const primary = await this.primaryKindFor(project, kindForLanguage(languageId, storedPath));
        const candidates = [
            ...additionKindsForLanguage(languageId).map((kind) => [kind, KIND_PROFILES[kind]] as const),
            ...alongsideKindsForPath(storedPath).filter(([kind]) => kind !== primary)
        ];
        const kinds: LanguageServerId[] = primary === null ? [] : [primary];
        const { files, folder } = project;
        const untrusted = (await files.untrusted(folder)) || (await files.untrusted(resolve(folder, storedPath)));
        if (untrusted) {
            // A server of a person's own may run anything of the folder too, so it stays off there with the catalog's that do.
            return { kinds: primary === null || KIND_PROFILES[primary].runsProjectCode === true ? [] : [primary], held: [] };
        }
        if (candidates.length > 0) {
            const facts: ProjectFacts = {
                folder,
                packageJson: await packageJsonOf(project),
                exists: (path) => files.exists(path),
                find: (file, depth) => findManifests(folder, file, depth)
            };
            const active = await Promise.all(candidates.map(([, needs]) => activates(needs, facts)));
            kinds.push(...candidates.filter((_, index) => active[index]).map(([kind]) => kind));
        }
        // Inside, a kind runs only as the environment has it, one process each.
        const runnable = project.inside === null ? kinds : kinds.filter((kind) => isCatalogKind(kind) && insideProfile(kind) !== null);
        const { kept, held } = await this.withoutBuildCode(project, storedPath, runnable);

        return { kinds: [...kept, ...this.customKindsFor(project, languageId, storedPath)], held };
    }

    /*
     * Leaves a kind that builds code off a document in the worktree of an agent. When the project itself
     * lies there, a kind that can work without building stays and starts with that off (`ensureServer`),
     * and one that cannot stays away, since loading its project already runs it.
     */
    private async withoutBuildCode(
        project: ProjectLanguage,
        storedPath: string,
        kinds: readonly LanguageServerId[]
    ): Promise<{ kept: LanguageServerId[]; held: LanguageServerId[] }> {
        if (!kinds.some((kind) => buildCodeOf(kind) !== undefined)) {
            return { kept: [...kinds], held: [] };
        }

        await this.refreshStanding(project);
        const documentHeld = !project.buildHeld && (await this.standingOf(project, resolve(project.folder, storedPath))).held;
        const held = kinds.filter((kind) => {
            const build = buildCodeOf(kind);

            return build !== undefined && (documentHeld || (project.buildHeld && build.off === undefined));
        });

        return { kept: kinds.filter((kind) => !held.includes(kind)), held };
    }

    /*
     * Where a path stands against the build rule: `held` when it lies in a worktree made for an agent's node
     * and the repository is not allowed to build there, `allowed` when the repository has such worktrees and
     * a person turned building on for it, which is what lets them turn it off again. While the worktrees cannot be read,
     * which is how an environment that is not ready answers, nothing says that building is allowed, so it is held.
     */
    private async standingOf(place: ProjectPlace, path: string): Promise<{ held: boolean; allowed: boolean }> {
        const { files } = place;
        let worktrees: AgentWorktrees | null;

        try {
            worktrees = await this.worktreesOf(place);
        } catch {
            return { held: true, allowed: false };
        }

        if (worktrees === null || worktrees.paths.length === 0) {
            return { held: false, allowed: false };
        }

        if (this.worktreeBuild.isOn(worktrees.main)) {
            return { held: false, allowed: true };
        }

        try {
            const real = await files.real(path);
            const roots = await Promise.all(worktrees.paths.map((root) => files.real(root)));

            return { held: roots.some((root) => isWithin(root, real)), allowed: false };
        } catch {
            return { held: true, allowed: false };
        }
    }

    private async refreshStanding(project: ProjectLanguage): Promise<{ held: boolean; allowed: boolean }> {
        const standing = await this.standingOf(project, project.folder);

        project.buildHeld = standing.held;
        project.buildAllowed = standing.allowed;

        return standing;
    }

    /* The servers of a person's own that run for the project and serve the document; one that is held never does. */
    private customKindsFor(project: ProjectLanguage, languageId: string, storedPath: string): LanguageServerId[] {
        return this.custom
            .list()
            .filter((server) => server.held !== true && runsFor(server, project.folder))
            .filter((server) => customProfile(server).components.some((component) => componentServes(component, languageId, storedPath)))
            .map((server) => server.id as LanguageServerId);
    }

    private projectUsesVue(project: ProjectLanguage): Promise<boolean> {
        if (project.vue !== undefined) {
            return Promise.resolve(project.vue);
        }
        project.vueCheck ??= packageJsonOf(project).then((text) => {
            project.vue ??= usesVue(text);
            return project.vue;
        });
        return project.vueCheck;
    }

    /* The scripts already open go to the Vue server, and the TypeScript one ends with its last document. */
    private async markVue(project: ProjectLanguage): Promise<void> {
        if (project.vue === true) {
            return;
        }
        project.vue = true;
        const typescript = project.servers.get('typescript');
        const moved = [...project.documents.values()].filter((document) => document.kinds.includes('typescript'));
        for (const document of moved) {
            await typescript?.detach(document);
            // Closed meanwhile, and a server started for it now would have nobody to stop it.
            if (!isOpenIn(project, document)) {
                continue;
            }
            document.kinds = document.kinds.map((kind) => (kind === 'typescript' ? 'vue' : kind));
            this.ensureServer(project, 'vue').attach(document);
        }
        if (typescript && moved.length > 0 && typescript.documentCount === 0 && typescript.state !== 'crashed') {
            await typescript.stop();
        }
    }

    /* Where a stored path leads, after the same line a file read stops at. */
    private async pathOf(project: ProjectLanguage, storedPath: string): Promise<string> {
        const resolved = resolveStoredPath(project.folder, storedPath);
        if (resolved === null) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.badPath, `${storedPath} cannot be resolved`);
        }
        const absolutePath = project.files.named(resolve(resolved));
        // Its text comes from the editor and no server runs now, so a file inside waits for the environment instead of being refused.
        if (readInsideOnly(absolutePath) !== null && project.files.notReady() !== null) {
            return absolutePath;
        }
        try {
            await this.options.machineHome.refuse(absolutePath);
        } catch (error) {
            if (isUnanswered(error)) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
            }
            if (error instanceof CodedError) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.badPath, error.message);
            }
            throw error;
        }
        return absolutePath;
    }

    private findDocument(target: LanguageDocumentTargetPayload): { project: ProjectLanguage; document: SharedDocument } | null {
        const project = this.projects.get(target.projectId);
        const resolved = project ? resolveStoredPath(project.folder, target.path) : null;
        const path = resolved === null ? null : resolve(resolved);
        // One opened while its environment was not ready is kept under the path it was named by.
        const document = project && path !== null ? (project.documents.get(project.files.named(path)) ?? project.documents.get(path)) : undefined;
        return project && document ? { project, document } : null;
    }

    private documentOf(target: LanguageDocumentTargetPayload): { project: ProjectLanguage; document: SharedDocument } {
        const found = this.findDocument(target);
        if (!found) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.documentNotOpen, `${target.path} is not open`);
        }
        return found;
    }

    /* The servers of the document that exist in the project, the one of its language first. */
    private serversOf(project: ProjectLanguage, document: SharedDocument): LanguageServer[] {
        return document.kinds.flatMap((kind) => project.servers.get(kind) ?? []);
    }

    /* The same, refused when there are none. */
    private servingServers(project: ProjectLanguage, document: SharedDocument): LanguageServer[] {
        const servers = this.serversOf(project, document);
        if (servers.length === 0) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, `No language server serves ${document.languageId}`);
        }
        return servers;
    }

    private providersOf(project: ProjectLanguage, document: SharedDocument): Record<string, unknown> {
        return mergeProviders(this.serversOf(project, document).map((server) => server.providers(document, LANGUAGE_METHODS)));
    }

    private ensureServer(project: ProjectLanguage, kind: LanguageServerId): LanguageServer {
        let server = project.servers.get(kind);
        if (!server && project.inside !== null) {
            server = this.insideServer(project, kind);
            project.servers.set(kind, server);
        }
        if (!server) {
            const catalog = isCatalogKind(kind) ? kind : null;
            const profile = this.profileOf(kind);
            if (profile === null) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.invalidServer, `No language server ${kind}`);
            }
            server = new LanguageServer({
                kind,
                profile,
                projectId: project.projectId,
                folder: project.folder,
                installDirectory: () => (catalog === null ? '' : this.installer.installDirectoryOf(catalog)),
                native: () => (catalog === null ? null : this.installer.launchOf(catalog)),
                isInstalled: () => (catalog === null ? Promise.resolve(true) : this.installer.isInstalled(catalog)),
                ...(kind === 'php-native' ? { beforeSpawn: () => this.phpGate.wait() } : {}),
                runtime: this.options.runtime ?? bunRuntime(),
                spawn: this.options.spawn ?? spawnLanguageProcess,
                clock: this.clock,
                now: this.options.now,
                files: project.files,
                ownTypescript: this.options.untrusted?.(project.folder) !== true,
                buildHeld: () => project.buildHeld,
                sqlSettings: () => this.sqlSettingsOf(project),
                hooks: this.hooks
            });
            project.servers.set(kind, server);
        }
        return server;
    }

    /*
     * A server of a project inside: the kind's one process run there by its name, found on the login PATH inside, its
     * files read through the project's file system. Nothing of the install on the machine goes in.
     */
    private insideServer(project: ProjectLanguage & InsidePlace, kind: LanguageServerId): LanguageServer {
        const { projectId, folder, inside: home, files } = project;
        // How a program runs there, as the last start found it.
        let exec: InsideExec | null = null;
        // PHP reads the machine's stubs as copied inside, as of the last start; the reason when they could not be.
        let php: InsidePhpPaths | Error | null = null;
        const inside = isCatalogKind(kind) ? insideProfile(kind, () => (php instanceof Error ? null : php)) : this.ownProfileInside(kind);
        // A kind with nothing to run inside (Vue, a held server of a person's own) is refused nowhere: it stays not there, its status says why.
        const profile = inside ?? this.profileOf(kind);
        if (profile === null) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.invalidServer, `No language server ${kind}`);
        }
        return new LanguageServer({
            kind,
            profile,
            projectId,
            folder,
            installDirectory: () => '',
            native: () => null,
            isInstalled: () => this.isInstalledFor(project, kind),
            // A start finds the environment as it is now, which a restart of it may have changed.
            beforeSpawn: async () => {
                exec = await this.inside.exec(projectId, folder);
                if (kind === 'php-native') {
                    php = await this.phpInside({ projectId, folder, inside: home, files }).catch((error: unknown) => new Error(errorText(error)));
                }
            },
            spawn: (spec) => {
                if (php instanceof Error) {
                    throw php;
                }
                if (exec === null) {
                    throw new Error(`${home.title} is not ready`);
                }
                return exec.spawn(spec);
            },
            runtime: this.options.runtime ?? bunRuntime(),
            clock: this.clock,
            now: this.options.now,
            files,
            reportsExits: false,
            // The TypeScript of the install is on the machine; inside, the server brings its own.
            ownTypescript: false,
            buildHeld: () => project.buildHeld,
            sqlSettings: () => this.sqlSettingsOf(project),
            hooks: this.hooks
        });
    }

    /* The PHP server's paths inside, the stubs of the install on the machine copied there, since a native server never fetches anything. */
    private phpInside(project: InsidePlace): Promise<InsidePhpPaths> {
        const commit = this.installer.launchOf('php-native')?.stubsCommit;
        const stubs = commit === undefined ? null : nativeStubsOf(this.installer.installDirectoryOf('php-native'), commit);

        return this.insideStubs.phpPaths(project.files.fs(), project.folder, stubs);
    }

    /*
     * A server of a person's own inside: the same command, arguments, variables and initialization options the save
     * approved, run as it was saved (an absolute path there, or a name on the login PATH inside), never a held one.
     */
    private ownProfileInside(id: LanguageServerId): KindProfile | null {
        const own = this.custom.get(id);
        return own === undefined || own.held === true ? null : customProfile(own);
    }

    /* Every server that could run inside for a project with this folder: the catalog's, and those of a person's own that are not held. */
    private wantedInside(folder: string): WantedProgram[] {
        const own = this.custom.list().filter((server) => server.held !== true && runsFor(server, folder));

        return [...catalogPrograms(), ...own.map((server) => ({ server: server.id as LanguageServerId, program: server.command }))];
    }

    /* Whether a kind has its server: installed on the machine, or for a project inside, on the PATH there now. */
    private async isInstalledFor(project: ProjectLanguage, kind: LanguageServerId): Promise<boolean> {
        if (project.inside !== null) {
            return this.programs.has(project, kind);
        }
        return isCatalogKind(kind) ? this.installer.isInstalled(kind) : true;
    }

    /* A server that is there now starts for the documents that wait for it; any other tells the clients where it stands. */
    private insideProgramsChanged(projectId: string, servers: readonly LanguageServerId[]): void {
        const project = this.projects.get(projectId);

        for (const id of servers) {
            const server = project?.servers.get(id);

            if (project === undefined || server === undefined || server.documentCount === 0) {
                continue;
            }
            if (server.state === 'stopped' && this.programs.standing(projectId, id).kind === 'there') {
                void bestEffort('start a server its environment has now', server.ensureStarted());
            } else {
                void bestEffort('tell the clients where a server inside stands', this.announce(project, id));
            }
        }
    }

    /* An environment became ready or stopped being so, or a project was linked or unlinked, which every open project it is about follows. */
    private placeChanged(key: PlaceKey): void {
        for (const project of this.projects.values()) {
            if (project.inside?.key === key || this.inside.homeOf(project.projectId)?.key === key) {
                void bestEffort(
                    'follow an environment that came or went',
                    this.insideTurns.run(project.projectId, () => this.followPlace(project))
                );
            }
        }
    }

    /* Waits until an open project that was just linked or unlinked has its servers where it runs now, so no answer is about the place it left. */
    private async settlePlace(projectId: string): Promise<void> {
        const project = this.projects.get(projectId);

        if (project !== undefined && !sameHome(project.inside, this.inside.homeOf(projectId))) {
            await this.insideTurns.run(projectId, () => this.followPlace(project));
        }
    }

    private async followPlace(project: ProjectLanguage): Promise<void> {
        const home = this.inside.homeOf(project.projectId);

        if (this.projects.get(project.projectId) !== project) {
            return;
        }
        if (!sameHome(project.inside, home)) {
            await this.moveServers(project);
        } else if (project.inside !== null) {
            await this.followInside(project);
        }
    }

    /*
     * The folder of an open project was linked to an environment, to another one, or unlinked. No server goes on where the
     * project no longer runs: each ends there, and only then does every open document, whose path and text stay as they are,
     * get the servers of the place it runs in now.
     */
    private async moveServers(project: ProjectLanguage): Promise<void> {
        const left: ProjectLanguage = { ...project, servers: new Map(project.servers) };
        const served = new Map([...project.documents.values()].map((document) => [document, document.kinds]));
        const { inside, files } = this.placeAt(project.projectId, project.folder);

        project.watcher?.close();
        project.servers.clear();
        Object.assign(project, { inside, files, watcher: null });
        this.programs.forget(project.projectId);
        for (const document of served.keys()) {
            document.kinds = [];
        }
        this.ending.add(left);
        await Promise.all([...left.servers.values()].map((server) => bestEffort('stop a server where its project no longer runs', server.stop())));
        this.ending.delete(left);
        for (const [document, kinds] of served) {
            document.reported = undefined;
            for (const kind of isOpenIn(project, document) ? kinds : []) {
                this.clearDiagnostics(project, document, kind);
            }
        }
        if (this.projects.get(project.projectId) !== project) {
            return;
        }
        await this.applyBuildHold(project);
        for (const kind of left.servers.keys()) {
            await this.announce(project, kind);
        }
    }

    /*
     * The servers of a project after its environment came or went. Gone, they say so and nothing starts, since asking the
     * environment could make it ready again. Back, everything read of it is read anew: which servers it has, what each
     * document needs, the hold on build code and the watch, which went with it. A server that went down with the
     * environment starts again however short it had run, which is no loop of its own making.
     */
    private async followInside(project: ProjectLanguage & InsidePlace): Promise<void> {
        const current = (): boolean => this.projects.get(project.projectId) === project;
        const reason = project.files.notReady();

        if (!current()) {
            return;
        }
        project.watcher?.close();
        project.watcher = null;
        if (reason !== null) {
            this.programs.lost(project, reason);
            return;
        }
        this.syncWatcher(project.projectId);
        // Before the look starts what is down: a file the environment turns out not to show has no server to wait for.
        await this.applyBuildHold(project);
        if (current()) {
            await this.programs.look(project);
        }
        if (!current()) {
            return;
        }
        await bestEffort('tell the servers of an environment that is back what the SQL is read against', this.sqlChanged(project.projectId));
        for (const server of project.servers.values()) {
            if (server.documentCount > 0) {
                void bestEffort('start a server of an environment that is back', server.state === 'crashed' ? server.restart() : server.ensureStarted());
            }
        }
    }

    /* The project as far as its place goes, open or not; null for a project this machine does not know. */
    private placeOf(projectId: string): ProjectPlace | null {
        const open = this.projects.get(projectId);
        if (open) {
            return open;
        }
        const folder = this.options.folderOf(projectId);
        if (folder === null) {
            return null;
        }
        return this.placeAt(projectId, folder);
    }

    private placeAt(projectId: string, folder: string): ProjectPlace {
        const inside = this.inside.homeOf(projectId);
        if (inside === null) {
            return { projectId, folder, inside, files: this.machine };
        }
        return { projectId, folder, inside, files: new LinkedFiles(this.inside, projectId, inside, this.options) };
    }

    /*
     * A text file of a project as an agent's call reads it, where the project lives; null for a project this machine does not
     * know. The path may come from a server, and one inside can name anything, also through a link it made in a folder of this
     * machine. So of a project that runs there only a file its environment shows is read, and none of the machine's own state.
     */
    async readProjectText(projectId: string, path: string): Promise<string | null> {
        const place = this.placeOf(projectId);

        return place === null ? null : await this.readIn(place, path);
    }

    private async readIn(place: ProjectPlace, path: string): Promise<string | null> {
        if (place.inside === null) {
            return await place.files.read(path);
        }

        const { files } = place;

        try {
            await this.options.machineHome.refuse(path);
            const real = await files.fs().realpath(path);

            await this.options.machineHome.refuse(real);

            // Read inside as well, where a link that leads elsewhere by now still opens nothing its maker could not.
            return await files.read(real);
        } catch (error) {
            // Not being able to ask is no answer about the file.
            if (isUnavailable(error)) {
                throw error;
            }
            if (isUnanswered(error)) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
            }

            return null;
        }
    }

    /* A client or an agent's call lets go of a document and the last one closes it. The server stays, so switching between files never starts it again. */
    private async release(project: ProjectLanguage, document: SharedDocument, holder: string): Promise<void> {
        document.clients.delete(holder);
        document.agents.delete(holder);
        if (document.clients.size > 0 || document.agents.size > 0) {
            return;
        }
        project.documents.delete(document.absolutePath);
        // A server clears what it reported for a file it was told closed, but no report of it reaches the clients once the file is out of the project's documents.
        for (const kind of document.kinds) {
            this.clearDiagnostics(project, document, kind);
        }
        await Promise.all(this.serversOf(project, document).map((server) => server.detach(document)));
    }

    /* The server of a kind is gone from the document, so what it reported is too. */
    private clearDiagnostics(project: ProjectLanguage, document: SharedDocument, kind: LanguageServerId): void {
        const names = isCatalogKind(kind)
            ? KIND_PROFILES[kind].components.filter((component) => component.sidecar !== true).map((component) => component.name)
            : [kind];
        for (const name of names) {
            this.toHolders(project.projectId, {
                event: 'language.diagnostics',
                payload: { projectId: project.projectId, path: document.storedPath, server: name, diagnostics: [] }
            });
        }
    }

    private profileOf(id: LanguageServerId): KindProfile | null {
        if (isCatalogKind(id)) {
            return KIND_PROFILES[id];
        }
        const server = this.custom.get(id);
        return server === undefined ? null : customProfile(server);
    }

    private dropClient(clientId: string): void {
        for (const pending of this.edits.values()) {
            if (pending.clientId === clientId) {
                pending.settle({ applied: false, failureReason: 'The client went away' });
            }
        }

        // With the last holder gone nobody is left to answer a prompt.
        this.settleMessages((pending) => this.options.holders(pending.projectId).every((holder) => holder === clientId));

        for (const project of this.projects.values()) {
            for (const document of [...project.documents.values()]) {
                if (document.clients.has(clientId)) {
                    void bestEffort('release', this.release(project, document, clientId));
                }
            }
        }
    }

    /* The project's files are watched exactly while some server of it registered to hear about them. */
    private syncWatcher(projectId: string): void {
        const project = this.projects.get(projectId);
        if (!project) {
            return;
        }
        const wanted = [...project.servers.values()].some((server) => server.watchedFiles().length > 0);
        if (!wanted) {
            project.watcher?.close();
            project.watcher = null;
            return;
        }
        if (project.watcher !== null) {
            return;
        }
        const watcher = new ProjectFileWatcher({
            folder: project.folder,
            ...project.files.watching(),
            wants: (path) =>
                [...project.servers.values()].some((server) =>
                    ([1, 2, 3] as const).some((type) => watchesFile(server.watchedFiles(), project.folder, path, type))
                ),
            onChanges: (changes) => {
                for (const server of project.servers.values()) {
                    void server.filesChanged(changes);
                }
            }
        });
        for (const document of project.documents.values()) {
            watcher.addDirectory(dirname(document.absolutePath));
        }
        project.watcher = watcher;
    }

    /* The edit goes to the client whose command this server runs, which makes it or says why not; a request with no command to answer for is refused. */
    private askForEdit(server: LanguageServer, params: ApplyWorkspaceEditParams): Promise<ApplyWorkspaceEditResult> {
        const clientId = this.projects.get(server.projectId)?.commands.get(server)?.clientId ?? null;
        if (clientId === null) {
            return Promise.resolve({ applied: false, failureReason: 'No command of a client is running' });
        }
        return this.sendEdit(server.projectId, clientId, params.edit, params.label);
    }

    /*
     * A message of a server is always a log line. Only an error or a warning reaches a person, as an
     * event to every client that holds the project; a request also waits for the action they pick.
     * No timer runs on it: the server waits like any client's would.
     */
    private receiveMessage(
        server: LanguageServer,
        profile: ComponentProfile,
        params: ShowMessageRequestParams,
        request: boolean
    ): Promise<MessageActionItem | null> {
        server.log.push('server', params.message, { source: 'message', level: levelOf(params.type) });

        const holders = this.options.holders(server.projectId);

        if (holders.length === 0 || (!request && params.type > 2)) {
            return Promise.resolve(null);
        }

        const messageId = `message-${++this.messageCounter}`;
        const payload: LanguageMessageEvent = {
            projectId: server.projectId,
            messageId,
            server: profile.name,
            title: titleOf(profile),
            type: params.type,
            message: params.message,
            ...(request ? { actions: params.actions?.map((action) => action.title) ?? [] } : {})
        };

        this.toHolders(server.projectId, { event: 'language.message', payload });

        if (!request) {
            return Promise.resolve(null);
        }

        return new Promise<MessageActionItem | null>((resolve) => {
            this.messages.set(messageId, {
                projectId: server.projectId,
                server,
                items: params.actions ?? [],
                settle: (item) => {
                    this.messages.delete(messageId);
                    this.toHolders(server.projectId, { event: 'language.messageClosed', payload: { projectId: server.projectId, messageId } });
                    resolve(item);
                }
            });
        });
    }

    /* A client picked an action of a message request, or dismissed it. The first answer wins; later ones and unknown ids do nothing. */
    answerMessage(payload: LanguageMessageAnswerPayload): void {
        const pending = this.messages.get(payload.messageId);

        if (pending === undefined || pending.projectId !== payload.projectId) {
            return;
        }

        pending.settle(pending.items.find((item) => item.title === payload.action) ?? null);
    }

    private settleMessages(matches: (pending: PendingMessage) => boolean): void {
        for (const pending of [...this.messages.values()]) {
            if (matches(pending)) {
                pending.settle(null);
            }
        }
    }

    /*
     * A server is shown something only while a command of a client runs on it, and only to that client.
     * A file inside the project opens there; an address is offered and never opened, so the answer is no.
     */
    private async showDocumentOf(server: LanguageServer, profile: ComponentProfile, params: ShowDocumentParams): Promise<ShowDocumentResult> {
        const refuse = (reason: string): ShowDocumentResult => {
            server.log.push('host', `${titleOf(profile)} asked to show ${params.uri}, which Ruimte does not open: ${reason}`);

            return { success: false };
        };
        const project = this.projects.get(server.projectId);
        const clientId = project?.commands.get(server)?.clientId ?? null;

        if (project === undefined || clientId === null) {
            return refuse('no command of a client is running');
        }

        let url: URL;

        try {
            url = new URL(params.uri);
        } catch {
            return refuse('it is not an address');
        }

        const base = { projectId: server.projectId, server: profile.name, title: titleOf(profile) };

        if (url.protocol === 'http:' || url.protocol === 'https:') {
            const payload: LanguageShowEvent = { ...base, url: params.uri };

            this.sinks.to(clientId, { event: 'language.show', payload });

            // Nothing was shown yet; a person decides.
            return { success: false };
        }

        if (url.protocol !== 'file:' || params.external === true) {
            return refuse(url.protocol === 'file:' ? 'it asks for an application outside Ruimte' : `${url.protocol} is not opened`);
        }

        const path = fileUriToPath(params.uri);

        if (path === null) {
            return refuse('it is not a file of this machine');
        }

        let stored: string;

        try {
            stored = storedPathOf(project.folder, await this.pathOf(project, path));
        } catch {
            return refuse('the file is not one a client may open');
        }

        if (isAbsolute(stored)) {
            return refuse('the file is outside the project');
        }

        const payload: LanguageShowEvent = { ...base, path: stored, ...(params.selection === undefined ? {} : { selection: params.selection }) };

        this.sinks.to(clientId, { event: 'language.show', payload });

        return { success: true };
    }

    /*
     * Pulls the problems of every file of the project from the servers that offer them. New reports go to
     * every holder as `language.diagnostics`; files a server found unchanged are sent again only to the
     * asking client, which may not have heard them.
     */
    async workspaceProblems(clientId: string, projectId: string): Promise<{ servers: string[]; files: number }> {
        const project = this.projects.get(projectId);
        const servers: string[] = [];
        let files = 0;

        if (project === undefined) {
            return { servers, files };
        }

        const answers = await Promise.all([...project.servers.values()].map((server) => server.workspaceProblems()));

        for (const answer of answers) {
            servers.push(...answer.servers);
            files += answer.files;

            for (const report of answer.reports) {
                const path = fileUriToPath(report.uri);

                if (path === null || report.fresh || report.diagnostics.length === 0) {
                    continue;
                }

                const payload: LanguageDiagnosticsEvent = {
                    projectId,
                    path: storedPathOf(project.folder, path),
                    server: report.server,
                    diagnostics: report.diagnostics
                };

                this.sinks.to(clientId, { event: 'language.diagnostics', payload });
            }
        }

        return { servers, files };
    }

    /* What the last whole-project pull left, for a caller that may not start one. `pulled` is false while a server that offers it never had a pull. */
    cachedWorkspaceProblems(projectId: string): { servers: string[]; pulled: boolean; files: number; reports: WorkspaceProblems[] } {
        const project = this.projects.get(projectId);
        const servers: string[] = [];
        const reports: WorkspaceProblems[] = [];
        let pulled = true;

        if (project === undefined) {
            return { servers, pulled, files: 0, reports };
        }

        for (const server of project.servers.values()) {
            const answer = server.cachedWorkspaceProblems();

            servers.push(...answer.servers);
            pulled &&= answer.pulled;

            for (const report of answer.reports) {
                const path = fileUriToPath(report.uri);

                if (path !== null && report.diagnostics.length > 0) {
                    reports.push({ server: report.server, path: storedPathOf(project.folder, path), absolutePath: path, diagnostics: report.diagnostics });
                }
            }
        }

        return { servers, pulled, files: new Set(reports.map((report) => report.absolutePath)).size, reports };
    }

    /* Switches the trace of a server of the project; any client may, since it only costs log lines. */
    async trace(projectId: string, id: LanguageServerId, value: LanguageTraceValue): Promise<LanguageServerStatus> {
        const project = this.projects.get(projectId) ?? null;
        const server = project?.servers.get(id);

        if (server === undefined) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, 'The server is not running in this project');
        }

        await server.setTrace(value);

        return this.statusOf(project, id);
    }

    /* Hands an edit to one client, which makes it in its editors and answers with `language.edit.answer`. */
    private sendEdit(projectId: string, clientId: string, edit: WorkspaceEdit, label?: string): Promise<ApplyWorkspaceEditResult> {
        // A client that left before the server asked would never answer; `dropClient` only settles edits already sent.
        if (!this.sinks.clientIds().includes(clientId)) {
            return Promise.resolve({ applied: false, failureReason: 'The client went away' });
        }

        const editId = `edit-${++this.editCounter}`;
        return new Promise<ApplyWorkspaceEditResult>((resolve) => {
            const cancel = this.clock.set(() => pending.settle({ applied: false, failureReason: 'The client did not answer' }), EDIT_ANSWER_MS);
            const pending: PendingEdit = {
                projectId,
                clientId,
                settle: (result) => {
                    cancel();
                    this.edits.delete(editId);
                    resolve(result);
                }
            };
            this.edits.set(editId, pending);
            this.sinks.to(clientId, { event: 'language.edit', payload: { projectId, editId, ...(label ? { label } : {}), edit } });
        });
    }

    /*
     * Each server of the project says what a move would change (imports, a namespace), which is made before
     * the move, and is told afterwards that the files moved. A slow or failing server is left out and the
     * move still happens; an edit the editor refuses ends it before a file moved. `edits: false` skips the
     * first half, for a caller that moves files as part of an edit it made itself.
     */
    async renameFiles(clientId: string, projectId: string, from: string, to: string, edits: boolean, file: FileMove): Promise<string[]> {
        const project = this.projects.get(projectId);
        if (project === undefined) {
            await file.move();
            return [];
        }
        const moved: RenamedFile = {
            oldUri: pathToFileUri(resolve(from)),
            newUri: pathToFileUri(resolve(to)),
            directory: await project.files.isFolder(from)
        };
        return this.passFilesBy(
            clientId,
            project,
            'rename',
            edits,
            file,
            (server, apply) => server.willRenameFiles([moved], apply),
            (server) => server.didRenameFiles([moved])
        );
    }

    /* A file or folder that is made goes past the servers the same way a move does; `file.move` makes it. */
    async createFiles(clientId: string, projectId: string, path: string, directory: boolean, edits: boolean, file: FileMove): Promise<string[]> {
        const project = this.projects.get(projectId);
        if (project === undefined) {
            await file.move();
            return [];
        }
        const made: CreatedFile = { uri: pathToFileUri(resolve(path)), directory };
        return this.passFilesBy(
            clientId,
            project,
            'new file',
            edits,
            file,
            (server, apply) => server.willCreateFiles([made], apply),
            (server) => server.didCreateFiles([made])
        );
    }

    /* A file or folder that is deleted goes past the servers the same way a move does; `file.move` deletes it. */
    async deleteFiles(clientId: string, projectId: string, path: string, edits: boolean, file: FileMove): Promise<string[]> {
        const project = this.projects.get(projectId);
        if (project === undefined) {
            await file.move();
            return [];
        }
        const gone: DeletedFile = { uri: pathToFileUri(resolve(path)), directory: await project.files.isFolder(path) };
        return this.passFilesBy(
            clientId,
            project,
            'delete',
            edits,
            file,
            (server, apply) => server.willDeleteFiles([gone], apply),
            (server) => server.didDeleteFiles([gone])
        );
    }

    private async passFilesBy(
        clientId: string,
        project: ProjectLanguage,
        what: string,
        edits: boolean,
        file: FileMove,
        before: (server: LanguageServer, apply: (edit: WorkspaceEdit) => Promise<void>) => Promise<void>,
        after: (server: LanguageServer) => Promise<void>
    ): Promise<string[]> {
        const edited: string[] = [];
        if (edits) {
            for (const server of project.servers.values()) {
                await before(server, async (edit) => {
                    edited.push(...(await this.applyFileEdit(project, clientId, edit, file, server, what)));
                });
            }
        }
        await file.move();
        await Promise.all([...project.servers.values()].map(after));
        return edited;
    }

    /*
     * Makes what a server answered to a file operation. The whole edit is planned against the files and checked first: one
     * that does not fit or reaches where it may not is left out whole and logged, and one that would move, replace or delete a
     * document a client holds open is refused. Then the editors take their edits, as one undo step, and only when all accept do the files change on
     * disk, in the planner's order, so a refusal leaves the disk as it was.
     */
    private async applyFileEdit(
        project: ProjectLanguage,
        clientId: string,
        edit: WorkspaceEdit,
        file: FileMove,
        server: LanguageServer,
        what: string
    ): Promise<string[]> {
        let plan: WorkspaceEditPlan;
        try {
            plan = await planWorkspaceOperations(edit, this.editSource(project));
        } catch (error) {
            // Files nobody could ask about say nothing of whether the edit fits them.
            if (isUnavailable(error)) {
                throw error;
            }
            server.log.push('host', `${server.kind} left out the edit of a ${what}: ${errorText(error)}`);
            return [];
        }
        const touched: string[] = [];
        const held = new Map<string, WorkspaceEdit>();
        const edited: string[] = [];
        const onDisk: Array<() => Promise<void>> = [];
        for (const step of plan.steps) {
            if (step.kind === 'edits') {
                if (step.after === step.before) {
                    continue;
                }
                const path = fileUriToPath(step.uri) ?? '';
                edited.push(path);
                const open = this.heldDocument(project, step.uri);
                if (open === undefined) {
                    await this.options.machineHome.refuse(path);
                    touched.push(path);
                    onDisk.push(() => file.write(path, step.after));
                    continue;
                }
                const target = open.clients.has(clientId) ? clientId : [...open.clients][0]!;
                const own = held.get(target) ?? { documentChanges: [] };
                own.documentChanges = [...(own.documentChanges ?? []), { textDocument: { uri: open.uri, version: open.version }, edits: [...step.edits] }];
                held.set(target, own);
                continue;
            }
            const paths = step.kind === 'rename' ? [fileUriToPath(step.oldUri) ?? '', fileUriToPath(step.newUri) ?? ''] : [fileUriToPath(step.uri) ?? ''];
            for (const path of paths) {
                if (this.holdsUnder(project, path)) {
                    throw new LanguageError(
                        LANGUAGE_ERROR_CODES.failed,
                        `The edit of a ${what} would move, replace or delete ${path}, which an editor holds open`
                    );
                }
                await this.options.machineHome.refuse(path);
                touched.push(path);
            }
            if (step.kind === 'create') {
                edited.push(paths[0]!);
                onDisk.push(() => (step.overwrite ? file.write(paths[0]!, step.text) : file.create(paths[0]!, step.text)));
            } else if (step.kind === 'rename') {
                onDisk.push(() => file.rename(paths[0]!, paths[1]!, step.overwrite));
            } else {
                onDisk.push(() => file.delete(paths[0]!));
            }
        }
        const refusal = touched.length === 0 ? null : await file.refusal(touched);
        if (refusal !== null) {
            server.log.push('host', `${server.kind} left out the edit of a ${what}: ${refusal}`);
            return [];
        }
        for (const [target, own] of held) {
            const result = await this.sendEdit(project.projectId, target, own);
            if (!result.applied) {
                throw new LanguageError(LANGUAGE_ERROR_CODES.failed, result.failureReason ?? `The editor did not make the edit of a ${what}`);
            }
        }
        for (const run of onDisk) {
            await run();
        }
        return edited;
    }

    /* The document an editor holds open; one only an agent reads is edited on disk like a closed file. */
    private heldDocument(project: ProjectLanguage, uri: string): SharedDocument | undefined {
        const path = fileUriToPath(uri);
        const document = path === null ? undefined : project.documents.get(path);
        return document !== undefined && document.clients.size > 0 ? document : undefined;
    }

    /* Whether an editor holds the path or a file below it open. */
    private holdsUnder(project: ProjectLanguage, path: string): boolean {
        return [...project.documents.values()].some(
            (document) => document.clients.size > 0 && (document.absolutePath === path || isPathBelow(path, document.absolutePath))
        );
    }

    /* The files an edit is planned against: the editor's text for a document a client holds open, else the disk's. */
    private editSource(project: ProjectLanguage): WorkspaceEditSource {
        return {
            operations: ['create', 'rename', 'delete'],
            read: async (uri) => {
                const open = this.heldDocument(project, uri);
                if (open !== undefined) {
                    return { text: open.mirror.text, version: open.version, open: true };
                }
                const path = fileUriToPath(uri);
                if (path === null) {
                    return null;
                }
                await this.options.machineHome.refuse(path);
                const text = await this.readIn(project, path);
                const read = project.documents.get(path);
                // A server puts a version in its edit of a file an agent reads, which says something only while the disk has that text.
                if (read !== undefined && read.mirror.text === text) {
                    return { text, version: read.version, open: true };
                }
                return text === null ? null : { text, version: null, open: false };
            },
            exists: (uri) => this.askOfPath(uri, (path) => project.files.exists(path)),
            isFolder: (uri) => this.askOfPath(uri, (path) => project.files.isFolder(path))
        };
    }

    /* What `ask` says of the file a uri names, after the line a file read stops at; false for a uri that names no file. */
    private async askOfPath(uri: string, ask: (path: string) => Promise<boolean>): Promise<boolean> {
        const path = fileUriToPath(uri);
        if (path === null) {
            return false;
        }
        await this.options.machineHome.refuse(path);
        return ask(path);
    }

    private projectOf(document: SharedDocument): string | null {
        for (const project of this.projects.values()) {
            if (project.documents.get(document.absolutePath) === document) {
                return project.projectId;
            }
        }
        return null;
    }

    private async statusOf(
        project: ProjectLanguage | null,
        id: LanguageServerId,
        standing = { held: project?.buildHeld ?? false, allowed: project?.buildAllowed ?? false },
        place: ProjectPlace | null = project
    ): Promise<LanguageServerStatus> {
        if (!isCatalogKind(id)) {
            return this.customStatus(project, id, place);
        }
        const status = place !== null && place.inside !== null ? this.insideStatus(place, project, id) : await this.catalogStatus(project, id);

        if (status.state === 'not-installed' || status.state === 'installing') {
            return status;
        }

        return this.buildHeldIn(project, id, standing.held)
            ? { ...status, buildHeld: true }
            : buildCodeOf(id) !== undefined && standing.allowed
              ? { ...status, buildAllowed: true }
              : status;
    }

    /* Whether a kind that builds code runs without that, or not at all, in the project: the folder lies in a worktree held back, or an open file does. */
    private buildHeldIn(project: ProjectLanguage | null, kind: LanguageServerId, folderHeld: boolean): boolean {
        if (buildCodeOf(kind) === undefined) {
            return false;
        }

        return folderHeld || [...(project?.documents.values() ?? [])].some((document) => document.buildHeld?.includes(kind) === true);
    }

    /* Where a server that just changed stands: its own state, or for one that is down inside, why its environment cannot run it. */
    private statusNow(server: LanguageServer): LanguageServerStatus {
        const project = this.projects.get(server.projectId);

        return project !== undefined && project.inside !== null ? this.insideStatus(project, project, server.kind) : this.serverStatus(server);
    }

    /*
     * A server of a project inside: the state of its process while it runs. Else not there while the environment lacks it
     * or cannot be asked, with the reason or what to install there, never an Install of the machine's.
     */
    private insideStatus(place: InsidePlace, project: ProjectLanguage | null, id: LanguageServerId): LanguageServerStatus {
        const server = project?.servers.get(id);

        if (server !== undefined && server.state !== 'stopped' && server.state !== 'crashed') {
            return this.serverStatus(server);
        }

        const why = this.missingReason(place, id);

        if (why !== null) {
            return { ...insideIdentity(this.identityOf(id)), state: 'not-installed', documents: server?.documentCount ?? 0, unavailable: true, message: why };
        }

        return server ? this.serverStatus(server) : { ...insideIdentity(this.identityOf(id)), state: 'stopped', documents: 0 };
    }

    /* Why the environment of a project does not run a server, as the last look left it; null when nothing says so. */
    private missingReason({ projectId, inside }: InsidePlace, id: LanguageServerId): string | null {
        if (isCatalogKind(id) && insideProfile(id) === null) {
            return missingInside(id, inside.title);
        }

        const standing = this.programs.standing(projectId, id);

        if (standing.kind === 'unreachable') {
            return standing.reason;
        }
        if (standing.kind !== 'missing') {
            return null;
        }

        return isCatalogKind(id) ? missingInside(id, inside.title) : missingOwnInside(this.custom.get(id)?.command ?? id, inside.title);
    }

    private async catalogStatus(project: ProjectLanguage | null, kind: CatalogKind): Promise<LanguageServerStatus> {
        const install = await this.installer.state(kind);
        const base = this.identityOf(kind);
        if (install === 'installing') {
            return { ...base, state: 'installing', documents: 0 };
        }
        if (install === 'missing') {
            const message = this.installer.failureOf(kind);
            return {
                ...base,
                state: 'not-installed',
                documents: project?.servers.get(kind)?.documentCount ?? 0,
                ...(message ? { message } : {}),
                ...(this.installer.isUnavailable(kind) ? { unavailable: true } : {})
            };
        }
        const server = project?.servers.get(kind);
        return server ? this.serverStatus(server) : { ...base, state: 'stopped', documents: 0 };
    }

    private serverStatus(server: LanguageServer): LanguageServerStatus {
        const capabilities = server.capabilities;
        const { sidecars } = server;
        const project = this.projects.get(server.projectId) ?? null;
        return {
            ...(project?.inside ? insideIdentity(this.identityOf(server.kind)) : this.identityOf(server.kind)),
            state: server.state,
            documents: server.documentCount,
            ...(this.buildHeldIn(project, server.kind, project?.buildHeld ?? false) ? { buildHeld: true } : {}),
            ...(buildCodeOf(server.kind) !== undefined && project?.buildAllowed === true ? { buildAllowed: true } : {}),
            ...(server.message ? { message: server.message } : {}),
            ...(capabilities ? { capabilities } : {}),
            ...(sidecars.length > 0 ? { sidecars } : {}),
            ...(server.traceValue === 'off' ? {} : { trace: server.traceValue })
        };
    }

    /* What an install would bring over the version a kind runs, the one before it, and why the last update did not come. */
    private versionsOf(kind: CatalogKind): Pick<LanguageServerStatus, 'update' | 'previous' | 'message'> {
        const update = this.installer.updateOf(kind);
        const previous = this.installer.previousOf(kind);
        const failure = update === null ? null : this.installer.failureOf(kind);
        return {
            ...(update === null ? {} : { update: { version: update.version, ...(update.rebuild ? { rebuild: true } : {}) } }),
            ...(previous === null ? {} : { previous: { version: previous } }),
            ...(failure === null ? {} : { message: failure })
        };
    }

    /* The id and version of a server, and for one of a person's own what the client has no catalog entry to say. */
    private identityOf(id: LanguageServerId): ServerIdentity {
        if (isCatalogKind(id)) {
            return { server: id, version: this.installer.versionOf(id), ...this.versionsOf(id) };
        }
        const own = this.custom.get(id);
        return { server: id, version: '', name: own?.name ?? id, languages: own?.languages ?? [], patterns: own?.patterns ?? [] };
    }

    private customStatus(project: ProjectLanguage | null, id: LanguageServerId, place: ProjectPlace | null = project): LanguageServerStatus {
        const own = this.custom.get(id);
        if (own?.held) {
            return { ...this.identityOf(id), state: 'crashed', documents: 0, message: HELD_MESSAGE };
        }
        if (own !== undefined && place !== null && place.inside !== null) {
            return this.insideStatus(place, project, id);
        }
        const server = project?.servers.get(id);
        return server ? this.serverStatus(server) : { ...this.identityOf(id), state: 'stopped', documents: 0 };
    }

    /*
     * A server of a person's own was saved or removed. Every client hears of the list, a server that ran
     * is stopped so the next one starts with what was saved, and each open document takes the servers
     * it has now, so a saved server starts for the file in front of the person.
     */
    private async customChanged(id: string): Promise<void> {
        this.sinks.emit({ event: 'language.custom.changed', payload: { servers: this.custom.list() } });
        for (const project of this.projects.values()) {
            const old = project.servers.get(id as LanguageServerId);
            if (old) {
                project.servers.delete(id as LanguageServerId);
                await old.stop();
            }
            for (const document of project.documents.values()) {
                if (document.kinds.includes(id as LanguageServerId)) {
                    document.kinds = document.kinds.filter((kind) => kind !== id);
                    this.clearDiagnostics(project, document, id as LanguageServerId);
                }
                await this.reroute(project, document);
            }
            await this.announce(project, id as LanguageServerId);
        }
    }

    /* Gives a document the servers it has now, after a server of a person's own came or went or the hold on build code changed. */
    private async reroute(project: ProjectLanguage, document: SharedDocument): Promise<void> {
        const { kinds: next, held } = await this.kindsFor(project, document.languageId, document.storedPath);
        if (!isOpenIn(project, document)) {
            return;
        }
        const added = next.filter((kind) => !document.kinds.includes(kind));
        const removed = document.kinds.filter((kind) => !next.includes(kind));
        for (const kind of removed) {
            await project.servers.get(kind)?.detach(document);
            this.clearDiagnostics(project, document, kind);
        }
        if (!isOpenIn(project, document)) {
            return;
        }
        document.kinds = next;
        document.buildHeld = held.length > 0 ? held : undefined;
        for (const kind of added) {
            this.ensureServer(project, kind).attach(document);
        }
        this.hooks.providers(document);
    }

    /* An install began or ended. Every client hears of it, since it is the machine's; a project with documents waiting then starts. */
    private installChanged(kind: CatalogKind): void {
        void bestEffort(
            'tell the clients the server state',
            (async () => {
                this.sinks.emit({ event: 'language.status', payload: { projectId: null, status: await this.statusOf(null, kind) } });
                if ((await this.installer.state(kind)) !== 'installed') {
                    return;
                }
                for (const project of this.projects.values()) {
                    const server = project.inside === null ? project.servers.get(kind) : undefined;
                    if (server) {
                        void bestEffort('server.ensureStarted', server.ensureStarted());
                    }
                }
            })()
        );
    }

    /* A kind runs another install now, so every server of it that ran starts again on it. */
    private installSwitched(kind: CatalogKind): void {
        for (const project of this.projects.values()) {
            const server = project.inside === null ? project.servers.get(kind) : undefined;
            if (server && server.state !== 'stopped') {
                void bestEffort('server.restart', server.restart());
            }
        }
    }

    private toHolders(projectId: string, event: SessionEvent): void {
        for (const clientId of this.options.holders(projectId)) {
            this.sinks.to(clientId, event);
        }
    }
}
