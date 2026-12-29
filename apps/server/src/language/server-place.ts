import { LANGUAGE_ERROR_CODES, type LanguageServerId, type LanguageServerStatus } from '@ruimte/contracts';
import type { Timers } from '../timers.ts';
import { customProfile, type CustomLanguageServers } from './custom.ts';
import type { InsideHome } from './inside.ts';
import type { LanguageInstaller } from './installer.ts';
import { LanguageError } from './language-error.ts';
import { isCatalogKind, KIND_PROFILES, type CatalogKind, type KindProfile, type ProjectSqlSettings } from './profiles.ts';
import type { MachineFiles, ProjectFiles } from './project-files.ts';
import { spawnLanguageProcess, type LanguageRuntime, type SpawnLanguageProcess } from './runtime.ts';
import { LanguageServer, MACHINE_PATTERNS, type LanguageServerHooks } from './server.ts';
import type { StorageGate } from './storage-gate.ts';

/* What a status says of a server apart from how it does. */
export type ServerIdentity = Pick<LanguageServerStatus, 'server' | 'version' | 'name' | 'languages' | 'patterns' | 'update' | 'previous' | 'message'>;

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

/* What the host gives every server it has a place make. */
export interface ServerSetup {
    hooks: LanguageServerHooks;
    /* Whether the project lies in a worktree whose build code a person has not allowed, as it is at each start. */
    buildHeld(): boolean;
}

/* What a server is started and timed through, wherever it runs. */
export interface ServerRuntime {
    runtime: LanguageRuntime;
    clock: Timers;
    now: (() => number) | undefined;
}

/*
 * Where the servers of one project run, which is on this machine or inside the environment it is linked to: which kinds run
 * there, whether one is there, how its server is made and how it is told about. The host asks this and never where that is, so
 * nothing of the machine's installs is taken for a project that runs elsewhere.
 */
export interface ServerPlace {
    readonly projectId: string;
    readonly folder: string;
    readonly files: ProjectFiles;
    /* The environment; null on this machine. It tells one place from another and nothing else: what a place does differently it says below. */
    readonly home: InsideHome | null;
    /* Whether its servers run what is installed on this machine, so an install, an update and the PHP cache are theirs too. */
    readonly runsInstalls: boolean;
    /* Whether its servers read files of this machine outside the project, such as a schema snapshot. */
    readonly readsOutside: boolean;
    /* The kinds that run here, of those a document asks for. */
    runnable(kinds: readonly LanguageServerId[]): LanguageServerId[];
    /* Whether the scripts of a project that uses Vue go to the Vue kind here. */
    readonly runsVue: boolean;
    /* Whether a kind has its server now. */
    has(kind: LanguageServerId): Promise<boolean>;
    /* Finds out anew which servers are here, for a person who looks at them. */
    look(): Promise<void>;
    makeServer(kind: LanguageServerId, setup: ServerSetup): LanguageServer;
    identityOf(kind: LanguageServerId): ServerIdentity;
    /* The status of a server that is down because this place cannot run it, as far as that is known; null when nothing says so. */
    downStatus(kind: LanguageServerId, server: LanguageServer | undefined): LanguageServerStatus | null;
    /* The same, after asking what takes a moment. */
    absentStatus(kind: LanguageServerId, server: LanguageServer | undefined): Promise<LanguageServerStatus | null>;
    /* Why the environment of the project does not have a kind; undefined on this machine, where an install brings it. */
    missingInside(kind: LanguageServerId, server: LanguageServer | undefined): string | undefined;
    /*
     * Why each of these edits of a server may not be made, null for one that may, whoever makes it: this machine, or a client
     * the edit is handed to. A rejection when that cannot be told now.
     */
    editRefusals(edits: readonly unknown[]): Promise<(string | null)[]>;
    /* Where the file a server asks to show really is, which is what a client opens; null when it may not be shown. */
    shownPath(path: string): Promise<string | null>;
    /* What the SQL of the project is read against, as a server here reads it. */
    sqlSettings(): Promise<ProjectSqlSettings | null>;
    shellCallOf(kind: CatalogKind, path: string): Promise<ShellCall>;
    /* A text file for a caller that did not name it itself, such as a path a server answered; null for one that may not be read. */
    readText(path: string): Promise<string | null>;
}

export interface MachineServersDeps {
    installer: LanguageInstaller;
    custom: CustomLanguageServers;
    files: MachineFiles;
    start: ServerRuntime;
    spawn: SpawnLanguageProcess | undefined;
    phpGate: StorageGate;
    /* Whether a folder was made from another machine's work, whose own TypeScript is never run. */
    untrusted(folder: string): boolean;
    sqlSettings: ((projectId: string) => Promise<ProjectSqlSettings | null>) | undefined;
}

/* The servers of this machine: what is installed here, and the place of every project whose servers run on it. */
export class MachineServers {
    private readonly deps: MachineServersDeps;

    constructor(deps: MachineServersDeps) {
        this.deps = deps;
    }

    placeOf(projectId: string, folder: string): ServerPlace {
        return new MachinePlace(this.deps, this, projectId, folder);
    }

    /* What a kind runs on this machine: the catalog's, or the profile made of a server of a person's own. */
    profileOf(kind: LanguageServerId): KindProfile | null {
        return profileOf(this.deps.custom, kind);
    }

    /* The id and version of a server, and for one of a person's own what the client has no catalog entry to say. */
    identityOf(id: LanguageServerId): ServerIdentity {
        if (isCatalogKind(id)) {
            return { server: id, version: this.deps.installer.versionOf(id), ...this.versionsOf(id) };
        }
        const own = this.deps.custom.get(id);
        return { server: id, version: '', name: own?.name ?? id, languages: own?.languages ?? [], patterns: own?.patterns ?? [] };
    }

    /* The status of a kind that is not installed, or still being so. */
    async absentStatus(kind: LanguageServerId, server: LanguageServer | undefined): Promise<LanguageServerStatus | null> {
        if (!isCatalogKind(kind)) {
            return null;
        }
        const { installer } = this.deps;
        const install = await installer.state(kind);
        if (install === 'installing') {
            return { ...this.identityOf(kind), state: 'installing', documents: 0 };
        }
        if (install !== 'missing') {
            return null;
        }
        const message = installer.failureOf(kind);
        return {
            ...this.identityOf(kind),
            state: 'not-installed',
            documents: server?.documentCount ?? 0,
            ...(message ? { message } : {}),
            ...(installer.isUnavailable(kind) ? { unavailable: true } : {})
        };
    }

    /* What an install would bring over the version a kind runs, the one before it, and why the last update did not come. */
    private versionsOf(kind: CatalogKind): Pick<LanguageServerStatus, 'update' | 'previous' | 'message'> {
        const { installer } = this.deps;
        const update = installer.updateOf(kind);
        const previous = installer.previousOf(kind);
        const failure = update === null ? null : installer.failureOf(kind);
        return {
            ...(update === null ? {} : { update: { version: update.version, ...(update.rebuild ? { rebuild: true } : {}) } }),
            ...(previous === null ? {} : { previous: { version: previous } }),
            ...(failure === null ? {} : { message: failure })
        };
    }
}

class MachinePlace implements ServerPlace {
    readonly projectId: string;
    readonly folder: string;
    readonly home = null;
    readonly runsInstalls = true;
    readonly readsOutside = true;
    readonly runsVue = true;
    private readonly deps: MachineServersDeps;
    private readonly servers: MachineServers;

    constructor(deps: MachineServersDeps, servers: MachineServers, projectId: string, folder: string) {
        this.deps = deps;
        this.servers = servers;
        this.projectId = projectId;
        this.folder = folder;
    }

    get files(): MachineFiles {
        return this.deps.files;
    }

    runnable(kinds: readonly LanguageServerId[]): LanguageServerId[] {
        return [...kinds];
    }

    async has(kind: LanguageServerId): Promise<boolean> {
        return isCatalogKind(kind) ? this.deps.installer.isInstalled(kind) : true;
    }

    // What is installed here is known as it changes.
    async look(): Promise<void> {}

    makeServer(kind: LanguageServerId, setup: ServerSetup): LanguageServer {
        const { installer, phpGate, spawn, start, untrusted } = this.deps;
        const catalog = isCatalogKind(kind) ? kind : null;

        return new LanguageServer({
            kind,
            profile: profileOrRefuse(this.servers.profileOf(kind), kind),
            projectId: this.projectId,
            folder: this.folder,
            installDirectory: () => (catalog === null ? '' : installer.installDirectoryOf(catalog)),
            native: () => (catalog === null ? null : installer.launchOf(catalog)),
            isInstalled: () => this.has(kind),
            ...(kind === 'php-native' ? { beforeSpawn: () => phpGate.wait() } : {}),
            ...start,
            spawn: spawn ?? spawnLanguageProcess,
            patterns: MACHINE_PATTERNS,
            files: this.files,
            ownTypescript: !untrusted(this.folder),
            sqlSettings: () => this.sqlSettings(),
            ...setup
        });
    }

    identityOf(kind: LanguageServerId): ServerIdentity {
        return this.servers.identityOf(kind);
    }

    downStatus(): null {
        return null;
    }

    absentStatus(kind: LanguageServerId, server: LanguageServer | undefined): Promise<LanguageServerStatus | null> {
        return this.servers.absentStatus(kind, server);
    }

    missingInside(): undefined {
        return undefined;
    }

    // A server here runs as the person and could make the edit itself.
    async editRefusals(edits: readonly unknown[]): Promise<null[]> {
        return edits.map(() => null);
    }

    async shownPath(path: string): Promise<string> {
        return path;
    }

    async sqlSettings(): Promise<ProjectSqlSettings | null> {
        return (await this.deps.sqlSettings?.(this.projectId)) ?? null;
    }

    async shellCallOf(kind: CatalogKind, path: string): Promise<ShellCall> {
        return { program: this.deps.installer.launchOf(kind)?.executable ?? null, file: path, seesMachine: true };
    }

    readText(path: string): Promise<string | null> {
        return this.files.read(path);
    }
}

export function profileOf(custom: CustomLanguageServers, kind: LanguageServerId): KindProfile | null {
    if (isCatalogKind(kind)) {
        return KIND_PROFILES[kind];
    }
    const own = custom.get(kind);
    return own === undefined ? null : customProfile(own);
}

export function profileOrRefuse(profile: KindProfile | null, kind: LanguageServerId): KindProfile {
    if (profile === null) {
        throw new LanguageError(LANGUAGE_ERROR_CODES.invalidServer, `No language server ${kind}`);
    }
    return profile;
}
