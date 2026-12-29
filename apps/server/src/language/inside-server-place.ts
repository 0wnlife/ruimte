import { LANGUAGE_ERROR_CODES, type LanguageServerId, type LanguageServerStatus } from '@ruimte/contracts';
import { isUnanswered } from '../disk/fs-error.ts';
import { errorText } from '../error-text.ts';
import { customProfile, runsFor, type CustomLanguageServers } from './custom.ts';
import { filesOfEdits } from './edit-files.ts';
import { InsidePrograms, type ProgramStanding } from './inside-programs.ts';
import { INSIDE_PATTERNS } from './inside-session.ts';
import { InsideStubs, type InsidePhpPaths } from './inside-stubs.ts';
import {
    catalogPrograms,
    insideProfile,
    insideProgram,
    insideSql,
    missingInside,
    missingOwnInside,
    type InsideExec,
    type InsideHome,
    type LanguageInside,
    type WantedProgram
} from './inside.ts';
import type { LanguageInstaller } from './installer.ts';
import { isUnavailable, LanguageError } from './language-error.ts';
import { nativeStubsOf } from './native.ts';
import { isCatalogKind, type CatalogKind, type ProjectSqlSettings } from './profiles.ts';
import { LinkedFiles, type MachineFilesOptions } from './project-files.ts';
import { profileOf, profileOrRefuse, type ServerIdentity, type ServerPlace, type ServerRuntime, type ServerSetup, type ShellCall } from './server-place.ts';
import { LanguageServer } from './server.ts';

export interface InsideServersDeps {
    inside: LanguageInside;
    installer: LanguageInstaller;
    custom: CustomLanguageServers;
    files: MachineFilesOptions;
    start: ServerRuntime;
    machineHome: { refuse(path: string): Promise<void> };
    sqlSettings: ((projectId: string) => Promise<ProjectSqlSettings | null>) | undefined;
    /* What the machine says of a server, of which only what holds anywhere is told of one inside. */
    identityOf(kind: LanguageServerId): ServerIdentity;
    /* A look, or an environment that went, moved where these servers of a project stand. */
    changed(projectId: string, servers: readonly LanguageServerId[]): void;
}

/* The servers of every project that runs inside an environment, and what the environments have of them. */
export class InsideServers {
    private readonly deps: InsideServersDeps;
    private readonly programs: InsidePrograms;
    private readonly stubs = new InsideStubs();

    constructor(deps: InsideServersDeps) {
        this.deps = deps;
        this.programs = new InsidePrograms({
            exec: (projectId, folder) => deps.inside.exec(projectId, folder),
            wanted: (folder) => this.wanted(folder),
            changed: deps.changed
        });
    }

    placeOf(projectId: string, folder: string, home: InsideHome): ServerPlace {
        return new InsideServerPlace(this.deps, this.programs, this.stubs, projectId, folder, home);
    }

    standing(projectId: string, kind: LanguageServerId): ProgramStanding {
        return this.programs.standing(projectId, kind);
    }

    /* The environment of a project is no longer ready. */
    lost({ projectId, folder }: ServerPlace, inside: InsideHome, reason: string): void {
        this.programs.lost({ projectId, folder, inside }, reason);
    }

    forget(projectId: string): void {
        this.programs.forget(projectId);
    }

    /* Every server that could run inside for a project with this folder: the catalog's, and those of a person's own that are not held. */
    private wanted(folder: string): WantedProgram[] {
        const own = this.deps.custom.list().filter((server) => server.held !== true && runsFor(server, folder));

        return [...catalogPrograms(), ...own.map((server) => ({ server: server.id as LanguageServerId, program: server.command }))];
    }
}

class InsideServerPlace implements ServerPlace {
    readonly projectId: string;
    readonly folder: string;
    readonly files: LinkedFiles;
    readonly home: InsideHome;
    readonly runsInstalls = false;
    readonly readsOutside = false;
    // Vue's pair leans on a TypeScript SDK in the install on the machine, so inside its scripts stay with TypeScript.
    readonly runsVue = false;
    private readonly deps: InsideServersDeps;
    private readonly programs: InsidePrograms;
    private readonly stubs: InsideStubs;

    constructor(deps: InsideServersDeps, programs: InsidePrograms, stubs: InsideStubs, projectId: string, folder: string, home: InsideHome) {
        this.deps = deps;
        this.programs = programs;
        this.stubs = stubs;
        this.projectId = projectId;
        this.folder = folder;
        this.home = home;
        this.files = new LinkedFiles(deps.inside, projectId, home, deps.files);
    }

    /* Inside, a kind runs only as the environment has it, one process each. */
    runnable(kinds: readonly LanguageServerId[]): LanguageServerId[] {
        return kinds.filter((kind) => isCatalogKind(kind) && insideProfile(kind) !== null);
    }

    has(kind: LanguageServerId): Promise<boolean> {
        return this.programs.has(this.project, kind);
    }

    look(): Promise<void> {
        return this.programs.look(this.project);
    }

    /*
     * The kind's one process run there by its name, found on the login PATH inside, its files read through the project's file
     * system. Nothing of the install on the machine goes in.
     */
    makeServer(kind: LanguageServerId, setup: ServerSetup): LanguageServer {
        const { projectId, folder } = this;
        // How a program runs there, as the last start found it.
        let exec: InsideExec | null = null;
        // PHP reads the machine's stubs as copied inside, as of the last start; the reason when they could not be.
        let php: InsidePhpPaths | Error | null = null;
        const inside = isCatalogKind(kind) ? insideProfile(kind, () => (php instanceof Error ? null : php)) : this.ownProfile(kind);

        return new LanguageServer({
            kind,
            // A kind with nothing to run inside (Vue, a held server of a person's own) is refused nowhere: it stays not there, its status says why.
            profile: profileOrRefuse(inside ?? profileOf(this.deps.custom, kind), kind),
            projectId,
            folder,
            installDirectory: () => '',
            native: () => null,
            isInstalled: () => this.has(kind),
            // A start finds the environment as it is now, which a restart of it may have changed.
            beforeSpawn: async () => {
                exec = await this.deps.inside.exec(projectId, folder);
                if (kind === 'php-native') {
                    php = await this.phpPaths().catch((error: unknown) => new Error(errorText(error)));
                }
            },
            spawn: (spec) => {
                if (php instanceof Error) {
                    throw php;
                }
                if (exec === null) {
                    throw new Error(`${this.home.title} is not ready`);
                }
                return exec.spawn(spec);
            },
            ...this.deps.start,
            patterns: INSIDE_PATTERNS,
            files: this.files,
            reportsExits: false,
            // The TypeScript of the install is on the machine; inside, the server brings its own.
            ownTypescript: false,
            sqlSettings: () => this.sqlSettings(),
            ...setup
        });
    }

    /* Nothing of the machine's install applies here: not its version, its updates or why one failed. */
    identityOf(kind: LanguageServerId): ServerIdentity {
        const { update: _update, previous: _previous, message: _message, ...identity } = this.deps.identityOf(kind);

        return { ...identity, version: '' };
    }

    /*
     * Not there while the environment lacks the server or cannot be asked, with the reason or what to install there, never an
     * Install of the machine's.
     */
    downStatus(kind: LanguageServerId, server: LanguageServer | undefined): LanguageServerStatus | null {
        const why = server !== undefined && server.state !== 'stopped' && server.state !== 'crashed' ? null : this.missingReason(kind);

        return why === null
            ? null
            : { ...this.identityOf(kind), state: 'not-installed', documents: server?.documentCount ?? 0, unavailable: true, message: why };
    }

    async absentStatus(kind: LanguageServerId, server: LanguageServer | undefined): Promise<LanguageServerStatus | null> {
        // One of a person's own that was removed is not missing there.
        return !isCatalogKind(kind) && this.deps.custom.get(kind) === undefined ? null : this.downStatus(kind, server);
    }

    missingInside(kind: LanguageServerId, server: LanguageServer | undefined): string | undefined {
        return this.downStatus(kind, server)?.message ?? server?.message;
    }

    /*
     * A server inside, or whatever put itself in its place, names files a process beside it controls. Its edits keep to its own
     * project whole: one file elsewhere, also behind a link made there, leaves out all of the edit.
     */
    async editRefusals(edits: readonly unknown[]): Promise<(string | null)[]> {
        const files = filesOfEdits(edits);
        const together = new Set(files.flatMap((found) => ('paths' in found ? found.paths : [])));
        const allMay = together.size === 0 || (await this.changeRefusal([...together])) === null;
        const refusals: (string | null)[] = [];

        for (const found of files) {
            refusals.push('refusal' in found ? found.refusal : allMay ? null : await this.changeRefusal([...new Set(found.paths)]));
        }

        return refusals;
    }

    // A link inside may lead elsewhere there than the same link does on this machine, so a client is given its end.
    shownPath(path: string): Promise<string | null> {
        return this.realPathOf(path);
    }

    async sqlSettings(): Promise<ProjectSqlSettings | null> {
        const settings = (await this.deps.sqlSettings?.(this.projectId)) ?? null;
        const { files } = this;

        return settings === null ? null : insideSql(settings, (path) => (files.shows(path) ? files.toProgram(path) : null));
    }

    async shellCallOf(kind: CatalogKind, path: string): Promise<ShellCall> {
        const { files } = this;
        const isThere = await this.has(kind);

        return {
            program: isThere ? insideProgram(kind) : null,
            // A file whose place inside cannot be told now goes by its name here, beside the reason why nothing runs.
            file: files.notReady() === null && files.shows(path) ? files.toProgram(path) : path,
            seesMachine: false,
            ...(isThere ? {} : { missing: this.missingReason(kind) ?? undefined })
        };
    }

    /*
     * A path from a server inside can name anything, also through a link it made in a folder of this machine. So only a file the
     * environment shows is read, and none of the machine's own state.
     */
    async readText(path: string): Promise<string | null> {
        const real = await this.realPathOf(path);

        // Read inside as well, where a link that leads elsewhere by now still opens nothing its maker could not.
        return real === null ? null : await this.files.read(real);
    }

    /* Where a path a server named really leads inside; null for nowhere the environment shows, or into the machine's own state. */
    private async realPathOf(path: string): Promise<string | null> {
        const { machineHome } = this.deps;

        try {
            await machineHome.refuse(path);
            const real = await this.files.fs().realpath(path);

            await machineHome.refuse(real);

            return real;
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

    private async changeRefusal(paths: readonly string[]): Promise<string | null> {
        try {
            return await this.deps.inside.changeRefusal(this.projectId, paths);
        } catch (error) {
            throw new LanguageError(LANGUAGE_ERROR_CODES.unavailable, errorText(error));
        }
    }

    private get project(): { projectId: string; folder: string; inside: InsideHome } {
        return { projectId: this.projectId, folder: this.folder, inside: this.home };
    }

    /* Why the environment does not run a server, as the last look left it; null when nothing says so. */
    private missingReason(kind: LanguageServerId): string | null {
        const { title } = this.home;

        if (isCatalogKind(kind) && insideProfile(kind) === null) {
            return missingInside(kind, title);
        }

        const standing = this.programs.standing(this.projectId, kind);

        if (standing.kind === 'unreachable') {
            return standing.reason;
        }
        if (standing.kind !== 'missing') {
            return null;
        }

        return isCatalogKind(kind) ? missingInside(kind, title) : missingOwnInside(this.deps.custom.get(kind)?.command ?? kind, title);
    }

    /* The PHP server's paths inside, the stubs of the install on the machine copied there, since a native server never fetches anything. */
    private phpPaths(): Promise<InsidePhpPaths> {
        const { installer } = this.deps;
        const commit = installer.launchOf('php-native')?.stubsCommit;
        const stubs = commit === undefined ? null : nativeStubsOf(installer.installDirectoryOf('php-native'), commit);

        return this.stubs.phpPaths(this.files.fs(), this.folder, stubs);
    }

    /*
     * A server of a person's own inside: the same command, arguments, variables and initialization options the save
     * approved, run as it was saved (an absolute path there, or a name on the login PATH inside), never a held one.
     */
    private ownProfile(kind: LanguageServerId): ReturnType<typeof customProfile> | null {
        const own = this.deps.custom.get(kind);

        return own === undefined || own.held === true ? null : customProfile(own);
    }
}
