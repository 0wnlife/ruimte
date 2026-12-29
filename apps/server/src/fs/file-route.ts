import type { AccessOptions } from '../auth/access.ts';
import { bytesResponse, guardBytesRequest, parseByteRange, type RangeBody } from '../bytes/byte-route.ts';
import type { GuestFile } from '../bytes/read-bytes.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import { MachineHomeError, type MachineHome } from '../disk/machine-home.ts';
import { READ_CHUNK } from '../disk/project-fs.ts';
import { servedInside } from './inside-files.ts';
import { InsideError, type InsidePlaces } from './inside-place.ts';
import { readServedFile } from './read.ts';

export const FS_FILE_PATH = '/fs/file';

/*
 * Serve only authenticated image, video, sound, PDF and text bytes. Text comes here when it is past
 * what one frame on the socket carries. Ranges let a media element seek and a PDF reader fetch one page at a time.
 */
export async function handleFsFileRequest(
    request: Request,
    url: URL,
    remoteAddress: string,
    options: AccessOptions,
    machineHome: MachineHome,
    inside: Pick<InsidePlaces, 'placeOf' | 'ownPathOf'>
): Promise<Response> {
    const refused = await guardBytesRequest(request, remoteAddress, options);
    if (refused) {
        return refused;
    }
    const asked = url.searchParams.get('path');
    if (!asked) {
        return new Response('No path', { status: 400 });
    }
    const path = await inside.ownPathOf(asked);
    if (readInsideOnly(path) !== null) {
        return await serveInside(request, inside, path);
    }
    const refusal = await machineHome.refuse(path).catch((e: unknown) => {
        if (e instanceof MachineHomeError) {
            return e;
        }
        throw e;
    });
    if (refusal) {
        return new Response(refusal.message, { status: 403 });
    }
    const served = await readServedFile(path).catch(() => null);
    if (!served) {
        return new Response('Not a file this route serves', { status: 404 });
    }
    const range = parseByteRange(request.headers.get('range'), served.size);
    return bytesResponse({ mime: served.mime, size: served.size, body: served.bytes }, { inline: true, range });
}

/* A stream of a file inside, read a chunk at a time as the response is taken. */
function streamOf(served: GuestFile): RangeBody {
    return (start, end) => {
        let at = start;

        return new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                const piece = at > end ? null : await served.read(at, Math.min(READ_CHUNK, end - at + 1));

                if (piece === null || piece.length === 0) {
                    controller.close();

                    return;
                }
                at += piece.length;
                controller.enqueue(piece);
            }
        });
    };
}

/*
 * A file that exists only inside an environment, held to the folders of its project. The route has no client to ask
 * whether it holds the project, as it has none for a path of the machine; the access the socket is behind lets a request in.
 */
async function serveInside(request: Request, inside: Pick<InsidePlaces, 'placeOf'>, path: string): Promise<Response> {
    let served: GuestFile | null;

    try {
        const place = await inside.placeOf(path);

        served = place === null ? null : await servedInside(place, path);
    } catch (e) {
        if (e instanceof InsideError || e instanceof MachineHomeError) {
            return new Response(e.message, { status: e.code === 'environment-not-ready' ? 503 : 403 });
        }
        served = null;
    }

    if (served === null) {
        return new Response('Not a file this route serves', { status: 404 });
    }

    const range = parseByteRange(request.headers.get('range'), served.size);

    return bytesResponse({ mime: served.mime, size: served.size, body: streamOf(served) }, { inline: true, range });
}
