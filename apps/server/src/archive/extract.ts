import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import machinePaths, { isAbsolute, join, resolve } from 'node:path';
import { CodedError } from '@adecore/agents';
import { hasErrorCode } from '@adecore/utils/errors';
import { ARCHIVE_SKIPPED_MAX, type ArchiveExtractResult, type ArchiveSkipped } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ARCHIVE_EXTRACT_MAX_BYTES, ArchiveError } from '../disk/archive-limits.ts';
import { kindOfStats } from '../disk/host-fs.ts';
import type { PathFlavor } from '../disk/path-flavor.ts';
import type { FsKind } from '../disk/project-fs.ts';
import { writeWhole } from '../disk/write-whole.ts';
import { deepestExisting } from '../fs/create.ts';
import { assertOpenGround, realRoots, rootOf, stateRefusal, type WriteBoundary } from '../fs/write.ts';
import { openArchive, walkArchive, type ArchiveFile, type WalkedEntry } from './archive.ts';
import { safeEntryPath, selects } from './entry-path.ts';

export interface ExtractRequest {
    path: string;
    /* Absent, the whole archive. */
    entries?: readonly string[];
    to: string;
}

export function tooLarge(): ArchiveError {
    return new ArchiveError('too-large', `An extract writes at most ${ARCHIVE_EXTRACT_MAX_BYTES / 1024 / 1024 / 1024} GiB, and this one unpacks to more`);
}

type Placement = { write: string } | { skip: string };

/* The entries a request names, each as an archive may name one; absent, the whole archive. */
function selectionOf(entries: readonly string[] | undefined): string[] | undefined {
    return entries?.map((entry) => {
        const safe = safeEntryPath(entry);
        if (safe === null) {
            throw new ArchiveError('bad-path', `${entry} is not a name an entry of an archive can have`);
        }
        return safe;
    });
}

/* Where an entry goes, or why it does not; null for one the request did not ask for. */
type Placer = (entry: WalkedEntry) => Placement | null;

/* A skipped entry counted, and named while the answer has room. */
function noteSkip(result: ArchiveExtractResult, entry: WalkedEntry, reason: string): void {
    result.skippedTotal++;
    if (result.skipped.length < ARCHIVE_SKIPPED_MAX) {
        result.skipped.push({ path: entry.path ?? entry.raw, reason } satisfies ArchiveSkipped);
    }
}

/* `destinationOf` answers the place of a safe path, or null for a closed one. */
function placerOf(selection: readonly string[] | undefined, destinationOf: (path: string) => string | null): Placer {
    const placed = new Set<string>();

    // Called once per entry in the archive's order, so the first of two with one path is the one written.
    return (entry) => {
        if (entry.kind === 'other') {
            return null;
        }
        if (entry.path === null) {
            return selection === undefined ? { skip: 'unsafe-name' } : null;
        }
        const path = entry.path;
        if (selection !== undefined && !selection.some((selected) => selects(selected, path))) {
            return null;
        }
        if (placed.has(path)) {
            return { skip: 'duplicate' };
        }
        placed.add(path);
        if (entry.kind === 'symlink' || entry.kind === 'hardlink') {
            return { skip: 'link' };
        }
        if (!entry.readable) {
            return { skip: 'unreadable' };
        }
        const destination = destinationOf(path);
        return destination === null ? { skip: 'closed' } : { write: destination };
    };
}

/* What an extract asks of the disk it writes on: the machine's, or a project's inside an environment. */
export interface ExtractTarget {
    paths: PathFlavor;
    /* What is at a path, never following a link; null when nothing is. */
    kindOf(path: string): Promise<FsKind | null>;
    /* Makes one folder, where anything there already is left for the caller to judge, or with `above` the missing ones over it as well. */
    makeFolder(path: string, above: boolean): Promise<void>;
    /*
     * Writes a file that is not there yet and answers its bytes, at most `maxBytes`. A taken name is `exists` and never
     * written over, and a write that fails leaves nothing behind.
     */
    writeNew(path: string, entry: WalkedEntry, mode: number, maxBytes: number): Promise<number>;
}

/* An extract whose destination was judged: `to` as the person named it, `realTo` past every link, inside the project folder or worktree `root`. */
interface ExtractPlan {
    archive: ArchiveFile;
    entries: readonly string[] | undefined;
    to: string;
    realTo: string;
    root: string;
}

export interface PlannedExtract {
    to: string;
    run(): Promise<ArchiveExtractResult>;
}

/*
 * Unpacks into a folder whose place was judged before. `.git` and `.ruimte` stay closed at any level, and a file already
 * there is refused as `exists` before a byte is written. Links of either kind are never made, only reported as skipped.
 * Every folder an entry lands in is made one level at a time and has to be a plain folder once it exists, so nothing an
 * archive or a race puts in the way carries a write out of `to`.
 */
export async function extractOnto(target: ExtractTarget, { archive, entries, to, realTo, root }: ExtractPlan): Promise<PlannedExtract> {
    const { paths } = target;
    const there = await target.kindOf(realTo);

    if (there !== null && there !== 'directory') {
        throw new ArchiveError('not-a-directory', `${to} is already there and is not a folder`);
    }

    const selection = selectionOf(entries);
    const newPlacer = (): Placer =>
        placerOf(selection, (path) => {
            const destination = paths.join(realTo, ...path.split('/'));

            return stateRefusal(paths.relative(root, destination).split(paths.sep), destination, 'written') === null ? destination : null;
        });

    // Only a folder that is there can hold a file of the same name, so a new one needs no look first.
    if (there !== null) {
        const place = newPlacer();

        await walkArchive(archive, { maxBytes: ARCHIVE_EXTRACT_MAX_BYTES, tooLarge }, async (entry) => {
            const placement = place(entry);

            if (placement === null || !('write' in placement)) {
                return;
            }

            const taken = await target.kindOf(placement.write);

            if (taken !== null && (entry.kind === 'file' || taken !== 'directory')) {
                throw new ArchiveError('exists', `${placement.write} is already there`);
            }
        });
    }

    return {
        to,
        run: async () => {
            const place = newPlacer();
            const result: ArchiveExtractResult = { to, files: 0, directories: 0, bytes: 0, skipped: [], skippedTotal: 0 };
            const made = new Set<string>();
            let matched = false;

            const folder = async (path: string): Promise<void> => {
                if (made.has(path)) {
                    return;
                }
                if (path === realTo) {
                    await target.makeFolder(path, true);
                    made.add(path);
                    return;
                }
                await folder(paths.dirname(path));
                await target.makeFolder(path, false);

                const kind = await target.kindOf(path);

                if (kind === 'symlink') {
                    throw new ArchiveError('outside-project', `${path} is a link, and an extract never follows one out of its folder`);
                }
                if (kind !== 'directory') {
                    throw new ArchiveError('exists', `${path} is already there and is not a folder`);
                }
                made.add(path);
            };

            await walkArchive(archive, { maxBytes: ARCHIVE_EXTRACT_MAX_BYTES, tooLarge }, async (entry) => {
                const placement = place(entry);

                if (placement === null) {
                    return;
                }
                matched = true;
                if ('skip' in placement) {
                    noteSkip(result, entry, placement.skip);
                    return;
                }
                if (entry.kind === 'directory') {
                    await folder(placement.write);
                    result.directories++;
                    return;
                }
                await folder(paths.dirname(placement.write));

                const mode = ((entry.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644;

                result.bytes += await target.writeNew(placement.write, entry, mode, ARCHIVE_EXTRACT_MAX_BYTES - result.bytes);
                result.files++;
            });
            if (selection !== undefined && !matched) {
                throw new ArchiveError('entry-not-found', 'None of those entries is in this archive');
            }
            await folder(realTo);

            return result;
        }
    };
}

/* The machine's own disk. Every file is made with `O_EXCL`, so a name that appears in between is refused. */
const machineTarget: ExtractTarget = {
    paths: machinePaths,
    kindOf: async (path) => {
        const entry = await lstat(path).catch(() => null);

        return entry === null ? null : kindOfStats(entry);
    },
    makeFolder: async (path, above) => {
        await mkdir(path, { recursive: above }).catch((e: unknown) => {
            if (above || !hasErrorCode(e, 'EEXIST')) {
                throw e;
            }
        });
    },
    writeNew: async (path, entry, mode, maxBytes) => {
        const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode).catch((e: unknown) => {
            if (hasErrorCode(e, 'EEXIST')) {
                throw new ArchiveError('exists', `${path} is already there`);
            }
            throw e;
        });
        let bytes = 0;

        try {
            for await (const chunk of entry.chunks()) {
                bytes += chunk.length;
                if (bytes > maxBytes) {
                    throw tooLarge();
                }
                await writeWhole(handle, chunk);
            }
            if (entry.mtime !== null) {
                await handle.utimes(new Date(), new Date(entry.mtime));
            }
        } catch (e) {
            await handle.close();
            // Half a file is worse than none: what was written whole before it stays.
            await bestEffort('unlink', unlink(path));
            throw e;
        }
        await handle.close();

        return bytes;
    }
};

/*
 * Unpacks into a folder of an open project on the machine. Where everything lands is judged on real paths before a byte
 * is written: `to` has to be inside a project or one of its worktrees.
 */
export async function planExtract(request: ExtractRequest, boundary: WriteBoundary): Promise<PlannedExtract> {
    if (!isAbsolute(request.to) || request.to.includes('\0')) {
        throw new ArchiveError('bad-path', 'The folder to extract into must be an absolute path');
    }

    const to = resolve(request.to);
    const named = await lstat(to).catch(() => null);

    if (named !== null && !named.isDirectory()) {
        throw new ArchiveError('not-a-directory', `${to} is already there and is not a folder`);
    }

    const { base, missing } = await deepestExisting(to);
    const realTo = join(base, ...missing);
    const roots = await realRoots(boundary);
    let root: string;

    try {
        root = rootOf(roots, realTo, to);
        assertOpenGround(root, realTo, to, 'written');
    } catch (e) {
        throw e instanceof CodedError ? new ArchiveError(e.code, e.message) : e;
    }

    return extractOnto(machineTarget, { archive: await openArchive(request.path), entries: request.entries, to, realTo, root });
}
