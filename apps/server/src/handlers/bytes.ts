import type { BytesReadPayload } from '@ruimte/contracts';
import { readArchiveEntry } from '../archive/archive.ts';
import { fsArchive } from '../archive/source.ts';
import type { Area } from '../area.ts';
import { pieceReply } from '../bytes/piece-reply.ts';
import { entryPiece, readBytes, readInsidePiece, type BytesPieceRead, type ByteSources } from '../bytes/read-bytes.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { Dispatcher } from '../dispatcher.ts';
import { servedInside } from '../fs/inside-files.ts';
import { insideFailure, judgeRead, type InsidePlace, type InsidePlaces } from '../fs/inside-place.ts';

export interface BytesDeps {
    sources: ByteSources;
    machineHome: Pick<MachineHome, 'refuse'>;
    /* A file of a project that lives inside an environment comes through its file guest, never from the machine's disk. */
    inside: Pick<InsidePlaces, 'heldPlaceOf'>;
}

export function bytesArea(deps: BytesDeps): Area {
    return { name: 'bytes', handlers: (dispatcher) => registerRequests(dispatcher, deps) };
}

function registerRequests(dispatcher: Dispatcher, { sources, machineHome, inside }: BytesDeps): void {
    dispatcher.register('bytes.read', async (payload, client) => {
        const { resource } = payload;
        const place = resource.kind === 'file' ? await inside.heldPlaceOf(client.id, resource.projectId) : null;
        if (resource.kind === 'file' && place === null) {
            await machineHome.refuse(resource.path);
        }

        const { bytes, ...header } =
            place !== null && resource.kind === 'file'
                ? resource.entry !== undefined
                    ? await readInsideEntryPiece(place, resource.path, resource.entry, payload)
                    : await readInsidePiece(await servedInside(place, resource.path), payload)
                : await readBytes(sources, payload, client.id);

        return pieceReply(payload, client, header, bytes);
    });
}

/* A piece of an entry of an archive inside an environment, the archive read through its file guest. */
async function readInsideEntryPiece(place: InsidePlace, path: string, entry: string, payload: BytesReadPayload): Promise<BytesPieceRead> {
    const asked = await judgeRead(place, path);
    const found = await readArchiveEntry(fsArchive(place.fs, asked), entry).catch((e: unknown) => {
        throw insideFailure(e);
    });
    return entryPiece(found, payload);
}
