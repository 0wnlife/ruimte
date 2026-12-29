import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

/* What a daemon wires its language servers to, for a project that lives inside an environment. */
const KEY = 'dev/box/one';
let daemon: TestDaemon;
let released: Awaited<ReturnType<typeof releasedProject>>;

beforeAll(async () => {
    released = await releasedProject('ruimte-wired-language-', { name: 'repo', color: '#123456', views: [] });
    const fs = new FakeProjectFs({ key: KEY }).seed({ [`${released.folder}/eslint.config.js`]: '', [`${released.folder}/a.ts`]: '' });
    // As the registry says of a project inside; the folder of the same path stays on the machine.
    spyOn(released.store, 'locationOf').mockImplementation(() => ({ environment: 'dev/box', instance: 'one', title: 'Dev box' }));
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
    test('run no code of the project in a folder another machine sent there, and only there', async () => {
        const { peers } = released.store;
        expect(await serversOfScript()).toEqual(['typescript', 'eslint']);

        // The folder with the same path on the machine is another one.
        await peers.untrustFolder(released.folder, 'work');
        expect(await serversOfScript()).toEqual(['typescript', 'eslint']);

        await peers.untrustFolder(released.folder, 'work', KEY);
        expect(await serversOfScript()).toEqual(['typescript']);
    });
});
