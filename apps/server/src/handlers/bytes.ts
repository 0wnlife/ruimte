import type { Area } from '../area.ts';
import { pieceReply } from '../bytes/piece-reply.ts';
import { readBytes, readGuestPiece, type ByteSources } from '../bytes/read-bytes.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { Dispatcher } from '../dispatcher.ts';
import { servedInside } from '../fs/inside-files.ts';
import { placeFor, type InsidePlaces } from '../fs/inside-place.ts';

export interface BytesDeps {
    sources: ByteSources;
    machineHome: Pick<MachineHome, 'refuse'>;
    inside: Pick<InsidePlaces, 'heldPlaceOf' | 'projectPlaceOf' | 'ownPathOf'>;
}

export function bytesArea(deps: BytesDeps): Area {
    return { name: 'bytes', handlers: (dispatcher) => registerRequests(dispatcher, deps) };
}

function registerRequests(dispatcher: Dispatcher, { sources, machineHome, inside }: BytesDeps): void {
    dispatcher.register('bytes.read', async (payload, client) => {
        const resource = payload.resource.kind === 'file' ? { ...payload.resource, path: await inside.ownPathOf(payload.resource.path) } : payload.resource;
        // An archive is opened on the machine only, so an entry of one inside is refused below.
        const place = resource.kind === 'file' && resource.entry === undefined ? await placeFor(inside, client.id, resource.editOf, resource.path) : null;

        if (resource.kind === 'file' && place === null) {
            await machineHome.refuse(resource.path);
        }

        const { bytes, ...header } =
            resource.kind === 'file' && place !== null
                ? await readGuestPiece(await servedInside(place, resource.path), payload)
                : await readBytes(sources, { ...payload, resource }, client.id);

        return pieceReply(payload, client, header, bytes);
    });
}
