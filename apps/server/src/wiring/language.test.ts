import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ManualClock } from '@adecore/agents/testing';
import type { ProjectContent } from '@ruimte/contracts';
import { instanceKey } from '../disk/place-key.ts';
import { locationKey } from '../environments/location.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

/* Where the project of the first group lives. */
const BOX = { environment: 'dev/box', instance: 'one' };

const CONTENT = {
    name: 'Shop',
    color: '#123456',
    views: [{ kind: 'canvas', id: 'main', name: 'Canvas', nodes: [], texts: [], edges: [], layouts: [] }]
} as ProjectContent;

/* An environment that is there and does not run, so binding a project to it starts nothing. */
const STOPPED: EnvironmentProvider = {
    id: 'acme.box/box',
    instance: 1,
    title: 'Box',
    description: '',
    joinsArguments: false,
    actions: [],
    instances: null,
    network: () => Promise.resolve('host'),
    detect: () => Promise.resolve(true),
    status: () => Promise.resolve({ state: 'stopped' }),
    control: () => Promise.resolve(),
    exec: () => Promise.resolve(['box']),
    mounts: () => Promise.resolve([])
};

describe('the language servers of a project inside an environment', () => {
    let daemon: TestDaemon;
    let fs: FakeProjectFs;
    let released: Awaited<ReturnType<typeof releasedProject>>;

    beforeAll(async () => {
        released = await releasedProject('ruimte-wired-language-', { name: 'repo', color: '#123456', views: [] });
        fs = new FakeProjectFs({ place: placeInside(BOX) }).seed({ [`${released.folder}/eslint.config.js`]: '', [`${released.folder}/a.ts`]: '' });
        // As the registry says of a project inside; the folder of the same path stays on the machine.
        spyOn(released.store, 'locationOf').mockImplementation(() => ({ ...BOX, title: 'Dev box' }));
        spyOn(released.store, 'fsOf').mockImplementation(() => fs);
        spyOn(released.store, 'workFsOf').mockImplementation(() => fs);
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

describe('the language servers of a project on this machine', () => {
    let root: string;
    let home: string;
    let store: ProjectStore;
    let projectId: string;
    let folder: string;
    let daemon: TestDaemon;

    beforeEach(async () => {
        ({ root, home, store, projectId, folder } = await releasedProject('ruimte-wire-language-', CONTENT));
        // An instance that was seen to show the project's folder, while no project lives in it.
        await writeFile(join(home, 'environment-mounts.json'), JSON.stringify({ [instanceKey(STOPPED.id, 'one')]: { folders: [folder] } }));
        daemon = await bootTestDaemon({ home, store, clock: new ManualClock() });
    });

    afterEach(() => stopAll([daemon], store, root));

    test('ask again whether they may run when a project is bound to an environment', async () => {
        const { environments, language } = daemon.bundles;
        environments.environments.attach({ environments: () => [STOPPED], onEnvironmentsChanged: () => () => undefined });
        const asked = spyOn(language.host, 'stopRefused');

        await environments.environments.bind(projectId, STOPPED.id);

        expect(asked).toHaveBeenCalledTimes(1);
    });

    test('are those of its environment from the moment the project is linked, and of this machine again once it is not', async () => {
        const { environments, language, git } = daemon.bundles;
        spyOn(git.placed.worktrees, 'agentWorktrees').mockResolvedValue(null);
        const typescript = async () => (await language.host.status(projectId)).find(({ server }) => server === 'typescript');
        environments.environments.attach({ environments: () => [STOPPED], onEnvironmentsChanged: () => () => undefined });
        spyOn(store, 'holdersOf').mockReturnValue(['client-1']);
        const told = Promise.withResolvers<void>();
        language.host.subscribe('client-1', (event) => {
            if (event.event === 'language.status' && event.payload.status.message?.includes('Box is not ready') === true) {
                told.resolve();
            }
        });
        await language.host.open('client-1', { projectId, path: 'a.ts', languageId: 'typescript', text: '' });
        expect(await typescript()).toMatchObject({ state: 'not-installed' });
        expect((await typescript())?.message).toBeUndefined();

        await environments.environments.bind(projectId, STOPPED.id);
        // Told, without anyone asking.
        await told.promise;
        expect(await typescript()).toMatchObject({ state: 'not-installed', unavailable: true, message: expect.stringContaining('Box is not ready') });

        await environments.environments.bind(projectId, null);
        expect((await typescript())?.message).toBeUndefined();
    });

    test('ask again when a project comes to live in an instance that shows a folder here', async () => {
        const { environments, language } = daemon.bundles;
        const asked = spyOn(language.host, 'stopRefused');

        await store.register({ location: { environment: STOPPED.id, instance: 'one' }, folder: '/workspaces/app' });

        expect(environments.environments.insideFolders()).toEqual([await realpath(folder)]);
        expect(asked).toHaveBeenCalledTimes(1);
    });
});
