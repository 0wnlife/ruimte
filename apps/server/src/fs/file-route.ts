import { CodedError } from '@adecore/agents';
import type { AccessOptions } from '../auth/access.ts';
import { bytesResponse, guardBytesRequest, parseByteRange, type RangeBody } from '../bytes/byte-route.ts';
import { MachineHomeError, type MachineHome } from '../disk/machine-home.ts';
import { READ_CHUNK } from '../disk/project-fs.ts';
import { servedInside, type ServedInside } from './inside-files.ts';
import type { InsidePlaces } from './inside-place.ts';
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
    inside: Pick<InsidePlaces, 'placeOf'>
): Promise<Response> {
    const refused = await guardBytesRequest(request, remoteAddress, options);
    if (refused) {
        return refused;
    }
    const path = url.searchParams.get('path');
    if (!path) {
        return new Response('No path', { status: 400 });
    }
    const projectId = url.searchParams.get('projectId');
    if (projectId !== null) {
        return serveInside(request, inside, projectId, path);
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

/* A stream of a file inside, read a chunk at a time through its file guest as the response is taken. */
function streamOf(served: ServedInside): RangeBody {
    return (start, end) => {
        let at = start;
        return new ReadableStream<Uint8Array>({
            pull: async (controller) => {
                if (at > end) {
                    controller.close();
                    return;
                }
                const piece = await served.read(at, Math.min(READ_CHUNK, end - at + 1));
                if (piece.length === 0) {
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
 * A file of a project that lives inside an environment, through its file guest: the path is inside, never on the
 * machine, and only within the project's folder and worktrees. The route has no client to ask whether it holds the
 * project, as it has none for a path on the machine; the access the socket is behind is what lets a request in.
 */
async function serveInside(request: Request, inside: Pick<InsidePlaces, 'placeOf'>, projectId: string, path: string): Promise<Response> {
    let served: ServedInside | null;
    try {
        const place = await inside.placeOf(projectId);
        if (place === null) {
            return new Response('That project does not live inside an environment', { status: 404 });
        }
        served = await servedInside(place, path);
    } catch (e) {
        if (e instanceof CodedError && (e.code === 'outside-project' || e.code === 'bad-path')) {
            return new Response(e.message, { status: 403 });
        }
        if (e instanceof CodedError && e.code === 'environment-not-ready') {
            return new Response(e.message, { status: 503 });
        }
        served = null;
    }
    if (!served) {
        return new Response('Not a file this route serves', { status: 404 });
    }
    const range = parseByteRange(request.headers.get('range'), served.size);
    return bytesResponse({ mime: served.mime, size: served.size, body: streamOf(served) }, { inline: true, range });
}
