import type { ArchiveSource } from '../disk/archive-source.ts';
import { diskChunks, withFile } from '../disk/archive-streams.ts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { MACHINE_PLACE } from '../disk/fs-place.ts';
import { READ_CHUNK, type ProjectFs } from '../disk/project-fs.ts';
import { sniffMime } from '../disk/sniff.ts';
import { inspect, ReadError, SNIFF_BYTES } from '../fs/read.ts';

/* A file on the machine's own disk, read as it always was. */
export function hostArchive(path: string): ArchiveSource {
    return {
        place: MACHINE_PLACE,
        path,
        inspect: async () => {
            const { file, mime } = await inspect(path);
            return { path: file.path, size: file.size, mtime: file.mtime, mime };
        },
        withFile: (work) => withFile(path, work),
        bytes: () => diskChunks(path)
    };
}

/*
 * A file through a `ProjectFs`, a guest call per megabyte at most. `path` was judged by the caller; a link reads as
 * the file it leads to, as `inspect` reads one on the machine.
 */
export function fsArchive(fs: ProjectFs, path: string): ArchiveSource {
    const sizeOf = async (): Promise<number> => (await fs.stat(path)).size;
    const readAt = async (offset: number, length: number): Promise<Uint8Array> => {
        const parts: Uint8Array[] = [];
        let filled = 0;
        while (filled < length) {
            const piece = await fs.read(path, { offset: offset + filled, length: Math.min(READ_CHUNK, length - filled) });
            if (piece.length === 0) {
                break;
            }
            parts.push(piece);
            filled += piece.length;
        }
        return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    };

    return {
        place: fs.place,
        path,
        inspect: async () => {
            const stat = await fs.stat(path).catch((e: unknown) => {
                if (e instanceof ProjectFsError && e.code === 'not-found') {
                    throw new ReadError('not-found', 'That file is not there');
                }
                throw e;
            });
            if (stat.kind !== 'file') {
                throw new ReadError('not-a-file', 'That path is not a file');
            }
            const head = await fs.read(path, { offset: 0, length: SNIFF_BYTES });
            return { path, size: stat.size, mtime: Math.round(stat.mtimeMs), mime: sniffMime(head, stat.size) };
        },
        withFile: async (work) => {
            const size = await sizeOf();
            return work({ size, read: (offset, length) => readAt(offset, Math.max(0, Math.min(length, size - offset))) });
        },
        bytes: async function* () {
            for (let offset = 0; ;) {
                const piece = await fs.read(path, { offset, length: READ_CHUNK });
                if (piece.length === 0) {
                    return;
                }
                offset += piece.length;
                yield piece;
                if (piece.length < READ_CHUNK) {
                    return;
                }
            }
        }
    };
}
