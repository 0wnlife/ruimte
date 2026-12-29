import { posix } from 'node:path';
import { bestEffort } from '../best-effort.ts';
import { ArchiveError } from '../disk/archive-limits.ts';
import { collect } from '../disk/archive-streams.ts';
import { ProjectFsError } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { insideFailure, judgeChange, judgeRead, type InsidePlace } from '../fs/inside-place.ts';
import { openArchive } from './archive.ts';
import { extractOnto, tooLarge, type ExtractRequest, type ExtractTarget, type PlannedExtract } from './extract.ts';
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

function isCode(e: unknown, code: ProjectFsError['code']): boolean {
    return e instanceof ProjectFsError && e.code === code;
}

/*
 * A project's file guest. A file lands under a temporary name and one rename that never replaces, so a file that appeared
 * in between is refused rather than written over, and no reader sees half of one.
 */
function guestTarget(fs: ProjectFs): ExtractTarget {
    return {
        paths: posix,
        kindOf: async (path) => {
            try {
                return (await fs.lstat(path)).kind;
            } catch (e) {
                if (isCode(e, 'not-found') || isCode(e, 'not-a-directory')) {
                    return null;
                }
                throw e;
            }
        },
        makeFolder: async (path, above) => {
            await fs.mkdir(path, { recursive: above }).catch((e: unknown) => {
                if (above || !isCode(e, 'exists')) {
                    throw e;
                }
            });
        },
        writeNew: async (path, entry, mode, maxBytes) => {
            const ceiling = Math.min(maxBytes, ARCHIVE_INSIDE_FILE_MAX_BYTES);
            const bytes = await collect(entry.chunks(), ceiling, () =>
                ceiling === maxBytes
                    ? tooLarge()
                    : new ArchiveError('too-large', `${entry.path ?? entry.raw} is larger than a file this machine unpacks inside an environment`)
            );
            const temporary = posix.join(posix.dirname(path), `.${posix.basename(path)}.ruimte-extract-${crypto.randomUUID()}`);

            try {
                await fs.write(temporary, bytes, { atomic: false, mode });
                await fs.rename(temporary, path, { noReplace: true });
            } catch (e) {
                await bestEffort('extract temporary file', fs.delete(temporary));
                throw isCode(e, 'exists') ? new ArchiveError('exists', `${path} is already there`) : e;
            }

            return bytes.length;
        }
    };
}

/*
 * `planExtract` for a project that lives inside an environment: the archive is read and its entries written through the
 * project's file guest, never on the machine. `to` and the archive are judged against the project's folder and worktrees
 * past every link.
 */
export async function planExtractInside(request: ExtractRequest, place: InsidePlace): Promise<PlannedExtract> {
    return guarded(async () => {
        const archivePath = await judgeRead(place, request.path);
        const { real: realTo, root } = await judgeChange(place, request.to, 'written', false);
        const archive = await openArchive(fsArchive(place.fs, archivePath));
        const plan = await extractOnto(guestTarget(place.fs), { archive, entries: request.entries, to: posix.resolve(request.to), realTo, root });

        return { to: plan.to, run: () => guarded(plan.run) };
    });
}
