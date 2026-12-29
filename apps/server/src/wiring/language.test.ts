import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ManualClock } from '@adecore/agents/testing';
import type { ProjectContent } from '@ruimte/contracts';
import { instanceKey } from '../disk/place-key.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { bootTestDaemon, releasedProject, stopAll, type TestDaemon } from '../testing/test-daemon.ts';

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

test('has the language servers ask again when a project is bound to an environment', async () => {
    const { environments, language } = daemon.bundles;
    environments.environments.attach({ environments: () => [STOPPED], onEnvironmentsChanged: () => () => undefined });
    const asked = spyOn(language.host, 'stopRefused');

    await environments.environments.bind(projectId, STOPPED.id);

    expect(asked).toHaveBeenCalledTimes(1);
});

test('has the language servers ask again when a project comes to live in an instance that shows a folder here', async () => {
    const { environments, language } = daemon.bundles;
    const asked = spyOn(language.host, 'stopRefused');

    await store.register({ location: { environment: STOPPED.id, instance: 'one' }, folder: '/workspaces/app' });

    expect(environments.environments.insideFolders()).toEqual([await realpath(folder)]);
    expect(asked).toHaveBeenCalledTimes(1);
});
