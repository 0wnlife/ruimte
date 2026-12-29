import type { DirectoryWatcher } from '@adecore/agents';
import type { FsBurst, ProjectFs } from './project-fs.ts';

/*
 * A watch through a file system in the shape the watch seams have, so what follows the machine's folders follows one
 * inside an environment too. A watch that ended by itself, as when the environment stops, is the watcher's error.
 */
export function directoryWatcherOf(fs: ProjectFs, dir: string, options: { recursive: boolean }, onChange: (burst: FsBurst) => void): DirectoryWatcher {
    const failures = new Set<(error: Error) => void>();
    const unwatch = fs.watch(dir, options, {
        onChange,
        onEnd: (error) => {
            for (const fail of [...failures]) {
                fail(error);
            }
        }
    });
    const watcher: DirectoryWatcher = {
        on: (_event, fail) => {
            failures.add(fail);

            return watcher;
        },
        close: unwatch
    };

    return watcher;
}
