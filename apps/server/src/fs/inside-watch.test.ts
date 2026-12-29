import { expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { NO_MACHINE_HOME } from '../disk/machine-home.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { MAX_WATCH_PATHS } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { SessionEvent } from '../wire.ts';
import { InsideError, type InsidePlace } from './inside-place.ts';
import { InsideWatcher } from './inside-watch.ts';

const APP = projectKey('app');
const FIX = '/workspaces/app.worktrees/fix';
const at = (path: string): string => insideOnlyFrom(APP, path.split('/').filter(Boolean));
const ROOT = at(FIX);
const OVERFLOW = { event: 'fs.changed', payload: { root: ROOT, paths: [ROOT] } };

/* A client's watches of a project whose environment stops, and comes back with a file guest of its own. */
function watching() {
    const heard: SessionEvent[] = [];
    const listeners: ((key: PlaceKey) => void)[] = [];
    let refusal: string | null = null;
    let guest = new FakeProjectFs().seed({ [`${FIX}/src/a.ts`]: 'a' });
    // What the next look at the place waits for.
    let gate = Promise.resolve();
    const placeOf = async (): Promise<InsidePlace> => {
        await gate;
        if (refusal !== null) {
            throw new InsideError('environment-not-ready', refusal);
        }

        return {
            projectId: 'app',
            fs: new MountedFs(guest, { life: 1, title: 'Box', paths: new PathMap(APP, []) }),
            folder: at('/workspaces/app'),
            roots: [at('/workspaces/app.worktrees')],
            shownWorktrees: async () => [],
            within: null,
            home: { refuse: async () => undefined, refuseHolding: async () => undefined, policy: async () => NO_MACHINE_HOME }
        };
    };
    const watcher = new InsideWatcher({ places: { heldPlaceOf: placeOf }, work: { onMove: (listener) => (listeners.push(listener), () => undefined) } });

    watcher.subscribe('c1', (event) => heard.push(event));

    return {
        heard,
        watcher,
        guest: () => guest,
        /* The environment is gone: its watches end, and who follows the place hears that it moved. */
        stop: async () => {
            refusal = 'the box is stopped';
            guest.endWatches();
            listeners.forEach((listener) => listener(APP));
            await Bun.sleep(0);
        },
        start: async (key = APP) => {
            refusal = null;
            guest = new FakeProjectFs().seed({ [`${FIX}/src/a.ts`]: 'a' });
            listeners.forEach((listener) => listener(key));
            await Bun.sleep(0);
        },
        hold: () => {
            const held = Promise.withResolvers<void>();

            gate = held.promise;

            return held.resolve;
        }
    };
}

test('a watch comes back with its environment, and says each time that anything may have changed', async () => {
    const { heard, watcher, guest, stop, start } = watching();

    await watcher.watch('c1', ROOT);
    await stop();
    expect(heard).toEqual([OVERFLOW] as never);

    await start(projectKey('other'));
    expect(heard).toHaveLength(1);
    await start();
    expect(heard).toEqual([OVERFLOW, OVERFLOW] as never);

    await guest().write(`${FIX}/src/b.ts`, new Uint8Array(), { atomic: false });
    expect(heard.at(-1)).toMatchObject({ payload: { paths: [at(`${FIX}/src`)], changedPaths: [at(`${FIX}/src/b.ts`)] } });
});

test('a watch whose end is told after its environment is back opens again', async () => {
    const { heard, watcher, guest, start } = watching();

    await watcher.watch('c1', ROOT);

    const before = guest();

    await start();
    before.endWatches();
    await Bun.sleep(0);
    expect(heard).toHaveLength(2);
    guest().touch(`${FIX}/src/a.ts`);
    expect(heard).toHaveLength(3);
});

test('a watch refused while the environment is not ready opens once it is, unless the client let go', async () => {
    const { heard, watcher, guest, stop, start } = watching();

    await stop();
    await expect(watcher.watch('c1', ROOT)).rejects.toThrow('the box is stopped');
    await expect(watcher.watch('c1', at(`${FIX}/src`))).rejects.toThrow('the box is stopped');
    watcher.unwatch('c1', at(`${FIX}/src`));
    await start();
    expect(heard).toEqual([OVERFLOW] as never);
    guest().touch(`${FIX}/src/a.ts`);
    expect(heard).toHaveLength(2);
});

test('a folder let go of while its watch is opened is not watched', async () => {
    const { heard, watcher, guest, hold } = watching();
    const release = hold();
    const opening = watcher.watch('c1', ROOT);

    watcher.unwatch('c1', ROOT);
    release();
    await opening;
    guest().touch(`${FIX}/src/a.ts`);
    expect(heard).toEqual([]);
});

test('a path that is refused is not kept', async () => {
    const { heard, watcher, start } = watching();

    await expect(watcher.watch('c1', at('/etc'))).rejects.toMatchObject({ code: 'outside-project' });
    await start();
    expect(heard).toEqual([]);
});

test('a watch that ends by itself says so once and is not opened in a loop', async () => {
    const { heard, watcher, guest } = watching();

    await watcher.watch('c1', ROOT);
    guest().endWatches(new ProjectFsError('not-found', 'the folder is gone'));
    await Bun.sleep(0);
    expect(heard).toEqual([OVERFLOW] as never);
});

test('a burst too large to name says the root changed, without names', async () => {
    const { heard, watcher, guest } = watching();

    await watcher.watch('c1', ROOT);
    guest().touch(...Array.from({ length: MAX_WATCH_PATHS + 1 }, (_, index) => `${FIX}/src/${index}.ts`));
    expect(heard).toEqual([OVERFLOW] as never);
});
