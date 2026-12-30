import { isHidden, orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { readInsideOnly } from '../disk/inside-path.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { errorText } from '../error-text.ts';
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
    /*
     * The path there of one that goes by here, for a device there to read; rejects for one that no project there shares with it
     * and for one that leads to what this machine keeps for itself.
     */
    toInside(path: string): Promise<string>;
}

/*
 * The path of a file inside, as the first of these projects that shares it names it there. A link in it is followed there,
 * where it may lead elsewhere than on the machine, so where it lands is judged there too: `refuse` rejects a path of the
 * machine no device may be handed.
 */
export async function pathInside(works: readonly InsideWork[], path: string, title: string, refuse: (path: string) => Promise<void>): Promise<string> {
    const shared = works.flatMap(({ fs }) => {
        const inside = sharedAs(fs, path);

        return inside === null ? [] : [{ fs, inside }];
    })[0];
    const notShared = (): DeviceError =>
        new DeviceError('device-path-refused', `${path} is not shared with ${title}, and a device there takes files only from what is`);

    if (shared === undefined) {
        throw notShared();
    }

    // What is not there is left to the device's own tool, which says so.
    const real = await orAbsent(shared.fs.realpath(path)).catch((e: unknown) => {
        throw isHidden(e) ? notShared() : e;
    });

    if (real !== null && readInsideOnly(real) === null) {
        try {
            await refuse(real);
        } catch (e) {
            throw new DeviceError('device-path-refused', errorText(e));
        }
    }

    return shared.inside;
}

/* How a program there names a path; null for one its project does not share. */
function sharedAs(fs: ProjectFs, path: string): string | null {
    try {
        return fs.toProgram(path);
    } catch (e) {
        if (e instanceof ProjectFsError) {
            return null;
        }

        throw e;
    }
}
