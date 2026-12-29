import { posix } from 'node:path';
import { CodedError } from '@adecore/agents';
import { KeyedSerializer } from '@adecore/utils/async';
import {
    BYTES_READ_MAX_BYTES,
    FS_LIST_MAX_ENTRIES,
    FS_LOCATE_MAX_MATCHES,
    FS_READ_MAX_TEXT_BYTES,
    isAudioMime,
    isImageMime,
    isModelMime,
    isPdfMime,
    isVideoMime,
    type BytesReadHeader,
    type FsCreatePayload,
    type FsCreateResult,
    type FsEntry,
    type FsLineIndexPayload,
    type FsLineIndexResult,
    type FsListResult,
    type FsLocatePayload,
    type FsLocateResult,
    type FsReadBytesPayload,
    type FsReadResult,
    type FsWriteResult
} from '@ruimte/contracts';
import { languageOf } from '../disk/language-of.ts';
import { readAll, type FsStat, type ProjectFs } from '../disk/project-fs.ts';
import { looksLikeSvg, sniffMime } from '../disk/sniff.ts';
import { ignoredPaths } from '../git/ignore.ts';
import { gitExecutorOn, onGit } from '../git/run.ts';
import { insideFailure, insidePath, judgeChange, judgeRead, realRootsOf, rootIn, withinPosix, type InsidePlace } from './inside-place.ts';
import { indexSource } from './line-index.ts';
import { ListError } from './list.ts';
import { looksBinary, ReadError, SERVED_TEXT_MIME, SNIFF_BYTES, UTF8_BOM } from './read.ts';
import { classifyEntry, isBuildOutput } from './visibility.ts';

/*
 * The file requests of a project that lives inside an environment, under the same rules as on the machine
 * (`list.ts`, `read.ts`, `write.ts`, `create.ts`, `delete.ts`, `rename.ts`), through its file guest. The guest's jail
 * is the outer guard; every request here also keeps to the project's own folder and worktrees.
 */

type InsideFileErrorCode = 'stale' | 'too-large' | 'not-text' | 'exists' | 'not-found' | 'project-root' | 'into-itself' | 'not-a-directory';

class InsideFileError extends CodedError<InsideFileErrorCode> {}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (e) {
        throw insideFailure(e);
    }
}

let nameCollator: Intl.Collator | undefined;

// Directories first, then by name the way a person reads them, as `fs.list` on the machine sorts.
function compareEntries(left: FsEntry, right: FsEntry): number {
    const rank = (entry: FsEntry): number => (entry.kind === 'directory' ? 0 : 1);
    nameCollator ??= new Intl.Collator(undefined, { numeric: true });

    return rank(left) - rank(right) || nameCollator.compare(left.name, right.name);
}

async function repositoryOf(fs: ProjectFs, dir: string, cache: Map<string, string | null>): Promise<string | null> {
    const known = cache.get(dir);

    if (known !== undefined) {
        return known;
    }

    const parent = posix.dirname(dir);
    const here = await fs.stat(posix.join(dir, '.git')).catch(() => null);
    const found = here !== null ? dir : parent === dir ? null : await repositoryOf(fs, parent, cache);

    cache.set(dir, found);

    return found;
}

/* `fs.list` inside: never below a link or what git ignores, and what git ignores hidden. */
export async function listInside(place: InsidePlace, path: string, options: { depth?: number; hidden?: boolean } = {}): Promise<FsListResult> {
    const root = await judgeRead(place, path);
    const { fs } = place;
    const depth = options.depth ?? 1;
    const includeHidden = options.hidden ?? false;
    const stats = await fs.stat(root).catch((e: unknown) => {
        throw new ListError(insideCode(e) === 'not-found' ? 'not-found' : 'not-readable', 'That folder is not there');
    });

    if (stats.kind !== 'directory') {
        throw new ListError('not-a-directory', 'That path is a file, not a folder');
    }

    const git = gitExecutorOn(fs);
    const byDirectory = new Map<string, FsEntry[]>();
    const repositories = new Map<string, string | null>();
    let queue = [root];
    let total = 0;
    let truncated = false;

    for (let level = 0; level < depth && queue.length > 0 && !truncated; level++) {
        const levelEntries: FsEntry[] = [];
        const byRepository = new Map<string, FsEntry[]>();

        for (const dir of queue) {
            const repository = await repositoryOf(fs, dir, repositories);
            let listed;

            try {
                listed = await fs.list(dir, { depth: 1, limit: FS_LIST_MAX_ENTRIES - total + 1 });
            } catch (e) {
                if (dir === root) {
                    throw new ListError(insideCode(e) === 'not-found' ? 'not-found' : 'not-readable', 'That folder cannot be read');
                }
                continue;
            }

            const read: FsEntry[] = [];

            for (const entry of listed) {
                const visibility = classifyEntry(entry.name, { inRepository: repository !== null });

                if (visibility === 'never' || (visibility === 'shy' && !includeHidden)) {
                    continue;
                }
                read.push({
                    name: entry.name,
                    path: posix.join(dir, entry.name),
                    kind: entry.kind,
                    size: entry.kind === 'file' ? entry.size : null,
                    mtime: Math.round(entry.mtimeMs),
                    hidden: visibility === 'shy',
                    ignored: false
                });
            }
            read.sort(compareEntries);
            if (total + read.length > FS_LIST_MAX_ENTRIES) {
                read.length = FS_LIST_MAX_ENTRIES - total;
                truncated = true;
            }
            total += read.length;
            byDirectory.set(dir, read);
            levelEntries.push(...read);
            if (repository !== null) {
                byRepository.set(repository, [...(byRepository.get(repository) ?? []), ...read]);
            }
            if (truncated) {
                break;
            }
        }
        for (const [repository, entries] of byRepository) {
            const ignored = await onGit(git, () =>
                ignoredPaths(
                    entries.map((entry) => entry.path),
                    repository
                )
            );

            for (const entry of entries) {
                if (ignored.has(entry.path)) {
                    entry.ignored = true;
                    entry.hidden = true;
                }
            }
        }
        queue = levelEntries.filter((entry) => entry.kind === 'directory' && !entry.ignored && !isBuildOutput(entry.name)).map((entry) => entry.path);
    }

    const entries: FsEntry[] = [];
    const emit = (dir: string): void => {
        for (const entry of byDirectory.get(dir) ?? []) {
            if (entry.hidden && !includeHidden) {
                continue;
            }
            entries.push(entry);
            if (entry.kind === 'directory') {
                emit(entry.path);
            }
        }
    };

    emit(root);

    return { path: root, entries, truncated };
}

function insideCode(e: unknown): string | null {
    const failure = insideFailure(e);

    return failure instanceof CodedError ? failure.code : null;
}

interface InsideFile {
    path: string;
    stat: FsStat;
    mime: string | null;
    bom: boolean;
}

/* A file and what its head says it is, as `inspect` on the machine; a link reads as the file it leads to. */
async function inspectInside(fs: ProjectFs, path: string): Promise<InsideFile> {
    const entry = await fs.lstat(path).catch(() => null);
    const stat = entry?.kind === 'symlink' ? await fs.stat(path).catch(() => null) : entry;

    if (stat === null || stat === undefined) {
        throw new ReadError('not-found', entry ? 'That link leads to nothing' : 'That file is not there');
    }
    if (stat.kind !== 'file') {
        throw new ReadError('not-a-file', 'That path is not a file');
    }

    const head = await fs.read(path, { offset: 0, length: SNIFF_BYTES });
    const bom = UTF8_BOM.every((byte, index) => head[index] === byte);
    const magic = sniffMime(head, stat.size);

    if (magic) {
        return { path, stat, mime: magic, bom };
    }
    if (looksBinary(head, head.length === SNIFF_BYTES)) {
        return { path, stat, mime: 'application/octet-stream', bom };
    }

    return { path, stat, mime: looksLikeSvg(head) ? 'image/svg+xml' : null, bom };
}

/* `fs.read` inside: text decoded, anything else by its mime, a text past one frame by its size. */
export async function readInside(place: InsidePlace, path: string): Promise<FsReadResult> {
    const asked = await judgeRead(place, path);

    return guarded(async () => {
        const file = await inspectInside(place.fs, asked);
        const mtime = Math.round(file.stat.mtimeMs);

        if (file.mime) {
            return { kind: 'binary', mime: file.mime, size: file.stat.size, mtime };
        }
        if (file.stat.size > FS_READ_MAX_TEXT_BYTES) {
            return { kind: 'too-large', size: file.stat.size, mtime };
        }

        let text: string;

        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(await readAll(place.fs, asked, FS_READ_MAX_TEXT_BYTES));
        } catch {
            return { kind: 'binary', mime: 'application/octet-stream', size: file.stat.size, mtime };
        }

        return { kind: 'text', text, encoding: 'utf-8', size: file.stat.size, mtime, language: languageOf(posix.basename(asked)) };
    });
}

/* `fs.lineIndex` inside: the same scan, read through the project's file system. */
export async function indexLinesInside(place: InsidePlace, payload: FsLineIndexPayload): Promise<FsLineIndexResult> {
    const asked = await judgeRead(place, payload.path);

    return guarded(async () => {
        const { kind, size } = await place.fs.stat(asked);

        if (kind !== 'file') {
            throw new ReadError('not-a-file', 'That path is not a file');
        }

        return await indexSource({ size, read: (offset, length) => place.fs.read(asked, { offset, length }) }, payload);
    });
}

/*
 * `fs.readBytes` inside: one piece of a regular file, never under `.git` or `.ruimte`. The version is of what the guest
 * tells of a file, its time and size, so it is weaker than the machine's, which also knows the inode.
 */
export async function readBytesInside(place: InsidePlace, payload: FsReadBytesPayload): Promise<BytesReadHeader & { bytes: Uint8Array }> {
    const within = await judgeRead(place, payload.within);
    const { real, exists } = await judgeChange(place, payload.path, 'read', false);

    if (!exists) {
        throw new CodedError('not-found', `${payload.path} is not there`);
    }

    return guarded(async () => {
        rootIn([await place.fs.realpath(within)], real, payload.path);

        const versionNow = async (): Promise<{ size: number; version: string }> => {
            const { kind, size, mtimeMs } = await place.fs.stat(real);

            if (kind !== 'file') {
                throw new CodedError('not-a-file', `${payload.path} is not a file`);
            }

            return { size, version: `${mtimeMs}-${size}` };
        };
        const { size, version } = await versionNow();

        if (size > BYTES_READ_MAX_BYTES) {
            throw new CodedError('too-large', `${payload.path} is larger than ${BYTES_READ_MAX_BYTES} bytes`);
        }
        if (payload.version !== undefined && payload.version !== version) {
            throw new CodedError('conflict', `${payload.path} changed while it was read`);
        }
        if (payload.offset > size) {
            throw new CodedError('bad-offset', `Offset ${payload.offset} is past the end of a file of ${size} bytes`);
        }

        const bytes = new Uint8Array(Math.min(payload.length, size - payload.offset));
        let filled = 0;

        while (filled < bytes.byteLength) {
            const piece = await place.fs.read(real, { offset: payload.offset + filled, length: bytes.byteLength - filled });

            if (piece.byteLength === 0) {
                throw new CodedError('conflict', `${payload.path} changed while it was read`);
            }

            bytes.set(piece, filled);
            filled += piece.byteLength;
        }

        // The guest opens the file anew for every piece, so one written in between shows only here.
        if ((await versionNow()).version !== version) {
            throw new CodedError('conflict', `${payload.path} changed while it was read`);
        }

        return { mime: Bun.file(real).type || 'application/octet-stream', size, version, offset: payload.offset, bytes };
    });
}

export interface ServedInside {
    mime: string;
    size: number;
    mtime: number;
    /* At most `length` bytes from `offset`, one call to the guest per megabyte. */
    read(offset: number, length: number): Promise<Uint8Array>;
}

/* The same file as bytes for `bytes.read` and `GET /fs/file`: media, a PDF, a model or text, else null. */
export async function servedInside(place: InsidePlace, path: string): Promise<ServedInside | null> {
    const asked = await judgeRead(place, path);
    const file = await guarded(() => inspectInside(place.fs, asked));
    const { mime } = file;

    if (mime !== null && !(isImageMime(mime) || isVideoMime(mime) || isAudioMime(mime) || isPdfMime(mime) || isModelMime(mime))) {
        return null;
    }

    return {
        mime: mime ?? SERVED_TEXT_MIME,
        size: file.stat.size,
        mtime: Math.round(file.stat.mtimeMs),
        read: (offset, length) => guarded(() => place.fs.read(asked, { offset, length }))
    };
}

/* Keyed by the guest and the path: an atomic save gives the file a new inode, so there is none to key on. */
const saves = new KeyedSerializer();

/*
 * `fs.write` inside: only over a file that is there, still text, and still at the mtime the read handed out. The
 * save goes through a temporary file and a rename in the guest, which keeps the file's mode; a hard link to it
 * keeps the old text, which an in-place write on the machine would not.
 */
export async function writeInside(
    place: InsidePlace,
    path: string,
    text: string,
    expectedMtime: number,
    maxBytes = FS_READ_MAX_TEXT_BYTES
): Promise<FsWriteResult> {
    const { real } = await judgeChange(place, path, 'written', true);
    const { fs } = place;

    return guarded(() =>
        saves.run(`${fs.key}\0${real}`, async () => {
            const entry = await fs.lstat(real).catch(() => null);

            if (entry === null) {
                throw new ReadError('not-found', 'That file is not there');
            }
            if (entry.kind === 'symlink') {
                throw new ReadError('not-a-file', 'That path is a symbolic link. Ruimte does not write through links.');
            }

            const file = await inspectInside(fs, real);

            if (file.mime) {
                throw new CodedError('not-text', 'That file is not text. Ruimte does not write over it.');
            }
            if (Math.round(file.stat.mtimeMs) !== expectedMtime) {
                throw new InsideFileError('stale', 'That file changed on disk since it was read');
            }

            const encoded = new TextEncoder().encode(text);
            const bytes = file.bom && !text.startsWith('\uFEFF') ? Buffer.concat([UTF8_BOM, encoded]) : encoded;

            if (bytes.length > maxBytes) {
                throw new InsideFileError('too-large', 'That text is too large to save from here');
            }
            await fs.write(real, bytes, { atomic: true });

            const written = await fs.stat(real);

            return { size: written.size, mtime: Math.round(written.mtimeMs) };
        })
    );
}

/* A change to a file inside that passed every check, for a caller that asks others about it before it happens. */
export interface InsidePlan<T> {
    run(): Promise<T>;
}

/* What is at the name a file or folder is made under: null while it is free, refused while something is there that may not be replaced. */
async function takenName(fs: ProjectFs, real: string, payload: FsCreatePayload): Promise<FsStat | null> {
    const taken = await fs.lstat(real).catch(() => null);

    if (taken !== null && !(payload.overwrite === true && payload.kind === 'file' && taken.kind === 'file')) {
        throw new InsideFileError('exists', `${payload.path} is already there`);
    }

    return taken;
}

/* `fs.create` inside: never over a name that is taken, unless a file replaces a file. Missing folders above are made. */
export async function planCreateInside(place: InsidePlace, payload: FsCreatePayload): Promise<InsidePlan<FsCreateResult>> {
    const { real } = await judgeChange(place, payload.path, 'created', true);
    const { fs } = place;
    const bytes = payload.kind === 'file' ? new TextEncoder().encode(payload.text ?? '') : null;

    if (bytes !== null && bytes.length > FS_READ_MAX_TEXT_BYTES) {
        throw new InsideFileError('too-large', 'That text is too large to create from here');
    }
    await guarded(() => takenName(fs, real, payload));

    return { run: () => guarded(() => makeInside(fs, real, bytes, payload)) };
}

/* Makes the planned entry. The name is looked at again, since what was asked between the plan and this took its time. */
async function makeInside(fs: ProjectFs, real: string, bytes: Uint8Array | null, payload: FsCreatePayload): Promise<FsCreateResult> {
    const replacing = (await takenName(fs, real, payload)) !== null;
    const parent = posix.dirname(real);

    await fs.mkdir(parent, { recursive: true });
    if (bytes === null) {
        await fs.mkdir(real, { recursive: false });
    } else if (replacing) {
        await fs.write(real, bytes, { atomic: true, ...(payload.mode === undefined ? {} : { mode: payload.mode }) });
    } else {
        // Written aside and moved in without replacing, so a name that appears in between is `exists` and never overwritten.
        const aside = posix.join(parent, `.${posix.basename(real)}.ruimte-${crypto.randomUUID()}.tmp`);

        await fs.write(aside, bytes, { atomic: false, mode: payload.mode ?? 0o644 });
        try {
            await fs.rename(aside, real, { noReplace: true });
        } catch (e) {
            await fs.delete(aside).catch(() => undefined);
            throw e;
        }
    }

    const made = await fs.stat(real);

    return { size: payload.kind === 'file' ? made.size : 0, mtime: Math.round(made.mtimeMs) };
}

/* Where a project inside keeps what was deleted from it: its own private folder there, never the machine's trash. */
export function insideTrashOf(folder: string): string {
    return posix.join(folder, '.ruimte', 'private', 'trash');
}

/* Moves an entry into the project's trash inside, under a folder of its own so a name is never taken. */
async function trashInside(place: InsidePlace, real: string): Promise<void> {
    const holder = posix.join(insideTrashOf(place.folder), `${new Date().toISOString().replaceAll(':', '-')}-${crypto.randomUUID().slice(0, 8)}`);

    await place.fs.mkdir(holder, { recursive: true });
    await place.fs.rename(real, posix.join(holder, posix.basename(real)), { noReplace: true });
}

/* `fs.delete` inside: to the project's trash, never the project or worktree folder itself, `.git` or `.ruimte`. */
export async function planDeleteInside(place: InsidePlace, path: string): Promise<InsidePlan<void>> {
    const { real, exists } = await judgeChange(place, path, 'deleted', true);

    if (!exists) {
        throw new InsideFileError('not-found', 'That path is not there');
    }
    if ((await realRootsOf(place)).includes(real)) {
        throw new InsideFileError('project-root', 'A project folder is removed by closing the project, not from here');
    }

    return { run: () => guarded(() => trashInside(place, real)) };
}

/* `fs.rename` inside: never over a taken name, unless a file replaces a file and the old one goes to the project's trash. */
export async function planRenameInside(place: InsidePlace, path: string, to: string, options: { overwrite?: boolean } = {}): Promise<InsidePlan<void>> {
    const source = await judgeChange(place, path, 'moved', true);
    const target = await judgeChange(place, to, 'moved', true);

    if (!source.exists) {
        throw new InsideFileError('not-found', `${path} is not there`);
    }
    if ((await realRootsOf(place)).includes(source.real)) {
        throw new InsideFileError('project-root', 'A project folder is moved outside Ruimte, not from here');
    }
    if (source.real !== target.real && withinPosix(source.real, target.real)) {
        throw new InsideFileError('into-itself', `${path} cannot be moved into itself`);
    }
    if (source.real === target.real) {
        return { run: async () => undefined };
    }

    const { fs } = place;
    const takenTarget = async (): Promise<FsStat | null> => {
        const moving = await fs.lstat(source.real);
        const taken = await fs.lstat(target.real).catch(() => null);

        if (taken !== null && (options.overwrite !== true || taken.kind !== 'file' || moving.kind !== 'file')) {
            throw new InsideFileError('exists', `${to} is already there`);
        }

        return taken;
    };

    await guarded(takenTarget);

    return {
        run: () =>
            guarded(async () => {
                // Looked at again, since what was asked between the plan and this took its time.
                const taken = await takenTarget();

                await fs.mkdir(posix.dirname(target.real), { recursive: true });
                if (taken !== null) {
                    await trashInside(place, target.real);
                }
                await fs.rename(source.real, target.real, { noReplace: true });
            })
    };
}

/* `fs.locate` inside: the agent's folder first, then the project's; the path has to be inside the project. */
export async function locateInside(
    place: InsidePlace,
    payload: FsLocatePayload,
    list?: (folder: string) => Promise<readonly string[]>
): Promise<FsLocateResult> {
    const directory = payload.directory === true;
    const roots = await realRootsOf(place);
    const open = async (path: string): Promise<boolean> => {
        try {
            const real = await place.fs.realpath(path);

            rootIn(roots, real, path);

            return (await place.fs.stat(real)).kind === (directory ? 'directory' : 'file');
        } catch {
            return false;
        }
    };

    if (payload.path.startsWith('/')) {
        const path = insidePath(payload.path);

        return { matches: (await open(path)) ? [path] : [] };
    }

    const cwd = insidePath(payload.cwd);
    const folders = [cwd, ...(payload.folder === undefined ? [] : [insidePath(payload.folder)])];
    const matches: string[] = [];

    for (const folder of new Set(folders)) {
        const candidate = posix.resolve(folder, payload.path);

        if (await open(candidate)) {
            matches.push(candidate);
            if (folder === cwd) {
                return { matches };
            }
        }
    }
    if (matches.length > 0 || directory || list === undefined) {
        return { matches };
    }

    const wanted = posix.normalize(payload.path);

    if (wanted === '.' || wanted === '..' || wanted.startsWith('../')) {
        return { matches };
    }
    for (const folder of new Set(folders)) {
        const found = (await list(folder).catch(() => [] as string[]))
            .filter((listed) => listed === wanted || listed.endsWith(`/${wanted}`))
            .map((listed) => posix.join(folder, listed))
            .sort((a, b) => a.length - b.length || a.localeCompare(b));

        for (const path of found) {
            if (matches.length >= FS_LOCATE_MAX_MATCHES) {
                return { matches };
            }
            if (await open(path)) {
                matches.push(path);
            }
        }
    }

    return { matches };
}
