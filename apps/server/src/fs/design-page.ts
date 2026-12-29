import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isBelow } from '@adecore/utils/path';
import {
    assetPathOf,
    DESIGN_ASSET_MAX_BYTES,
    DESIGN_PAGE_MAX_BYTES,
    designAssetType,
    designFolderOf,
    designPlaces,
    DesignPageError,
    inlineDesignPage,
    isDesignPage,
    isPagePath,
    isSharedDesign,
    type DesignFiles,
    type ProjectView
} from '@ruimte/contracts';
import { toPosix } from '../disk/posix-path.ts';
import { FileTooLarge } from '../projects/held-files.ts';
import { readOwnBytes } from '../projects/own-files.ts';
import { decodeWhole, mimeOfBytes, servedMimeOf } from './read.ts';

type DesignPathErrorCode = 'not-a-design' | 'outside-design';

class DesignPathError extends CodedError<DesignPathErrorCode> {}

/* What a project says of its designs: its folder, its views and which of them are shared. */
export interface DesignProject {
    folder: string;
    views: readonly ProjectView[];
    shared: readonly string[];
    /* The folders of its hidden design agents, by agent id and relative to the project folder. */
    agents: readonly { id: string; folder: string }[];
    /* The Chats project, which keeps no designs of its own. */
    scratch?: boolean;
}

/* One page of one design folder: the folder absolute, the page by its path inside it. */
export interface DesignPageAt {
    folder: string;
    file: string;
}

/* The folder of every design of the project and of every hidden design agent it names, absolute. */
export function designFoldersOf(project: DesignProject): Array<{ id: string; folder: string }> {
    return [
        ...designPlaces(project.views).map((design) => ({
            id: design.id,
            folder: resolve(project.folder, designFolderOf(design, isSharedDesign(design, project.shared)))
        })),
        ...project.agents.map((agent) => ({ id: agent.id, folder: resolve(project.folder, agent.folder) }))
    ];
}

/* The folder of a hidden design agent of the project, absolute, also once a person kept its design; null for an id that is no such agent. */
export function designAgentFolder(project: DesignProject, agentId: string): string | null {
    return designFoldersOf(project).find((candidate) => candidate.id === agentId)?.folder ?? null;
}

/* The page path inside a design folder as the inliner names it: relative, with slashes, and no step that leaves the folder. */
function pagePathOf(file: string): string | null {
    const path = assetPathOf(file);

    return path !== null && path === file && isPagePath(path) ? path : null;
}

/*
 * A page of a design of the project by the design's id, as a client shows it; refused for an id that is no design or
 * a path that is no page inside it. A file an agent keeps for itself (`isDesignPage`) is no page a client shows; the
 * agent itself still previews it by its path.
 */
export function designPageById(project: DesignProject, designId: string, file: string): DesignPageAt {
    const design = designFoldersOf(project).find((candidate) => candidate.id === designId);

    if (design === undefined) {
        throw new DesignPathError('not-a-design', `${designId} is no design of this project`);
    }

    const path = pagePathOf(file);

    if (path === null || !isDesignPage(path)) {
        throw new DesignPathError('outside-design', `${file} is no page inside the folder of the design`);
    }

    return { folder: design.folder, file: path };
}

/*
 * The design folder a page lies in, by its path absolute or relative to the project folder, and its path
 * inside that folder; null for a path that is no HTML page inside a design folder of the project. A
 * design whose folder lies in another's is the one the page is nearest to.
 */
export function designPageByPath(project: DesignProject, path: string): DesignPageAt | null {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(project.folder, path);
    const holding = designFoldersOf(project)
        .filter((design) => isBelow(design.folder, absolute))
        .sort((one, other) => other.folder.length - one.folder.length)[0];

    if (holding === undefined) {
        return null;
    }

    const file = pagePathOf(toPosix(relative(holding.folder, absolute)));

    return file === null ? null : { folder: holding.folder, file };
}

/*
 * The files of a design folder as the inliner reads them, each judged by where it really is: a path that
 * leaves the folder, also through a symlink, is read as a file that is not there, and so is the folder
 * itself when it really lies outside the project. It is then read by the way for the files of Ruimte, since a process inside
 * an environment may put a link there after that look. Every bound is the one the client keeps when it reads
 * the same files over `fs.read` and `bytes.read`, so the page comes out the same.
 */
async function folderFiles(projectFolder: string, folder: string): Promise<DesignFiles> {
    const [project, root] = await Promise.all([realpath(projectFolder).catch(() => null), realpath(folder).catch(() => null)]);
    const usable = project !== null && root !== null && isBelow(project, root);

    const read = async (path: string, maxBytes: number): Promise<Buffer | null> => {
        if (!usable || assetPathOf(path) !== path) {
            return null;
        }

        const parts = path.split('/');
        const real = await realpath(join(root, ...parts)).catch(() => null);

        return real !== null && isBelow(root, real) ? await readOwnBytes(join(folder, ...parts), maxBytes) : null;
    };

    return {
        readPage: async (path) => {
            const bytes = await read(path, DESIGN_PAGE_MAX_BYTES).catch((e: unknown) => {
                throw e instanceof FileTooLarge ? new DesignPageError({ kind: 'too-large', name: path, size: e.size, limit: DESIGN_PAGE_MAX_BYTES }) : e;
            });

            if (bytes === null) {
                throw new DesignPageError({ kind: 'missing', name: path });
            }

            const text = mimeOfBytes(bytes) === null ? decodeWhole(bytes) : null;

            if (text === null) {
                throw new DesignPageError({ kind: 'not-text', name: path });
            }

            return { text, size: bytes.length };
        },
        readAsset: async (path) => {
            const bytes = await read(path, DESIGN_ASSET_MAX_BYTES).catch((e: unknown) => {
                if (e instanceof FileTooLarge) {
                    return null;
                }

                throw e;
            });
            const mime = bytes === null ? null : servedMimeOf(mimeOfBytes(bytes));

            if (bytes === null || mime === null) {
                throw new DesignPathError('outside-design', `${path} is not a file the page may carry`);
            }

            return { url: `data:${designAssetType(path, mime)};base64,${bytes.toString('base64')}`, size: bytes.length };
        }
    };
}

/* One page of a design folder standing on its own (`inlineDesignPage`); throws a `DesignPageError` when the page itself cannot be built. */
export async function assembleDesignPage(projectFolder: string, page: DesignPageAt): Promise<string> {
    return inlineDesignPage(await folderFiles(projectFolder, page.folder), page.file);
}
