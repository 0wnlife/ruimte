import { posix } from 'node:path';
import type { ArchiveExtractResult } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ARCHIVE_EXTRACT_MAX_BYTES, ArchiveError } from '../disk/archive-limits.ts';
import { collect } from '../disk/archive-streams.ts';
import { ProjectFsError } from '../disk/project-fs.ts';
import { insideFailure, judgeChange, judgeRead, type InsidePlace } from '../fs/inside-place.ts';
import { stateRefusal } from '../fs/write.ts';
import { openArchive, walkArchive, type WalkedEntry } from './archive.ts';
import { noteSkip, placerOf, selectionOf, tooLarge, type ExtractRequest } from './extract.ts';
import { fsArchive } from './source.ts';

/*
 * What one file of an archive unpacked inside an environment may weigh: the port writes a file whole, so each is held
 * in memory on the machine on its way in, and this keeps one archive from filling it.
 */
export const ARCHIVE_INSIDE_FILE_MAX_BYTES = 512 * 1024 * 1024;

/* A failure of the guest in the words of the request, with its code where the port has one. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (e) {
        throw insideFailure(e);
    }
}

/*
 * `planExtract` for a project that lives inside an environment: the archive is read and its entries written through
 * the project's file guest, never on the machine, under the same rules. `to` and the archive are judged against the
 * project's folder and worktrees past every link, `.git` and `.ruimte` stay closed at any level, a file already there
 * is refused as `exists` before a byte is written, and links are never made. A file lands under a temporary name and
 * one rename that never replaces, so a file that appeared in between is refused rather than written over, and no
 * reader sees half of one.
 */
export async function planExtractInside(request: ExtractRequest, place: InsidePlace): Promise<{ to: string; run(): Promise<ArchiveExtractResult> }> {
    const { fs } = place;
    const archivePath = await guarded(() => judgeRead(place, request.path));
    const { real: realTo, root, exists } = await guarded(() => judgeChange(place, request.to, 'written', false));
    const target = posix.resolve(request.to);
    const there = exists ? await guarded(() => fs.stat(realTo)) : null;

    if (there !== null && there.kind !== 'directory') {
        throw new ArchiveError('not-a-directory', `${target} is already there and is not a folder`);
    }

    const selection = selectionOf(request.entries);
    const archive = await guarded(() => openArchive(fsArchive(fs, archivePath)));
    const placer = placerOf(selection, (path) => {
        const destination = posix.join(realTo, ...path.split('/'));
        return stateRefusal(posix.relative(root, destination).split('/'), destination, 'written') === null ? destination : null;
    });

    if (there !== null) {
        await walkArchive(archive, { maxBytes: ARCHIVE_EXTRACT_MAX_BYTES, tooLarge }, async (entry) => {
            const placement = placer(entry);
            if (placement === null || !('write' in placement)) {
                return;
            }
            const taken = await fs.lstat(placement.write).catch(() => null);
            if (taken !== null && (entry.kind === 'file' || taken.kind !== 'directory')) {
                throw new ArchiveError('exists', `${placement.write} is already there`);
            }
        });
        placer.placed.clear();
    }

    return {
        to: target,
        run: () =>
            guarded(async () => {
                const result: ArchiveExtractResult = { to: target, files: 0, directories: 0, bytes: 0, skipped: [], skippedTotal: 0 };
                const made = new Set<string>();
                let matched = false;

                /* Makes the folder one level at a time from `to` down, and refuses a level that is a link rather than follow it. */
                const folder = async (path: string): Promise<void> => {
                    if (made.has(path)) {
                        return;
                    }
                    if (path === realTo) {
                        await fs.mkdir(realTo, { recursive: true });
                        made.add(path);
                        return;
                    }
                    await folder(posix.dirname(path));
                    await fs.mkdir(path, { recursive: false }).catch((e: unknown) => {
                        if (!(e instanceof ProjectFsError && e.code === 'exists')) {
                            throw e;
                        }
                    });
                    const entry = await fs.lstat(path);
                    if (entry.kind === 'symlink') {
                        throw new ArchiveError('outside-project', `${path} is a link, and an extract never follows one out of its folder`);
                    }
                    if (entry.kind !== 'directory') {
                        throw new ArchiveError('exists', `${path} is already there and is not a folder`);
                    }
                    made.add(path);
                };

                const writeFile = async (entry: WalkedEntry, destination: string): Promise<void> => {
                    await folder(posix.dirname(destination));
                    const mode = ((entry.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644;
                    const left = ARCHIVE_EXTRACT_MAX_BYTES - result.bytes;
                    const ceiling = Math.min(left, ARCHIVE_INSIDE_FILE_MAX_BYTES);
                    const bytes = await collect(entry.chunks(), ceiling, () =>
                        ceiling === left
                            ? tooLarge()
                            : new ArchiveError('too-large', `${entry.path ?? entry.raw} is larger than a file this machine unpacks inside an environment`)
                    );
                    result.bytes += bytes.length;
                    const temporary = posix.join(posix.dirname(destination), `.${posix.basename(destination)}.ruimte-extract-${crypto.randomUUID()}`);
                    await fs.write(temporary, bytes, { atomic: false, mode });
                    try {
                        await fs.rename(temporary, destination, { noReplace: true });
                    } catch (e) {
                        await bestEffort('extract temporary file', fs.delete(temporary));
                        if (e instanceof ProjectFsError && e.code === 'exists') {
                            throw new ArchiveError('exists', `${destination} is already there`);
                        }
                        throw e;
                    }
                };

                await walkArchive(archive, { maxBytes: ARCHIVE_EXTRACT_MAX_BYTES, tooLarge }, async (entry) => {
                    const placement = placer(entry);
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
                    await writeFile(entry, placement.write);
                    result.files++;
                });
                if (selection !== undefined && !matched) {
                    throw new ArchiveError('entry-not-found', 'None of those entries is in this archive');
                }
                await folder(realTo);
                return result;
            })
    };
}
