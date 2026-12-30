import { homedir } from 'node:os';
import { posix, relative } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { toPosix } from '../disk/posix-path.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { ReadyWork } from '../environments/environments.ts';
import type { DescribedPlace, SpellPath } from './detect.ts';
import { LaunchError } from './store.ts';

export const DESCRIBED_ON_MACHINE: DescribedPlace = { fs: hostFs, spell: (path) => path };

/* Where a project's own files are read and how the paths in them read where its launches run. */
export function describedAt(work: ReadyWork, home = homedir()): DescribedPlace {
    if (work.kind === 'not-ready') {
        throw new LaunchError('environment-not-ready', work.reason);
    }

    const { surroundings, fs } = work;

    return surroundings.kind === 'machine' ? DESCRIBED_ON_MACHINE : { fs, spell: spellingInside(fs, surroundings.home, home) };
}

/*
 * A folder the environment shows goes by its path in there, and anything else under the person's home by the home folder
 * inside, which is another one than this machine's.
 */
function spellingInside(fs: ProjectFs, homeInside: string, home: string): SpellPath {
    return (path) => {
        try {
            return fs.toProgram(path);
        } catch (error) {
            if (!(error instanceof ProjectFsError) || error.code !== 'outside-root') {
                throw error;
            }

            return isWithin(home, path) ? posix.join(homeInside, toPosix(relative(home, path))) : path;
        }
    };
}
