import type { LanguageServerId } from '@ruimte/contracts';
import type { ProjectFileWatcher } from './file-watch.ts';
import type { ServerPlace } from './server-place.ts';
import type { LanguageServer, SharedDocument } from './server.ts';

/*
 * LSP ties no `workspace/applyEdit` to the request that caused it, so a server runs one command at a
 * time and an edit it asks for goes to the client of that command.
 */
export interface CommandLine {
    clientId: string | null;
    tail: Promise<void>;
    waiting: number;
}

/* An open project: its documents, and its servers where the project runs. */
export interface ProjectLanguage {
    readonly projectId: string;
    readonly folder: string;
    /* Another one once the project was linked to an environment or unlinked. */
    place: ServerPlace;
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
}

/* Whether the project still holds the document, which a client or the project going may have ended during an await. */
export function isOpenIn(project: ProjectLanguage, document: SharedDocument): boolean {
    return project.documents.get(document.absolutePath) === document;
}
