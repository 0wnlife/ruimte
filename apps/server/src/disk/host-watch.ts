import { lstat } from 'node:fs/promises';
import type { WatchSeams } from '@adecore/agents';
import { fsErrorOf, isAbsent, type ProjectFsError } from './fs-error.ts';
import type { PathFlavor } from './paths.ts';
import { MAX_WATCH_PATHS, WATCH_COALESCE_MS, type FsBurst, type FsChange, type Unwatch, type WatchListener } from './project-fs.ts';

/* A platform watcher says a name moved or that its content did; which way a name moved only the disk knows. */
type Told = 'moved' | 'written';

/* `ProjectFs.watch` on the machine. */
export function watchHost(seams: WatchSeams, paths: PathFlavor, root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch {
    const pending = new Map<string, Told>();
    let overflowed = false;
    let cancel: (() => void) | null = null;
    let close = (): void => undefined;
    let over = false;

    const finish = (): void => {
        over = true;
        cancel?.();
        close();
    };
    const end = (error: ProjectFsError): void => {
        if (!over) {
            finish();
            listener.onEnd(error);
        }
    };
    const flush = async (): Promise<void> => {
        cancel = null;

        const burst = await burstOf();

        if (over) {
            return;
        }
        if (burst.kind === 'overflow' || burst.changes.length > 0) {
            listener.onChange(burst);
        }
        // A platform watcher stays silent once its folder is gone.
        try {
            await lstat(root);
        } catch (error) {
            end(fsErrorOf(error));
        }
    };
    const tell = (name: string | null, told: Told): void => {
        if (over) {
            return;
        }
        if (name === null || pending.size >= MAX_WATCH_PATHS) {
            overflowed = true;
        } else {
            const path = paths.join(root, name);

            pending.set(path, pending.get(path) === 'moved' ? 'moved' : told);
        }
        // A window from the first change, not a quiet period, so a tree that keeps changing still reports.
        cancel ??= seams.schedule(flush, WATCH_COALESCE_MS);
    };
    const burstOf = async (): Promise<FsBurst> => {
        const told = [...pending];
        const cut = overflowed;

        pending.clear();
        overflowed = false;

        return cut ? { kind: 'overflow' } : { kind: 'paths', changes: await Promise.all(told.map(([path, how]) => changeOf(path, how))) };
    };

    try {
        const watcher = seams.watch(root, options, (event, filename) => tell(filename, event === 'rename' ? 'moved' : 'written'));

        close = () => watcher.close();
        watcher.on('error', (error) => end(fsErrorOf(error)));
    } catch (error) {
        // After the return, so an owner always has its way to stop the watch before it hears the end of it.
        queueMicrotask(() => end(fsErrorOf(error)));
    }

    return () => {
        if (!over) {
            finish();
        }
    };
}

async function changeOf(path: string, told: Told): Promise<FsChange> {
    if (told === 'written') {
        return { path, kind: 'changed' };
    }
    try {
        await lstat(path);

        return { path, kind: 'created' };
    } catch (error) {
        return { path, kind: isAbsent(fsErrorOf(error)) ? 'removed' : 'changed' };
    }
}
