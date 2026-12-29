import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { ManualClock } from '@adecore/agents/testing';
import { emptyCanvasView } from '@ruimte/contracts';
import { resolveMachine } from '../agent-calls/remote-agent.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bootTestDaemon, invokeTool, releasedProject, type TestDaemon } from '../testing/test-daemon.ts';

/*
 * What does not reach a project inside an environment yet, each refused with the reason: its path would otherwise be
 * read as the folder of the machine that happens to have the same one.
 */
let daemon: TestDaemon;
let root: string;
let projectId: string;

beforeAll(async () => {
    const canvas = emptyCanvasView('main', 'Main');
    canvas.nodes = [{ id: 'asker', kind: 'chat', x: 0, y: 0, w: 400, h: 300, title: 'Asker', provider: 'claude' }];
    const released = await releasedProject('ruimte-located-refusals-', { name: 'repo', color: '#123456', views: [canvas] });
    root = released.root;
    projectId = released.projectId;
    // As the registry says of a project inside; the folder of the same path stays on the machine.
    spyOn(released.store, 'locationOf').mockImplementation(() => ({ environment: 'dev/box', instance: 'one', title: 'Dev box' }));
    spyOn(released.store, 'fsOf').mockImplementation(() => new FakeProjectFs({ key: 'dev/box/one' }));
    daemon = await bootTestDaemon({ home: released.home, store: released.store, clock: new ManualClock() });
});

afterAll(async () => {
    await daemon.stop();
    await rm(root, { recursive: true, force: true });
});

describe('a project inside an environment', () => {
    test('has no launches yet', async () => {
        expect(await daemon.request('launches.read', { projectId })).toMatchObject({
            ok: false,
            error: { code: 'project-not-found', message: 'This project lives in Dev box, where launches do not run yet' }
        });
    });

    test('has no routines yet', async () => {
        await expect(daemon.bundles.routines.routines.get(projectId, 'morning')).rejects.toMatchObject({
            code: 'project-not-found',
            message: 'This project lives in Dev box, where routines do not run yet'
        });
    });

    test('has no language servers yet', async () => {
        expect((await invokeTool(daemon, 'asker', 'language_file', { action: 'diagnostics', path: 'a.ts' }))[0]).toStartWith('refused\tno-language-servers\t');
    });

    test('gives no task to another machine', () => {
        expect(() => resolveMachine(daemon.host, projectId, 'MacBook Pro')).toThrow('This project lives inside an environment');
    });
});
