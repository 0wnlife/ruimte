import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { ManualClock } from '@adecore/agents/testing';
import type { ProjectContent } from '@ruimte/contracts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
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
    network: () => Promise.resolve('host'),
    detect: () => Promise.resolve(true),
    status: () => Promise.resolve({ state: 'stopped' }),
    control: () => Promise.resolve(),
    exec: () => Promise.resolve(['box']),
    mounts: () => Promise.resolve([])
};

let root: string;
let store: ProjectStore;
let projectId: string;
let daemon: TestDaemon;

beforeEach(async () => {
    let home: string;
    ({ root, home, store, projectId } = await releasedProject('ruimte-wire-language-', CONTENT));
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

test('has the language servers follow a project the moment it is linked, and back to this machine once it is not', async () => {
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

test('opens a file of a worktree that exists only inside, and refuses one there that lies outside the project', async () => {
    const { environments, language, git } = daemon.bundles;
    const { work } = environments.environments;
    const key = projectKey(projectId);
    const at = (path: string): string => insideOnlyFrom(key, path.split('/').filter(Boolean));
    const inside = new FakeProjectFs().seed({ '/workspaces/app.worktrees/fix/a.ts': '', '/etc/a.ts': '' });
    const paths = new PathMap(key, [{ host: store.index.folderOf(projectId)!, inside: '/workspaces/app' }]);
    spyOn(git.placed.worktrees, 'agentWorktrees').mockResolvedValue(null);
    environments.environments.attach({ environments: () => [STOPPED], onEnvironmentsChanged: () => () => undefined });
    language.host.subscribe('client-1', () => undefined);
    await environments.environments.bind(projectId, STOPPED.id);
    spyOn(work, 'now').mockReturnValue({ kind: 'ready', fs: new MountedFs(inside, { life: 1, title: 'Box', paths }) });
    spyOn(work, 'worktreeFoldersOf').mockReturnValue([at('/workspaces/app.worktrees')]);
    const open = (path: string) => language.host.open('client-1', { projectId, path: at(path), languageId: 'typescript', text: '' });

    expect(await open('/workspaces/app.worktrees/fix/a.ts')).toMatchObject({ version: 1 });
    await expect(open('/etc/a.ts')).rejects.toMatchObject({ code: 'bad-path' });
});
