import { ProjectFsError } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { DeviceError } from './device-error.ts';

/* One project's way into the place, and the folder of it a program there can run in. */
export interface InsideWork {
    fs: ProjectFs;
    /* The project's folder, by its path on the machine. */
    folder: string;
}

/*
 * The inside of an environment that is ready, as its devices reach it. Several projects may run in one place, and what is
 * made for it is kept for as long as it is ready while they open and close, so everything about them is asked at every
 * use and never copied.
 */
export interface InsideDevicePlace {
    /* The same for every project whose programs run in this place. */
    key: string;
    environment: string;
    title: string;
    /* The PATH of a login shell there (`Placement.path`); empty keeps the guest's own. */
    loginPath: string;
    /* The projects that are open now and run there. */
    projects(): readonly string[];
    /* A project to run a program through; throws once none is left. */
    work(): InsideWork;
    /* The path there of one that goes by here; throws for one that no project there shares with it. */
    toInside(path: string): string;
}

/* The path of a file inside, as the first of these projects that shares it names it there. */
export function pathInside(works: readonly InsideWork[], path: string, title: string): string {
    for (const { fs } of works) {
        try {
            return fs.toProgram(path);
        } catch (e) {
            if (!(e instanceof ProjectFsError)) {
                throw e;
            }
        }
    }

    throw new DeviceError('device-path-refused', `${path} is not shared with ${title}, and a device there takes files only from what is`);
}
