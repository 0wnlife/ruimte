import { createGunzip } from 'node:zlib';
import type { InflateMeter } from './archive-limits.ts';
import type { ArchiveSource } from './archive-source.ts';
import { counted, diskChunks, inflated } from './archive-streams.ts';

/* Format: RFC 1952, section 2.3. */

const FLAG_EXTRA = 0x04;
const FLAG_NAME = 0x08;

// The format names the name field ISO 8859-1.
const LATIN1 = new TextDecoder('latin1');

interface GzipHeader {
    /* The name of the file it was made from, when the header keeps one. */
    name: string | null;
    mtime: number | null;
}

/* What the member header at the start of the file says, or null when it is not one. */
export function parseGzipHeader(bytes: Uint8Array): GzipHeader | null {
    if (bytes.length < 10 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8) {
        return null;
    }
    const flags = bytes[3]!;
    const seconds = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0, true);
    let at = 10;
    if ((flags & FLAG_EXTRA) !== 0) {
        if (at + 2 > bytes.length) {
            return { name: null, mtime: null };
        }
        at += 2 + (bytes[at]! | (bytes[at + 1]! << 8));
    }
    let name: string | null = null;
    if ((flags & FLAG_NAME) !== 0) {
        const end = bytes.indexOf(0, at);
        if (end > at) {
            name = LATIN1.decode(bytes.subarray(at, end));
        }
    }
    return { name, mtime: seconds === 0 ? null : seconds * 1000 };
}

/* What a gzip is read from: a file by its path on the machine, or a source that says how its bytes come. */
type GzipSource = string | Pick<ArchiveSource, 'bytes'>;

/* The file's bytes from the start, counted into the meter as they are read. */
async function* fileBytes(source: GzipSource, meter: InflateMeter): AsyncGenerator<Uint8Array> {
    for await (const chunk of typeof source === 'string' ? diskChunks(source) : source.bytes()) {
        meter.take(chunk.length);
        yield chunk;
    }
}

/* The file as it unpacks, every member after the other, under the meter's ceiling and ratio. */
export function gunzipChunks(source: GzipSource, meter: InflateMeter): AsyncGenerator<Uint8Array> {
    return inflated(fileBytes(source, meter), createGunzip(), meter);
}

/* The file as it is, for a tar that is not compressed; the meter only counts. */
export function plainChunks(source: GzipSource, meter: InflateMeter): AsyncGenerator<Uint8Array> {
    return counted(fileBytes(source, meter), meter);
}
