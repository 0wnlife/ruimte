import { homedir } from 'node:os';
import { posix, relative } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { ProjectFsError } from '../disk/fs-error.ts';
import { toPosix } from '../disk/posix-path.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import type { Surroundings } from '../environments/environments.ts';
import { PlaceUnknown, type SpellPath } from './detect.ts';

/*
 * How the paths in a project's own files read where its launches run. A folder its environment shows goes by its path in
 * there, and anything else under the person's home by the home folder inside, which is another one than this machine's.
 */
export function spellingAt(around: Surroundings, work: FsLookup, home = homedir()): SpellPath {
    if (around.kind === 'machine') {
        return (path) => path;
    }
    if (around.kind === 'not-ready' || work.kind === 'not-ready') {
        return () => {
            throw new PlaceUnknown('a path inside an environment that is not ready');
        };
    }

    return (path) => {
        try {
            return work.fs.toProgram(path);
        } catch (error) {
            if (!(error instanceof ProjectFsError) || error.code !== 'outside-root') {
                throw error;
            }

            return isWithin(home, path) ? posix.join(around.home, toPosix(relative(home, path))) : path;
        }
    };
}
