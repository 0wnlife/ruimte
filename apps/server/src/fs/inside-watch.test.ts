import { expect, test } from 'bun:test';
import { MAX_WATCH_PATHS } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { SessionEvent } from '../wire.ts';
import type { InsidePlace } from './inside-place.ts';
import { InsideWatcher } from './inside-watch.ts';

const ROOT = '/workspaces/app';

function watching() {
    const fs = new FakeProjectFs().seed({ [`${ROOT}/src/a.ts`]: 'a' });
    const watcher = new InsideWatcher();
    const heard: SessionEvent[] = [];
    const watch = (): void => watcher.watch('c1', { projectId: 'p1', fs, folder: ROOT, roots: [ROOT], within: null } satisfies InsidePlace, ROOT);

    watcher.subscribe('c1', (event) => heard.push(event));
    watch();

    return { fs, watcher, heard, watch };
}

test('a watch that ends says once that anything may have changed, and the next one hears again', async () => {
    const { fs, watcher, heard, watch } = watching();

    fs.endWatches();
    expect(heard).toEqual([{ event: 'fs.changed', payload: { root: ROOT, paths: [ROOT], projectId: 'p1' } }] as never);
    expect(watcher.unwatch('c1', 'p1', ROOT)).toBe(false);

    watch();
    await fs.write(`${ROOT}/src/b.ts`, new Uint8Array(), { atomic: false });
    expect(heard.at(-1)).toMatchObject({ payload: { paths: [`${ROOT}/src`], changedPaths: [`${ROOT}/src/b.ts`] } });
});

test('a burst too large to name says the root changed, without names', () => {
    const { fs, heard } = watching();

    fs.touch(...Array.from({ length: MAX_WATCH_PATHS + 1 }, (_, index) => `${ROOT}/src/${index}.ts`));
    expect(heard).toEqual([{ event: 'fs.changed', payload: { root: ROOT, paths: [ROOT], projectId: 'p1' } }] as never);
});
