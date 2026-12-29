import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import { locationKey } from '../environments/location.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

/* What a daemon wires its language servers to, for a project that lives inside an environment. */
const BOX = { environment: 'dev/box', instance: 'one' };
let daemon: TestDaemon;
let fs: FakeProjectFs;
let released: Awaited<ReturnType<typeof releasedProject>>;

beforeAll(async () => {
    released = await releasedProject('ruimte-wired-language-', { name: 'repo', color: '#123456', views: [] });
    fs = new FakeProjectFs({ place: placeInside(BOX) }).seed({ [`${released.folder}/eslint.config.js`]: '', [`${released.folder}/a.ts`]: '' });
    // As the registry says of a project inside; the folder of the same path stays on the machine.
    spyOn(released.store, 'locationOf').mockImplementation(() => ({ ...BOX, title: 'Dev box' }));
    spyOn(released.store, 'fsOf').mockImplementation(() => fs);
    daemon = await bootTestDaemon({ home: released.home, store: released.store, clock: new ManualClock() });
    daemon.bundles.language.host.subscribe('client-1', () => undefined);
});

afterAll(() => stopAll([daemon], released.store, released.root));

async function serversOfScript(): Promise<readonly string[]> {
    const { host } = daemon.bundles.language;
    const target = { projectId: released.projectId, path: 'a.ts' };
    const { servers } = await host.open('client-1', { ...target, languageId: 'typescript', text: '' });

    await host.closeDocument('client-1', target);

    return servers;
}

describe('the language servers of a project inside an environment', () => {
    test('read the worktrees of agents with the git of that environment', async () => {
        await daemon.bundles.language.host.setWorktreeBuild(released.projectId, true).catch(() => undefined);

        expect(fs.ran.some(({ argv }) => argv[0] === 'git')).toBe(true);
    });

    test('run no code of the project in a folder another machine sent there, and only there', async () => {
        const { peers } = released.store;
        expect(await serversOfScript()).toEqual(['typescript', 'eslint']);

        // The folder with the same path on the machine is another one.
        await peers.untrustFolder(released.folder, 'work');
        expect(await serversOfScript()).toEqual(['typescript', 'eslint']);

        await peers.untrustFolder(released.folder, 'work', locationKey(BOX));
        expect(await serversOfScript()).toEqual(['typescript']);
    });
});
