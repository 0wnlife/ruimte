import { open } from 'node:fs/promises';
import { CodedError } from '@adecore/agents';
import { FS_SCAN_MAX_BYTES, type FsLineIndexPayload, type FsLineIndexResult } from '@ruimte/contracts';

type LineIndexErrorCode = 'changed';

class LineIndexError extends CodedError<LineIndexErrorCode> {}

const LINE_BREAK = 0x0a;

// Read and counted between two turns of the event loop, so a scan never holds up a terminal for longer than about a millisecond.
const PIECE_BYTES = 1024 * 1024;

const CHECK_BYTES = 4096;

/* A file as a scan reads it: on the machine through its handle, inside an environment through the project's file system. */
export interface ScanSource {
    readonly size: number;
    /* At most `length` bytes from `offset`, fewer only at the end of the file or of what one read gives. */
    read(offset: number, length: number): Promise<Uint8Array>;
}

/* What stands right before `offset`. A log that only grew still has it there; a file written anew almost never does. */
async function checkOf(source: ScanSource, offset: number): Promise<string> {
    const start = Math.max(0, offset - CHECK_BYTES);

    return Bun.hash(await source.read(start, offset - start)).toString(16);
}

export async function indexLines(payload: FsLineIndexPayload, scanBytes = FS_SCAN_MAX_BYTES): Promise<FsLineIndexResult> {
    const handle = await open(payload.path, 'r');

    try {
        const { size } = await handle.stat();
        // One buffer for the whole scan, which each read hands out before the next one fills it again.
        const buffer = Buffer.allocUnsafe(PIECE_BYTES);

        return await indexSource(
            {
                size,
                read: async (offset, length) => {
                    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, length), offset);

                    return buffer.subarray(0, bytesRead);
                }
            },
            payload,
            scanBytes
        );
    } finally {
        await handle.close();
    }
}

export async function indexSource(source: ScanSource, payload: FsLineIndexPayload, scanBytes = FS_SCAN_MAX_BYTES): Promise<FsLineIndexResult> {
    const { size } = source;

    if (payload.offset > size || (payload.check !== undefined && payload.check !== (await checkOf(source, payload.offset)))) {
        throw new LineIndexError('changed', 'That file changed');
    }

    const end = Math.min(size, payload.offset + scanBytes);
    const offsets: number[] = [];
    const lines: number[] = [];
    let { mark, offset } = payload;
    let breaks = 0;

    while (offset < end) {
        const piece = await source.read(offset, Math.min(PIECE_BYTES, end - offset));

        if (piece.byteLength === 0) {
            throw new LineIndexError('changed', 'That file changed');
        }

        for (let i = 0; i < piece.byteLength; i += 1) {
            if (piece[i] !== LINE_BREAK) {
                continue;
            }

            breaks += 1;

            const start = offset + i + 1;

            if (start - mark >= payload.stride) {
                offsets.push(start);
                lines.push(breaks);
                mark = start;
            }
        }

        offset += piece.byteLength;
    }

    return { size, next: offset, breaks, offsets, lines, check: await checkOf(source, offset) };
}
