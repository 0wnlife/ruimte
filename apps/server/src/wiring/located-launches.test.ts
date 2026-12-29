import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import { emptyCanvasView } from '@ruimte/contracts';
import { Environments } from '../environments/environments.ts';
import { currentGit } from '../git/run.ts';
import { ProjectError } from '../projects/project-error.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { settle } from '../testing/settle.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

const LOCATION = { environment: 'dev/box', instance: 'one', title: 'Dev box' };
const KEY = 'dev/box/one';

let daemon: TestDaemon;
let store: ProjectStore;
let root: string;
let folder: string;
let projectId: string;
let inside: FakeProjectFs;
let ready: boolean;
let tellReady: Array<(key: string) => void>;
let spies: Array<{ mockRestore(): void }>;

beforeEach(async () => {
    const released = await releasedProject('ruimte-located-launches-', { name: 'repo', color: '#123456', views: [emptyCanvasView('main', 'Main')] });
    ({ root, folder, store, projectId } = released);
    ready = false;
    tellReady = [];
    inside = new FakeProjectFs({ key: KEY }).seed({ [`${folder}/README.md`]: '' });
    spies = [
        // As the registry says of a project inside; a folder of the same path stands on the machine.
        spyOn(store, 'locationOf').mockImplementation(() => LOCATION),
        spyOn(store, 'locatedProjects').mockImplementation(() => [{ projectId, location: LOCATION, folder }]),
        spyOn(store, 'openProjectIds').mockImplementation(() => [projectId]),
        spyOn(store, 'fsOf').mockImplementation(() => {
            if (!ready) {
                throw new ProjectError('environment-not-ready', 'Start it first.');
            }

            return inside;
        }),
        spyOn(Environments.prototype, 'readyAt').mockImplementation(() => ready),
        spyOn(Environments.prototype, 'onReadyChange').mockImplementation((listener) => {
            tellReady.push(listener);

            return () => undefined;
        })
    ];
    daemon = await bootTestDaemon({ home: released.home, store, clock: new ManualClock() });
});

afterEach(async () => {
    spies.forEach((spy) => spy.mockRestore());
    await stopAll([daemon], store, root);
});

function turnReady(): void {
    ready = true;
    tellReady.forEach((tell) => tell(KEY));
}

test('the launches of an open project are told to its clients once its environment is ready', async () => {
    const { store: launches } = daemon.bundles.launches;
    const heard = Promise.withResolvers<string>();
    launches.subscribe('c1', (event) => {
        if (event.event === 'launches.changed') {
            heard.resolve(event.payload.projectId);
        }
    });
    await expect(launches.read(projectId)).rejects.toMatchObject({ code: 'environment-not-ready' });

    turnReady();

    expect(await heard.promise).toBe(projectId);
});

test('the result of a run inside is told with git there, and to nobody while the environment is not ready', async () => {
    const { worktreeTests } = daemon.bundles.launches;
    const heard: string[] = [];
    worktreeTests.onChange((path) => heard.push(`${currentGit().fs.key} ${path}`));
    const worktree = { place: KEY, path: `${folder}/../worktree/repo/fix` };

    worktreeTests.running(worktree, { projectId, launchId: 'run-tests', name: 'Run tests' });
    expect(heard).toEqual([]);

    turnReady();
    await settle();
    expect(heard).toEqual([`${KEY} ${worktree.path}`]);
});

test('a run owed to a worktree inside waits for the environment, for that worktree alone', async () => {
    const { worktreeTests } = daemon.bundles.launches;
    const path = `${folder}/../worktree/repo/fix`;
    const launch = { projectId, launchId: 'run-tests', name: 'Run tests' };
    await daemon.bundles.work.afterSettleStore.choose(projectId, launch.launchId);
    await daemon.link.enqueue(projectId, 'chat-1', { kind: 'run-after-settle', payload: { turnId: 'turn-1', launchId: launch.launchId, worktree: path } });
    await settle();

    expect(daemon.outbox.ofKind('run-after-settle')).toHaveLength(1);
    expect(daemon.adapter.spawned).toEqual([]);

    worktreeTests.waiting({ place: KEY, path }, launch);
    worktreeTests.waiting({ place: 'machine', path }, launch);
    expect((await worktreeTests.describe({ path }, KEY)).tests.pending).toMatchObject({ state: 'waiting' });
    expect((await worktreeTests.describe({ path }, 'machine')).tests.pending).toBeUndefined();
});
