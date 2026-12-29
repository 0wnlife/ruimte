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
    shownPath,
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
import { bestEffort } from '../best-effort.ts';
import type { GuestFile } from '../bytes/read-bytes.ts';
import { isAbsent, isUnanswered, orAbsent, orUnread, orUnseen } from '../disk/fs-error.ts';
import { cacheKey } from '../disk/fs-place.ts';
import { moveToInsideTrash } from '../disk/inside-trash.ts';
import { languageOf } from '../disk/language-of.ts';
import { moveInside } from '../disk/move-inside.ts';
import { isInside } from '../disk/paths.ts';
import { toPosix } from '../disk/posix-path.ts';
import { readAll, type FsStat, type ProjectFs } from '../disk/project-fs.ts';
import { replaceInside } from '../disk/replace-inside.ts';
import { looksLikeSvg, sniffMime } from '../disk/sniff.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import { ignoredPaths } from '../git/ignore.ts';
import { holdsWorktree } from './inside-checkouts.ts';
import {
    insideFailure,
    insidePath,
    judgeChange,
    judgeFolder,
    judgeRead,
    mayRead,
    namesOpenBelow,
    readableRootsOf,
    realRootsOf,
    type InsidePlace
} from './inside-place.ts';
import { indexSource } from './line-index.ts';
import { ListError } from './list.ts';
import { looksBinary, ReadError, SERVED_TEXT_MIME, SNIFF_BYTES, UTF8_BOM } from './read.ts';
import { classifyEntry, isBuildOutput } from './visibility.ts';

/*
 * The file requests of a path that exists only inside an environment, under the same rules as on the machine
 * (`list.ts`, `read.ts`, `write.ts`, `create.ts`, `delete.ts`, `rename.ts`), through the project's `ProjectFs`. The jail
 * of its file guest is the outer guard; every request here also keeps to the project's own folder and worktrees.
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

    const parent = fs.path.dirname(dir);
    const here = await orUnseen(fs.stat(fs.path.join(dir, '.git')));
    const found = here !== null ? dir : parent === dir ? null : await repositoryOf(fs, parent, cache);

    cache.set(dir, found);

    return found;
}

/* `fs.list` inside: never below a link or what git ignores, and what git ignores hidden. */
export async function listInside(place: InsidePlace, path: string, options: { depth?: number; hidden?: boolean } = {}): Promise<FsListResult> {
    const { asked: root, real } = await judgeFolder(place, path);
    const isOpen = await namesOpenBelow(place, real);
    const { fs } = place;
    const depth = options.depth ?? 1;
    const includeHidden = options.hidden ?? false;
    const stats = await fs.stat(root).catch((e: unknown) => {
        throw listFailure(e);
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
    // Whether a folder deeper down is there but could not be read, so what it holds is not in the answer.
    let isPartial = false;

    for (let level = 0; level < depth && queue.length > 0 && !truncated; level++) {
        const levelEntries: FsEntry[] = [];
        const byRepository = new Map<string, FsEntry[]>();

        for (const dir of queue) {
            const repository = await guarded(() => repositoryOf(fs, dir, repositories));
            const listing = fs.list(dir, { depth: 1, limit: FS_LIST_MAX_ENTRIES - total + 1 });
            const listed = await (dir === root ? listing : orUnread(listing)).catch((e: unknown) => {
                throw listFailure(e);
            });

            if (listed === null || listed === 'unread') {
                isPartial ||= listed === 'unread';
                continue;
            }

            const read: FsEntry[] = [];

            truncated = listed.truncated;
            for (const entry of listed.entries) {
                const visibility = classifyEntry(entry.name, { inRepository: repository !== null });

                const entryPath = fs.path.join(dir, entry.name);

                if (visibility === 'never' || (visibility === 'shy' && !includeHidden) || !isOpen(fs.path.relative(root, entryPath))) {
                    continue;
                }
                read.push({
                    name: entry.name,
                    path: entryPath,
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

    return { path: root, entries, truncated: truncated || isPartial };
}

/* Why a folder could not be listed. An environment that did not answer says so itself, never that the folder is not there. */
function listFailure(e: unknown): unknown {
    if (isUnanswered(e)) {
        return e;
    }

    return isAbsent(e) ? new ListError('not-found', 'That folder is not there') : new ListError('not-readable', 'That folder cannot be read');
}

interface InsideFile {
    path: string;
    stat: FsStat;
    mime: string | null;
    bom: boolean;
}

/* A file and what its head says it is, as `inspect` on the machine; a link reads as the file it leads to. */
async function inspectInside(fs: ProjectFs, path: string): Promise<InsideFile> {
    const entry = await orAbsent(fs.lstat(path));
    const stat = entry?.kind === 'symlink' ? await orAbsent(fs.stat(path)) : entry;

    if (stat === null) {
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

        const bytes = await readAll(place.fs, asked, FS_READ_MAX_TEXT_BYTES);
        let text: string;

        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
            return { kind: 'binary', mime: 'application/octet-stream', size: file.stat.size, mtime };
        }

        return { kind: 'text', text, encoding: 'utf-8', size: file.stat.size, mtime, language: languageOf(place.fs.path.basename(asked)) };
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
    const { real, exists } = await judgeChange(place, payload.path, 'read', false);

    if (!exists) {
        throw new CodedError('not-found', `${shownPath(payload.path)} is not there`);
    }

    return guarded(async () => {
        const versionNow = async (): Promise<{ size: number; version: string }> => {
            const { kind, size, mtimeMs } = await place.fs.stat(real);

            if (kind !== 'file') {
                throw new CodedError('not-a-file', `${shownPath(payload.path)} is not a file`);
            }

            return { size, version: `${mtimeMs}-${size}` };
        };
        const { size, version } = await versionNow();

        if (size > BYTES_READ_MAX_BYTES) {
            throw new CodedError('too-large', `${shownPath(payload.path)} is larger than ${BYTES_READ_MAX_BYTES} bytes`);
        }
        if (payload.version !== undefined && payload.version !== version) {
            throw new CodedError('conflict', `${shownPath(payload.path)} changed while it was read`);
        }
        if (payload.offset > size) {
            throw new CodedError('bad-offset', `Offset ${payload.offset} is past the end of a file of ${size} bytes`);
        }

        const bytes = new Uint8Array(Math.min(payload.length, size - payload.offset));
        let filled = 0;

        while (filled < bytes.byteLength) {
            const piece = await place.fs.read(real, { offset: payload.offset + filled, length: bytes.byteLength - filled });

            if (piece.byteLength === 0) {
                throw new CodedError('conflict', `${shownPath(payload.path)} changed while it was read`);
            }

            bytes.set(piece, filled);
            filled += piece.byteLength;
        }

        // The guest opens the file anew for every piece, so one written in between shows only here.
        if ((await versionNow()).version !== version) {
            throw new CodedError('conflict', `${shownPath(payload.path)} changed while it was read`);
        }

        return { mime: Bun.file(real).type || 'application/octet-stream', size, version, offset: payload.offset, bytes };
    });
}

/* The same file as bytes for `bytes.read` and `GET /fs/file`: media, a PDF, a model or text, else null. */
export async function servedInside(place: InsidePlace, path: string): Promise<GuestFile | null> {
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
        saves.run(cacheKey(fs.place, real), async () => {
            const entry = await orAbsent(fs.lstat(real));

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
    const taken = await orAbsent(fs.lstat(real));

    if (taken !== null && !(payload.overwrite === true && payload.kind === 'file' && taken.kind === 'file')) {
        throw new InsideFileError('exists', `${shownPath(payload.path)} is already there`);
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
    const parent = fs.path.dirname(real);

    await fs.mkdir(parent, { recursive: true });
    if (bytes === null) {
        await fs.mkdir(real, { recursive: false });
    } else if (replacing) {
        await fs.write(real, bytes, { atomic: true, ...(payload.mode === undefined ? {} : { mode: payload.mode }) });
    } else {
        // Written aside and moved in without replacing, so a name that appears in between is `exists` and never overwritten.
        const aside = fs.path.join(parent, `.${fs.path.basename(real)}.ruimte-${crypto.randomUUID()}.tmp`);

        try {
            await fs.write(aside, bytes, { atomic: false, mode: payload.mode ?? 0o644 });
            await fs.rename(aside, real, { noReplace: true });
        } catch (e) {
            await bestEffort('file written aside inside an environment', fs.delete(aside));
            throw e;
        }
    }

    const made = await fs.stat(real);

    return { size: payload.kind === 'file' ? made.size : 0, mtime: Math.round(made.mtimeMs) };
}

/* `fs.delete` inside: to the trash of the root it lies in, never the project or worktree folder itself, `.git` or `.ruimte`. */
export async function planDeleteInside(place: InsidePlace, path: string): Promise<InsidePlan<void>> {
    const { real, root, exists } = await judgeChange(place, path, 'deleted', true);

    if (!exists) {
        throw new InsideFileError('not-found', 'That path is not there');
    }
    if (root === real || (await realRootsOf(place)).includes(real)) {
        throw new InsideFileError('project-root', 'A project folder is removed by closing the project, not from here');
    }
    if (await guarded(() => holdsWorktree(place.fs, root, real))) {
        throw new InsideFileError('project-root', `${shownPath(path)} is or holds a worktree, which is removed from the list of worktrees, not from here`);
    }

    return { run: () => guarded(() => moveToInsideTrash(place.fs, root, real)) };
}

/* `fs.rename` inside: never over a taken name, unless a file replaces a file and the old one goes to the trash of its root. */
export async function planRenameInside(place: InsidePlace, path: string, to: string, options: { overwrite?: boolean } = {}): Promise<InsidePlan<void>> {
    const source = await judgeChange(place, path, 'moved', true);
    const target = await judgeChange(place, to, 'moved', true);

    if (!source.exists) {
        throw new InsideFileError('not-found', `${shownPath(path)} is not there`);
    }
    if (source.root === source.real || (await realRootsOf(place)).includes(source.real)) {
        throw new InsideFileError('project-root', 'A project folder is moved outside Ruimte, not from here');
    }
    if (await guarded(() => holdsWorktree(place.fs, source.root, source.real))) {
        throw new InsideFileError('project-root', `${shownPath(path)} is or holds a worktree, which git finds at the place it has`);
    }
    if (source.real !== target.real && isInside(place.fs.path, source.real, target.real)) {
        throw new InsideFileError('into-itself', `${shownPath(path)} cannot be moved into itself`);
    }
    if (source.real === target.real) {
        return { run: async () => undefined };
    }

    const { fs } = place;
    const takenTarget = async (): Promise<FsStat | null> => {
        const moving = await fs.lstat(source.real);
        const taken = await orAbsent(fs.lstat(target.real));

        if (taken !== null && (options.overwrite !== true || taken.kind !== 'file' || moving.kind !== 'file')) {
            throw new InsideFileError('exists', `${shownPath(to)} is already there`);
        }

        return taken;
    };

    await guarded(takenTarget);

    return {
        run: () =>
            guarded(async () => {
                // Looked at again, since what was asked between the plan and this took its time.
                const taken = await takenTarget();

                await fs.mkdir(fs.path.dirname(target.real), { recursive: true });
                await (taken === null ? moveInside(fs, source.real, target.real) : replaceInside(fs, target.root, source.real, target.real));
            })
    };
}

/* `fs.locate` inside: the agent's folder first, then the project's; the path has to be inside the project. */
export async function locateInside(
    place: InsidePlace,
    payload: FsLocatePayload,
    list?: (folder: string) => Promise<readonly string[]>
): Promise<FsLocateResult> {
    const { fs } = place;
    const directory = payload.directory === true;
    const roots = await readableRootsOf(place);
    const open = async (path: string): Promise<boolean> => {
        const stat = (await mayRead(place, roots, path)) ? await orUnseen(fs.stat(path)) : null;

        return stat?.kind === (directory ? 'directory' : 'file');
    };

    if (payload.path.startsWith('/') || fs.path.isAbsolute(payload.path)) {
        // Whoever works in there writes the path it sees, which is not how it goes by here.
        for (const path of new Set([payload.path, fs.fromProgram(payload.path)])) {
            if (await open(path)) {
                return { matches: [insidePath(place, path)] };
            }
        }

        return { matches: [] };
    }

    const cwd = insidePath(place, payload.cwd);
    const folders = [cwd, ...(payload.folder === undefined ? [] : [insidePath(place, payload.folder)])];
    const matches: string[] = [];

    for (const folder of new Set(folders)) {
        const candidate = fs.path.resolve(folder, payload.path);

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

    const wanted = toPosix(fs.path.normalize(payload.path));

    if (wanted === '.' || wanted === '..' || wanted.startsWith('../')) {
        return { matches };
    }
    for (const folder of new Set(folders)) {
        const found = (await list(folder))
            .filter((listed) => listed === wanted || listed.endsWith(`/${wanted}`))
            .map((listed) => fs.path.join(folder, listed))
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
