import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import type { LaunchConfigEntry, ProjectContent, Routine } from '@ruimte/contracts';
import { projectKey } from '../disk/place-key.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

const CONTENT = {
    name: 'Shop',
    color: '#123456',
    views: [{ kind: 'canvas', id: 'main', name: 'Canvas', nodes: [], texts: [], edges: [], layouts: [] }]
} as ProjectContent;
const serve: LaunchConfigEntry = {
    id: 'serve',
    name: 'Serve',
    kind: 'service',
    command: 'bun run dev',
    url: 'http://localhost:5173',
    autostart: true,
    shared: false
};
const nightly: Routine = {
    id: 'nightly',
    kind: 'command',
    title: 'Nightly',
    command: 'bun run test',
    schedule: { kind: 'weekly', days: [1], time: '09:00' },
    outputKey: 'nightly'
};

let root: string;
let store: ProjectStore;
let projectId: string;
let daemon: TestDaemon;

beforeEach(async () => {
    let home: string;
    ({ root, home, store, projectId } = await releasedProject('ruimte-wire-launches-', CONTENT));
    daemon = await bootTestDaemon({ home, store, clock: new ManualClock() });
    await daemon.bundles.launches.store.save(projectId, 0, [serve]);
});

afterEach(() => stopAll([daemon], store, root));

/* Resolves with the state once the launch has it. */
function reached(state: string): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();

    daemon.bundles.launches.runner.subscribe(`waits-for-${state}`, (event) => {
        if (event.event === 'launch.status' && event.payload.state === state) {
            resolve();
        }
    });

    return promise;
}

test('starts what a project starts with once its environment is ready, and asks for the service in there', async () => {
    const { environments } = daemon.bundles.environments;
    const { runner } = daemon.bundles.launches;
    const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue({ kind: 'not-ready', reason: 'Box is not ready' });
    const connects = spyOn({ connects: async (_host: string, _port: number, _timeoutMs: number) => true }, 'connects');
    spyOn(environments.work, 'reachOf').mockReturnValue({ connects });
    await runner.opened(projectId);
    expect(daemon.adapter.spawned).toHaveLength(0);

    const running = reached('running');
    surroundings.mockResolvedValue({ kind: 'inside', network: 'net:[42]', home: '/home/dev' });
    environments.ready.set(projectKey(projectId), true);
    await running;

    expect(daemon.adapter.spawned).toHaveLength(1);
    expect(connects.mock.calls.map(([host, port]) => [host, port])).toEqual([
        ['127.0.0.1', 5173],
        ['::1', 5173]
    ]);
});

test('starts it on this machine once the project is bound to nothing again', async () => {
    const { environments } = daemon.bundles.environments;
    const surroundings = spyOn(environments, 'surroundingsOf').mockResolvedValue({ kind: 'not-ready', reason: 'Box is not ready' });
    await daemon.bundles.launches.runner.opened(projectId);
    const starting = reached('starting');

    surroundings.mockRestore();
    environments.work.moved(projectKey(projectId));
    await starting;

    expect(daemon.adapter.spawned).toHaveLength(1);
});

test('runs the command of a routine where its project runs, one that a person made ready by hand too', async () => {
    const { environments } = daemon.bundles.environments;
    const { routines } = daemon.bundles.routines;
    const folder = store.index.folderOf(projectId)!;
    const ran = Promise.withResolvers<readonly string[]>();
    const fs = new FakeProjectFs({
        spawn: (argv) => {
            ran.resolve(argv);

            return { code: 0, stdout: new Uint8Array(), stderr: '' };
        }
    }).seed({ [`${folder}/a.ts`]: '' });
    const asked = Promise.withResolvers<void>();
    spyOn(environments, 'surroundingsOf').mockImplementation(async () => {
        asked.resolve();

        return { kind: 'inside', network: 'net:[42]', home: '/home/dev' };
    });
    spyOn(environments.work, 'of').mockImplementation(async () => {
        await asked.promise;

        return { kind: 'ready', fs };
    });
    await routines.save(projectId, 0, nightly, false);

    expect(await routines.runNow(projectId, 'nightly')).toMatchObject({ outcome: 'started' });
    expect(await ran.promise).toEqual(['sh', '-lc', 'bun run test']);
});
