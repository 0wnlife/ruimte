import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';
import {
    CHAT_ATTACHMENT_MAX_BYTES,
    CHAT_IMAGE_EXTENSIONS,
    type ChatAttachment,
    type ChatImageSavePayload,
    type ChatImageSaveResult,
    type ChatImageTargetPayload,
    type ChatImageTargetResult,
    isRuimteState,
    sniffImageMime
} from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ProjectFsError, type FsStat, type ProjectFs } from '../disk/project-fs.ts';
import { realOrNull } from '../disk/real-path.ts';
import { unlessMissing } from '../disk/unless-missing.ts';

class ImageFileError extends CodedError {}

interface ImageProject {
    folder: string;
    name: string;
    /* `inside` for a project that lives inside an environment, whose folder is a path there and not on this disk. */
    inside?: boolean;
    /* The file system of such a project (its instance's file guest), through which its image is written there. */
    fs?: ProjectFs;
}

interface ImageFileSources {
    project(chatId: string, clientId: string): Promise<ImageProject | null>;
    attachment(chatId: string, attachmentId: string): Promise<ChatAttachment | null>;
    refusePath(path: string): Promise<void>;
}

function revision(file: Stats): string {
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`;
}

function existing(path: string): Promise<Stats | null> {
    return unlessMissing<Stats | null>(lstat(path), null);
}

async function destination(folder: string, path: string): Promise<string> {
    if (path.includes('\0')) {
        throw new ImageFileError('bad-path', 'That path is not a file name');
    }
    const root = await realpath(folder);
    const target = resolve(folder, path);
    const parent = await realOrNull(dirname(target));
    if (parent === null) {
        throw new ImageFileError('not-a-directory', 'The destination folder is not there');
    }
    const actual = join(parent, basename(target));
    if (!isWithin(root, actual) || actual === root) {
        throw new ImageFileError('outside-project', 'The image must stay inside its project');
    }
    const segments = relative(root, actual).split(sep);
    if (segments.includes('.git') || isRuimteState(segments)) {
        throw new ImageFileError('project-state', 'The image cannot replace repository or project state');
    }
    const file = await existing(actual);
    if (file !== null && !file.isFile()) {
        throw new ImageFileError('not-a-file', 'The destination is not a regular file');
    }
    return actual;
}

async function imageBytes(attachment: ChatAttachment): Promise<Uint8Array> {
    const source = await open(attachment.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const file = await source.stat();
        if (!file.isFile() || file.size === 0 || file.size > CHAT_ATTACHMENT_MAX_BYTES) {
            throw new ImageFileError('invalid-image', 'The attached image is empty or too large');
        }
        const buffer = new Uint8Array(file.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const read = await source.read(buffer, offset, buffer.length - offset, offset);
            if (read.bytesRead === 0) {
                break;
            }
            offset += read.bytesRead;
        }
        const bytes = buffer.subarray(0, offset);
        if (bytes.length !== file.size || sniffImageMime(bytes) !== attachment.mime) {
            throw new ImageFileError('invalid-image', 'The attached image changed or is not an image');
        }
        return bytes;
    } finally {
        await source.close();
    }
}

/* The revision of a file inside: the port tells no inode, so its size, mtime and mode, as the file requests there judge a save. */
function insideRevision(file: FsStat): string {
    return `inside:${file.size}:${file.mtimeMs}:${file.mode}`;
}

async function existingIn(fs: ProjectFs, path: string): Promise<FsStat | null> {
    return fs.lstat(path).catch((error: unknown) => {
        if (error instanceof ProjectFsError && error.code === 'not-found') {
            return null;
        }
        throw error;
    });
}

/* `destination` for a project inside, judged through its file system with POSIX paths: the same rules, past every link there. */
async function destinationIn(fs: ProjectFs, folder: string, path: string): Promise<string> {
    if (path.includes('\0')) {
        throw new ImageFileError('bad-path', 'That path is not a file name');
    }
    const root = await fs.realpath(folder);
    const target = posix.resolve(folder, path);
    const parent = await fs.realpath(posix.dirname(target)).catch((error: unknown) => {
        if (error instanceof ProjectFsError && (error.code === 'not-found' || error.code === 'not-a-directory')) {
            return null;
        }
        throw error;
    });
    if (parent === null) {
        throw new ImageFileError('not-a-directory', 'The destination folder is not there');
    }
    const actual = posix.join(parent, posix.basename(target));
    const segments = posix.relative(root, actual).split('/');
    if (actual === root || segments[0] === '..') {
        throw new ImageFileError('outside-project', 'The image must stay inside its project');
    }
    if (segments.includes('.git') || isRuimteState(segments)) {
        throw new ImageFileError('project-state', 'The image cannot replace repository or project state');
    }
    const file = await existingIn(fs, actual);
    if (file !== null && file.kind !== 'file') {
        throw new ImageFileError('not-a-file', 'The destination is not a regular file');
    }
    return actual;
}

export class ChatImageFiles {
    private readonly sources: ImageFileSources;
    private readonly writes = new Set<string>();

    constructor(sources: ImageFileSources) {
        this.sources = sources;
    }

    private async destination(folder: string, path: string): Promise<string> {
        const actual = await destination(folder, path);
        await this.sources.refusePath(actual);
        return actual;
    }

    private async source(payload: ChatImageTargetPayload, clientId: string) {
        const project = await this.sources.project(payload.chatId, clientId);
        if (project === null) {
            throw new ImageFileError('outside-project', 'Open the project of this chat before saving its image');
        }
        // The same path on this disk is another folder, which nothing of such a project reads or writes.
        if (project.inside === true && project.fs === undefined) {
            throw new ImageFileError('environment-located', 'The environment of this project handed over no file system');
        }
        const attachment = await this.sources.attachment(payload.chatId, payload.attachmentId);
        if (attachment === null || !Object.hasOwn(CHAT_IMAGE_EXTENSIONS, attachment.mime)) {
            throw new ImageFileError('not-found', 'This chat keeps no image under that attachment id');
        }
        return { project, attachment };
    }

    async target(payload: ChatImageTargetPayload, clientId: string): Promise<ChatImageTargetResult> {
        const { project, attachment } = await this.source(payload, clientId);
        if (project.fs !== undefined) {
            const { fs } = project;
            const inside = payload.path === undefined ? null : await existingIn(fs, await destinationIn(fs, project.folder, payload.path));
            return {
                folder: project.folder,
                projectName: project.name,
                name: attachment.name,
                exists: inside !== null,
                revision: inside === null ? null : insideRevision(inside)
            };
        }
        const file = payload.path === undefined ? null : await existing(await this.destination(project.folder, payload.path));
        return {
            folder: project.folder,
            projectName: project.name,
            name: attachment.name,
            exists: file !== null,
            revision: file === null ? null : revision(file)
        };
    }

    async save(payload: ChatImageSavePayload, clientId: string): Promise<ChatImageSaveResult> {
        const { project, attachment } = await this.source(payload, clientId);
        if (project.fs !== undefined) {
            return this.saveIn(project.fs, project.folder, attachment, payload);
        }
        const path = await this.destination(project.folder, payload.path);
        if (this.writes.has(path)) {
            throw new ImageFileError('busy', 'This image destination is already being written');
        }
        this.writes.add(path);
        const temporary = join(dirname(path), `.ruimte-image-${randomUUID()}.tmp`);
        try {
            const before = await existing(path);
            if (before !== null && payload.replace === undefined) {
                throw new ImageFileError('exists', 'That file already exists; choose another name or Replace');
            }
            if (payload.replace !== undefined && (before === null || revision(before) !== payload.replace)) {
                throw new ImageFileError('stale', 'The destination changed since it was checked');
            }
            const bytes = await imageBytes(attachment);
            const output = await open(
                temporary,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                before === null ? 0o644 : before.mode & 0o777
            );
            try {
                await output.writeFile(bytes);
            } finally {
                await output.close();
            }
            // Recheck canonical parents after reading the source; neither links nor a stale Replace grant a wider destination.
            if ((await this.destination(project.folder, payload.path)) !== path) {
                throw new ImageFileError('stale', 'The destination folder changed while the image was being saved');
            }
            if (payload.replace === undefined) {
                await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === 'EEXIST') {
                        throw new ImageFileError('exists', 'That file appeared while the image was being saved');
                    }
                    throw error;
                });
            } else {
                const current = await existing(path);
                if (current === null || revision(current) !== payload.replace) {
                    throw new ImageFileError('stale', 'The destination changed while the image was being saved');
                }
                await rename(temporary, path);
            }
            const saved = await lstat(path);
            return { path, size: saved.size, mtime: Math.round(saved.mtimeMs) };
        } finally {
            this.writes.delete(path);
            await rm(temporary, { force: true });
        }
    }

    /*
     * A save into a project inside, through its file system there: the bytes go to a temporary file beside the
     * destination and one rename puts them in place, without replacing for Save and over the checked file for Replace,
     * so a reader there never sees half an image and a link to the file is never written through.
     */
    private async saveIn(fs: ProjectFs, folder: string, attachment: ChatAttachment, payload: ChatImageSavePayload): Promise<ChatImageSaveResult> {
        const path = await destinationIn(fs, folder, payload.path);
        const key = `${fs.key}\0${path}`;
        if (this.writes.has(key)) {
            throw new ImageFileError('busy', 'This image destination is already being written');
        }
        this.writes.add(key);
        const temporary = posix.join(posix.dirname(path), `.ruimte-image-${randomUUID()}.tmp`);
        let written = false;
        try {
            const before = await existingIn(fs, path);
            if (before !== null && payload.replace === undefined) {
                throw new ImageFileError('exists', 'That file already exists; choose another name or Replace');
            }
            if (payload.replace !== undefined && (before === null || insideRevision(before) !== payload.replace)) {
                throw new ImageFileError('stale', 'The destination changed since it was checked');
            }
            const bytes = await imageBytes(attachment);
            written = true;
            await fs.write(temporary, bytes, { atomic: false, mode: before === null ? 0o644 : before.mode & 0o777 });
            // Recheck canonical parents after reading the source; neither links nor a stale Replace grant a wider destination.
            if ((await destinationIn(fs, folder, payload.path)) !== path) {
                throw new ImageFileError('stale', 'The destination folder changed while the image was being saved');
            }
            if (payload.replace === undefined) {
                await fs.rename(temporary, path, { noReplace: true }).catch((error: unknown) => {
                    if (error instanceof ProjectFsError && error.code === 'exists') {
                        throw new ImageFileError('exists', 'That file appeared while the image was being saved');
                    }
                    throw error;
                });
            } else {
                const current = await existingIn(fs, path);
                if (current === null || insideRevision(current) !== payload.replace) {
                    throw new ImageFileError('stale', 'The destination changed while the image was being saved');
                }
                await fs.rename(temporary, path);
            }
            written = false;
            const saved = await fs.lstat(path);
            return { path, size: saved.size, mtime: Math.round(saved.mtimeMs) };
        } finally {
            this.writes.delete(key);
            if (written) {
                await bestEffort('remove the temporary image inside', fs.delete(temporary));
            }
        }
    }
}
