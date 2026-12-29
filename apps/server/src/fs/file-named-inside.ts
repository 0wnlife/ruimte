import { isWithin } from '@adecore/utils/path';
import { shownPath } from '@ruimte/contracts';
import { orUnseen } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import type { WorkPlaces } from '../environments/work-places.ts';
import { InsideError, judgeRead, type InsidePlaces } from './inside-place.ts';

/* A path in the spelling of this machine, and whether it was held to the project already, which is done where it exists. */
export interface NamedFile {
    path: string;
    judged: boolean;
}

export type NameFile = (project: { projectId: string; folder: string }, path: string) => Promise<NamedFile>;

/*
 * A file as an agent names it. One that works in the environment of its project writes the path it sees there, which the
 * machine spells differently, and may name one that exists only there. A path the machine has itself is left to the rules
 * of whoever asks; so is one that is not there inside, since it can still be a path of the machine.
 */
export function fileNamedInside(work: Pick<WorkPlaces, 'of'>, places: Pick<InsidePlaces, 'placeOf'>): NameFile {
    return async ({ projectId, folder }, path) => {
        const asIs: NamedFile = { path, judged: false };
        const isOnlyInside = readInsideOnly(path) !== null;

        if (!isOnlyInside && (!path.startsWith('/') || isWithin(folder, path))) {
            return asIs;
        }

        const lookup = await work.of(projectId);

        if (lookup.kind === 'not-ready') {
            throw new InsideError('environment-not-ready', lookup.reason);
        }
        if (lookup.fs.place.kind === 'machine') {
            return asIs;
        }

        const named = isOnlyInside ? path : lookup.fs.fromProgram(path);

        if (readInsideOnly(named) === null) {
            return { path: named, judged: false };
        }

        const place = await places.placeOf(named);

        if (place?.projectId !== projectId) {
            throw new InsideError('outside-project', `${shownPath(named)} is outside the project`);
        }

        const found = await orUnseen(lookup.fs.stat(named));

        if (found?.kind !== 'file') {
            return asIs;
        }

        return { path: await judgeRead(place, named), judged: true };
    };
}
