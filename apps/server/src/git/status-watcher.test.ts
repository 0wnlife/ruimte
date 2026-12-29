import { describe, expect, spyOn, test } from 'bun:test';
import type { Schedule } from '@adecore/agents';
import type { GitStatus } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import type { SessionEvent } from '../wire.ts';
import { currentGit, gitCacheKey, gitExecutorOn, onGit } from './executor.ts';
import { GitStatusWatcher } from './status-watcher.ts';
import { noRepository } from './status.ts';

const ROOT = '/work/app';

function environment(life = 1): FakeProjectFs {
    return new FakeProjectFs({
        place: { kind: 'environment', id: projectKey('one'), life },
        spawn: scriptedGit({
            'rev-parse --show-toplevel': answer(`${ROOT}\n`),
            'ls-files -z': answer('a.ts\0'),
            'rev-parse --path-format=absolute --git-common-dir': answer(`${ROOT}/.git\n`),
            'check-ignore': answer('', 1)
        })
    }).seed({ [`${ROOT}/a.ts`]: 'a' });
}

/* A watcher whose bursts the test settles, and what it read and told. */
function watcherOf(read: () => Promise<Partial<GitStatus>> = async () => ({})) {
    const scheduled: Array<() => unknown> = [];
    const schedule: Schedule = (run) => {
        scheduled.push(run);
        return () => undefined;
    };
    const readIn: string[] = [];
    const events: SessionEvent[] = [];
    let now = 0;
    const watcher = new GitStatusWatcher(
        'linux',
        {
            watch: () => {
                throw new Error('the machine is never watched for a checkout inside');
            },
            schedule
        },
        () => now,
        async (root) => {
            readIn.push(gitCacheKey(root));
            return { ...noRepository(), root, branch: `b${readIn.length}`, ...(await read()) };
        }
    );
    watcher.subscribe('c1', (event) => events.push(event));

    return {
        watcher,
        readIn,
        events,
        pass: (ms: number) => {
            now += ms;
        },
        settle: async () => {
            for (const run of scheduled.splice(0)) {
                await run();
            }
        },
        waiting: () => scheduled.length
    };
}

describe('the status watcher inside an environment', () => {
    test('watches through the port and reads every status in the environment it was asked in', async () => {
        const fs = environment();
        const { watcher, events, readIn, settle } = watcherOf();

        await onGit(gitExecutorOn(fs), () => watcher.watch('c1', ROOT));
        fs.touch(`${ROOT}/a.ts`);
        await settle();

        expect(readIn).toEqual([`${projectKey('one')}\x001\0${ROOT}`]);
        expect(events.map((event) => event.event)).toEqual(['git.status', 'git.changed']);
        expect(events[1]!.payload).toEqual({ cwd: ROOT, changedPaths: [`${ROOT}/a.ts`] });
        expect(() => currentGit()).toThrow();
    });

    test('tells its clients when the watch ended, and is not live until it could watch again', async () => {
        const warned = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const fs = environment();
            const { watcher, events, settle, pass } = watcherOf();
            const inside = gitExecutorOn(fs);
            const live = async (): Promise<boolean | undefined> => (await onGit(inside, () => watcher.status(ROOT))).live;

            await onGit(inside, () => watcher.watch('c1', ROOT));
            expect(await live()).toBe(true);
            fs.endWatches();
            await settle();

            expect(events.at(-1)).toEqual({ event: 'git.changed', payload: { cwd: ROOT } });
            expect(events.findLast((event) => event.event === 'git.status')?.payload).toMatchObject({ status: { live: false } });
            // A watch the environment never allows is not asked for at every status.
            expect(await live()).toBe(false);
            pass(5 * 60 * 1000);
            expect(await live()).toBe(true);
        } finally {
            warned.mockRestore();
        }
    });

    test('takes an overflow as a change of anything', async () => {
        const fs = environment();
        const { watcher, events, settle } = watcherOf();

        await onGit(gitExecutorOn(fs), () => watcher.watch('c1', ROOT));
        fs.touch(...Array.from({ length: 1_001 }, (_, index) => `${ROOT}/file-${index}`));
        await settle();

        expect(events.at(-1)).toEqual({ event: 'git.changed', payload: { cwd: ROOT } });
    });

    test('tells of a change whose status could not be read, so a client asks and hears why', async () => {
        const warned = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const fs = environment();
            const { watcher, events, settle } = watcherOf(async () => {
                throw new ProjectFsError('ended', 'the environment ended');
            });

            await onGit(gitExecutorOn(fs), () => watcher.watch('c1', ROOT));
            fs.touch(`${ROOT}/a.ts`);
            await settle();

            expect(events.map((event) => event.event)).toEqual(['git.changed']);
        } finally {
            warned.mockRestore();
        }
    });

    test('moves onto the new file guest of the same environment, and leaves the old one', async () => {
        const [first, second] = [environment(), environment()];
        const { watcher, readIn, settle, waiting } = watcherOf();

        await onGit(gitExecutorOn(first), () => watcher.watch('c1', ROOT));
        await onGit(gitExecutorOn(second), () => watcher.status(ROOT));
        first.touch(`${ROOT}/a.ts`);
        expect(waiting()).toBe(0);
        second.touch(`${ROOT}/a.ts`);
        await settle();

        expect(readIn).toHaveLength(2);
    });

    test('watches anew for a client that asks again in the next life of the environment', async () => {
        const next = environment(2);
        const { watcher, readIn, settle } = watcherOf();

        await onGit(gitExecutorOn(environment(1)), () => watcher.watch('c1', ROOT));
        await onGit(gitExecutorOn(next), () => watcher.watch('c1', ROOT));
        next.touch(`${ROOT}/a.ts`);
        await settle();

        expect(readIn).toEqual([`${projectKey('one')}\x002\0${ROOT}`]);
        expect(watcher.watched).toBe(1);
    });
});

describe.skipIf(process.platform === 'win32')('a watched folder of the machine whose project moves', () => {
    const mounted = () =>
        new FakeProjectFs({
            place: { kind: 'mounted', id: projectKey('one'), life: 1 },
            spawn: scriptedGit({
                'rev-parse --show-toplevel': answer(`${ROOT}\n`),
                'ls-files -z': answer('a.ts\0'),
                'rev-parse --path-format=absolute --git-common-dir': answer(`${ROOT}/.git\n`),
                'check-ignore': answer('', 1)
            })
        }).seed({ [`${ROOT}/a.ts`]: 'a' });
    const OPEN = async (): Promise<void> => undefined;
    const at = (lookup: FsLookup) => async (): Promise<FsLookup> => lookup;

    test('goes on inside, and tells its client the status read there', async () => {
        const fs = mounted();
        const { watcher, events, readIn, settle } = watcherOf();

        watcher.expect('c1', ROOT);
        await watcher.placeAgain(at({ kind: 'not-ready', reason: 'stopped' }), OPEN);
        expect(fs.ran).toEqual([]);
        await watcher.placeAgain(at({ kind: 'ready', fs }), OPEN);

        expect(readIn).toEqual([`${projectKey('one')}\x001\0${ROOT}`]);
        expect(events.map((event) => event.event)).toEqual(['git.status', 'git.changed']);
        fs.touch(`${ROOT}/a.ts`);
        await settle();
        expect(events.at(-1)?.payload).toEqual({ cwd: ROOT, changedPaths: [`${ROOT}/a.ts`] });
    });

    test('stops where it ran while its environment is not ready, and its client hears that it moved', async () => {
        const fs = mounted();
        const { watcher, events, readIn, waiting } = watcherOf();

        await onGit(gitExecutorOn(fs), () => watcher.watch('c1', ROOT));
        await watcher.placeAgain(at({ kind: 'not-ready', reason: 'stopped' }), OPEN);
        fs.touch(`${ROOT}/a.ts`);

        expect(events).toEqual([{ event: 'git.changed', payload: { cwd: ROOT } }]);
        expect(watcher.watched).toBe(0);
        expect(waiting()).toBe(0);
        expect(readIn).toEqual([]);
        // A second notice of the same state is no news.
        await watcher.placeAgain(at({ kind: 'not-ready', reason: 'stopped' }), OPEN);
        expect(events).toHaveLength(1);
    });

    test('is not watched once its environment can say that no client may ask about it', async () => {
        const fs = mounted();
        const { watcher, readIn } = watcherOf();

        watcher.expect('c1', ROOT);
        const moved = watcher.placeAgain(at({ kind: 'ready', fs }), async () => {
            throw new Error('the state of the machine');
        });

        await expect(moved).rejects.toThrow('the state of the machine');
        expect(readIn).toEqual([]);
        expect(watcher.watched).toBe(0);
    });

    test('comes back for a folder that exists only inside, once its environment is there again', async () => {
        const root = insideOnlyFrom(projectKey('one'), ['workspaces', 'app.worktrees', 'fix']);
        const made = (life: number) =>
            new FakeProjectFs({
                place: { kind: 'mounted', id: projectKey('one'), life },
                spawn: scriptedGit({
                    'rev-parse --show-toplevel': answer(`${root}\n`),
                    'ls-files -z': answer('a.ts\0'),
                    'rev-parse --path-format=absolute --git-common-dir': answer(`${root}/.git\n`),
                    'check-ignore': answer('', 1)
                })
            }).seed({ [`${root}/a.ts`]: 'a' });
        const next = made(2);
        const { watcher, events, settle } = watcherOf();

        await onGit(gitExecutorOn(made(1)), () => watcher.watch('c1', root));
        await watcher.placeAgain(at({ kind: 'not-ready', reason: 'stopped' }), OPEN);
        await watcher.placeAgain(at({ kind: 'ready', fs: next }), OPEN);
        next.touch(`${root}/a.ts`);
        await settle();

        expect(events.at(-1)?.payload).toEqual({ cwd: root, changedPaths: [`${root}/a.ts`] });
    });

    test('is watched no more for a client that left while it waited', async () => {
        const fs = mounted();
        const { watcher, events } = watcherOf();

        watcher.expect('c1', ROOT);
        onGit(gitExecutorOn(hostFs), () => watcher.unwatch('c1', ROOT));
        await watcher.placeAgain(at({ kind: 'ready', fs }), OPEN);

        expect(events).toEqual([]);
        expect(watcher.expects('c1', ROOT)).toBe(false);
    });
});
