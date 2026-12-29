import type { ArchiveExtractResult } from '@ruimte/contracts';
import { listArchive } from '../archive/archive.ts';
import { planExtractInside } from '../archive/extract-inside.ts';
import { planExtract } from '../archive/extract.ts';
import { fsArchive } from '../archive/source.ts';
import type { Area } from '../area.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { Dispatcher } from '../dispatcher.ts';
import { insideFailure, judgeRead, type InsidePlaces } from '../fs/inside-place.ts';
import type { WriteBoundary } from '../fs/write.ts';
import type { FileMove, LanguageHost } from '../language/host.ts';

export interface ArchiveDeps {
    boundaryOf(clientId: string): Promise<WriteBoundary>;
    machineHome: Pick<MachineHome, 'refuse'>;
    language: Pick<LanguageHost, 'createFiles'>;
    /* An archive of a project that lives inside an environment is read and unpacked there, through its file guest. */
    inside: Pick<InsidePlaces, 'heldPlaceOf'>;
}

/* An archive is read where `fs.read` reads and unpacked where `fs.create` makes files. */
export function archiveArea(deps: ArchiveDeps): Area {
    return { name: 'archive', handlers: (dispatcher) => registerRequests(dispatcher, deps) };
}

function registerRequests(dispatcher: Dispatcher, { boundaryOf, machineHome, language, inside }: ArchiveDeps): void {
    dispatcher.register('archive.list', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place !== null) {
            const path = await judgeRead(place, payload.path);
            return listArchive(fsArchive(place.fs, path)).catch((e: unknown) => {
                throw insideFailure(e);
            });
        }
        await machineHome.refuse(payload.path);
        return listArchive(payload.path);
    });

    dispatcher.register('archive.extract', async (payload, client) => {
        const place = await inside.heldPlaceOf(client.id, payload.projectId);
        if (place === null) {
            await Promise.all([machineHome.refuse(payload.path), machineHome.refuse(payload.to)]);
        }
        const plan = place !== null ? await planExtractInside(payload, place) : await planExtract(payload, await boundaryOf(client.id));
        if (payload.projectId === undefined) {
            return plan.run();
        }
        let result: ArchiveExtractResult | undefined;
        // The servers hear of the folder once it is made and are asked for no edits, so only `move` is ever called.
        const unused = async (): Promise<void> => undefined;
        const host: FileMove = {
            write: unused,
            create: unused,
            rename: unused,
            delete: unused,
            move: async () => {
                result = await plan.run();
            }
        };
        await language.createFiles(client.id, payload.projectId, plan.to, true, false, host);
        return result!;
    });
}
