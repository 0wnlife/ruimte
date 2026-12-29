import { posix, sep, win32 } from 'node:path';
import { insideOnlyFrom, insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { isBelow, isSegment, type PathFlavor } from '../disk/paths.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { ShownFolder } from '../disk/project-fs.ts';
import { hostPath, insidePath, mountOf, type Mount } from './boot.ts';

/* The machine's own flavor, since every path a project goes by here is the machine's. */
export const NATIVE: PathFlavor = sep === '\\' ? win32 : posix;

/*
 * Every path of a bound project between here and its environment. A folder of the machine goes through the mounts; one that
 * no mount shows, such as a worktree made inside, goes by the path `disk/inside-path.ts` gives it. The files, the
 * terminals and the agents of a project all go by this one, so a folder has one name whoever tells of it.
 */
export class PathMap {
    // The folders of the machine shown inside, each by the paths they go by here.
    readonly mounts: readonly Mount[];
    readonly project: PlaceKey;

    constructor(project: PlaceKey, mounts: readonly Mount[]) {
        this.project = project;
        this.mounts = mounts;
    }

    /* The path inside of one that goes by here; null for one the environment does not have. */
    toInside(path: string): string | null {
        const only = readInsideOnly(path);

        if (only !== null) {
            return only.owner === insideOwnerOf(this.project) ? only.path : null;
        }

        return insidePath(path, this.mounts);
    }

    /* Whether what is changed inside in a folder of the machine changes that folder itself. */
    writesTo(folder: string): boolean {
        const shown = mountOf(folder, this.mounts);

        return shown !== null && shown.mount.as === undefined;
    }

    /* Whether the environment has a copy of a folder of the machine, whose changes stay inside. */
    isCopy(folder: string): boolean {
        return mountOf(folder, this.mounts)?.mount.as === 'copy';
    }

    /* The folders of the machine shown below a path inside. */
    shownIn(inside: string): ShownFolder[] {
        return this.mounts
            .filter((mount) => isBelow(posix, inside, mount.inside))
            .map((mount) => ({ at: posix.relative(inside, mount.inside), folder: mount.host }));
    }

    /* How an absolute path inside goes by here; null for one with a name this machine cannot spell. */
    fromInside(path: string): string | null {
        const shown = hostPath(path, this.mounts);

        if (shown !== null) {
            return shown;
        }

        const names = posix.normalize(path).split('/').filter(Boolean);

        return path.startsWith('/') && names.every((name) => isSegment(NATIVE, name)) ? insideOnlyFrom(this.project, names) : null;
    }
}
