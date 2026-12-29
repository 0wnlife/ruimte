import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { emptyCanvasView, type ProjectContent } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { insideTrashOf } from '../disk/inside-trash.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { insideWorktreeRoot, locationKey } from '../environments/location.ts';
import { FakeInstance } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { settle } from '../testing/settle.ts';
import type { SessionEvent } from '../wire.ts';
import { DrawingStore } from './drawing-store.ts';
import { projectOverlays } from './overlays.ts';
import { projectLinks } from './project-file-test-helpers.ts';
import { ProjectStore } from './project-store.ts';

const PLACE = { environment: 'docker/container', instance: 'c1' };
const LOCATION = { ...PLACE, title: 'web' };
const PATH = '/workspaces/web';

let root: string;
let home: string;
let source: FakeInstance;
let watch: FakeWatch;
let store: ProjectStore;
let events: SessionEvent[];

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ruimte-located-'));
    home = join(root, 'home');
    source = new FakeInstance(PLACE);
    source.inside.seed({ [`${PATH}/README.md`]: 'hello' });
    watch = new FakeWatch();
    store = new ProjectStore(home, projectLinks(), projectOverlays(home), watch);
    store.useFiles(source);
    events = [];
    store.subscribe('c1', (event) => events.push(event));
});

afterEach(async () => {
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

function content(name: string): ProjectContent {
    return { name, color: '#123456', views: [emptyCanvasView('main', 'Main')] };
}

async function openInside() {
    return store.openProject({ folder: PATH, location: LOCATION });
}

describe('a project that lives in an environment', () => {
    test('opening creates its files inside, never on the machine, and keeps its location in the registry', async () => {
        const opened = await openInside();

        expect(opened.summary).toMatchObject({ folder: PATH, name: 'web', available: true, location: LOCATION });
        expect(new Set(source.admitted)).toEqual(new Set([PATH]));
        expect(source.inside.text(`${PATH}/.ruimte/project.json`)).toContain('"version"');
        expect(source.inside.text(`${PATH}/.ruimte/private/project.json`)).toContain('"rev"');
        expect(source.inside.text(`${PATH}/.ruimte/.gitignore`)).toContain('private/');
        expect(store.locationOf(opened.summary.projectId)).toEqual(LOCATION);
        expect(store.machineFolderOf(opened.summary.projectId)).toBeNull();
        expect(store.locatedProjects()).toEqual([{ projectId: opened.summary.projectId, location: LOCATION, folder: PATH }]);
        expect(await Bun.file(join(PATH, '.ruimte', 'project.json')).exists()).toBe(false);
    });

    test('is never forgotten for a folder the machine lacks, also while its instance is stopped', async () => {
        const opened = await openInside();
        source.turn(false);

        expect(await store.forgetMissingFolders()).toEqual([]);
        expect(store.locationOf(opened.summary.projectId)).toEqual(LOCATION);
    });

    test('a second open of the same place is the same project, and a machine folder of that path is another', async () => {
        const first = await openInside();
        const again = await openInside();

        expect(again.summary.projectId).toBe(first.summary.projectId);
        expect(store.locationOf(again.summary.projectId)).toEqual(LOCATION);
    });

    test('a save writes inside and moves the rev; a stale one is refused', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        const rev = await store.save(projectId, opened.document.rev, content('web'), ['main']);

        expect(rev).toBe(opened.document.rev + 1);
        expect(source.inside.text(`${PATH}/.ruimte/project.json`)).toContain('"Main"');
        await expect(store.save(projectId, opened.document.rev, content('web'))).rejects.toMatchObject({ code: 'rev-conflict' });
    });

    test('an edit made inside is taken in through the guest watch', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        await store.save(projectId, opened.document.rev, content('web'), ['main']);
        const shared = source.inside.text(`${PATH}/.ruimte/project.json`)!;
        events.length = 0;

        source.inside.seed({ [`${PATH}/.ruimte/project.json`]: shared.replace('"Main"', '"Renamed"') });
        source.inside.touch(`${PATH}/.ruimte/project.json`);
        await watch.settle();

        const read = await store.read(projectId);
        expect(read.views[0]?.name).toBe('Renamed');
        await expect(store.save(projectId, opened.document.rev + 1, content('web'))).rejects.toMatchObject({ code: 'rev-conflict' });
    });

    test('an open project saves and hears outside edits again once its instance was replaced', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        const rev = await store.save(projectId, opened.document.rev, content('web'), ['main']);

        source.stop();
        await expect(store.save(projectId, rev, content('web'))).rejects.toMatchObject({ code: 'environment-not-ready' });
        source.start();

        const saved = await store.save(projectId, rev, content('web'));
        expect(saved).toBe(rev + 1);
        await store.revision(projectId);

        const shared = source.inside.text(`${PATH}/.ruimte/project.json`)!;
        source.inside.seed({ [`${PATH}/.ruimte/project.json`]: shared.replace('"Main"', '"Renamed"') });
        source.inside.touch(`${PATH}/.ruimte/project.json`);
        await watch.settle();
        expect((await store.read(projectId)).views[0]?.name).toBe('Renamed');
    });

    test('an edit made while the instance was away is taken in as soon as it is ready', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        const rev = await store.save(projectId, opened.document.rev, content('web'), ['main']);
        const shared = source.inside.text(`${PATH}/.ruimte/project.json`)!;

        source.stop();
        source.inside.seed({ [`${PATH}/.ruimte/project.json`]: shared.replace('"Main"', '"Renamed"') });
        source.start();

        expect(await store.revision(projectId)).toBe(rev + 1);
        expect((await store.read(projectId)).views[0]?.name).toBe('Renamed');
    });

    test('a drawing open on screen saves and hears outside edits again once its instance was replaced', async () => {
        const links = projectLinks();
        const projects = new ProjectStore(home, links, projectOverlays(home), watch);
        const drawings = new DrawingStore(projects, watch);
        links.viewFiles = () => [drawings];
        projects.useFiles(source);
        const { summary, document } = await projects.openProject({ folder: PATH, location: LOCATION });
        await projects.save(summary.projectId, document.rev, { name: 'web', color: '#123456', views: [{ kind: 'drawing', id: 'view', name: 'View' }] });
        await drawings.open(summary.projectId, 'view', 'c1');

        source.stop();
        source.start();
        // Behind the watching in the project's own turn.
        await projects.read(summary.projectId);
        expect(await drawings.save(summary.projectId, 'view', 0, { elements: [] })).toBe(1);

        const file = `${PATH}/.ruimte/private/drawings/view.json`;
        source.inside.seed({ [file]: source.inside.text(file)!.replace('"rev": 1', '"rev": 9') });
        source.inside.touch(file);
        await watch.settle();
        await expect(drawings.save(summary.projectId, 'view', 1, { elements: [] })).rejects.toMatchObject({ code: 'rev-conflict' });
        expect(await drawings.save(summary.projectId, 'view', 9, { elements: [] })).toBe(10);
        projects.closeAll();
        drawings.closeAll();
    });

    test('a project of an instance that was not ready at the start is indexed once it is', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        await store.save(projectId, opened.document.rev, content('web'), ['main']);
        store.closeAll();

        const restarted = new ProjectStore(home, projectLinks(), projectOverlays(home), watch);
        source.stop();
        restarted.useFiles(source);
        await restarted.warmIndex();
        expect(restarted.index.has(projectId)).toBe(false);

        source.start();
        // Behind the reading in the project's own turn.
        await restarted.read(projectId);
        expect(restarted.index.has(projectId)).toBe(true);
        restarted.closeAll();
    });

    test('a save whose guest ended after its intent was written keeps what it bound, since the next read recovers it', async () => {
        const opened = await openInside();
        const projectId = opened.summary.projectId;
        const other = 'machine-two';
        const main = emptyCanvasView('main', 'Main');
        const node = { id: 'node-1', kind: 'terminal' as const, x: 0, y: 0, w: 400, h: 300, title: 'Shell', machine: other };
        const write = source.inside.write.bind(source.inside);
        source.inside.write = async (path, bytes, options) => {
            await write(path, bytes, options);
            if (path.endsWith('pending-save.json')) {
                source.stop();
            }
        };

        await expect(
            store.save(projectId, opened.document.rev, { name: 'web', color: '#123456', views: [{ ...main, nodes: [node] }] } as ProjectContent)
        ).rejects.toBeDefined();
        expect(store.remote.machineOf(projectId, 'node-1')).toBe(other);
    });

    test('an instance that is not ready refuses the open with the reason and starts nothing', async () => {
        source.ready = false;

        await expect(openInside()).rejects.toMatchObject({ code: 'environment-not-ready' });
        expect(source.admitted).toEqual([]);
    });

    test('the list shows it unavailable while its instance is not ready, without reaching inside', async () => {
        const opened = await openInside();
        store.release(opened.summary.projectId);
        source.turn(false);

        const [summary] = await store.list();
        expect(summary).toMatchObject({ projectId: opened.summary.projectId, available: false, location: LOCATION });
        // The list asks a running instance to become ready, which never starts a stopped one.
        expect(new Set(source.prepared)).toEqual(new Set([locationKey(PLACE)]));
        await expect(store.openProject({ projectId: opened.summary.projectId })).rejects.toMatchObject({ code: 'environment-not-ready' });
        await expect(store.read(opened.summary.projectId)).rejects.toMatchObject({ code: 'environment-not-ready' });
    });

    test('registering a folder of a stopped instance reaches nothing inside, and the project opens by its id once it runs', async () => {
        source.ready = false;

        const summary = await store.register({ folder: `${PATH}/`, location: LOCATION });
        expect(summary).toMatchObject({ folder: PATH, name: 'web', available: false, location: LOCATION });
        expect(summary.closedAt).not.toBeNull();
        expect(source.admitted).toEqual([]);
        expect(source.inside.text(`${PATH}/.ruimte/project.json`)).toBeNull();
        expect(store.locationOf(summary.projectId)).toMatchObject(PLACE);
        // The same place is the same project.
        expect((await store.register({ folder: PATH, location: LOCATION })).projectId).toBe(summary.projectId);
        await expect(store.register({ folder: 'workspaces/web', location: LOCATION })).rejects.toMatchObject({ code: 'folder-not-found' });

        source.turn(true);
        const opened = await store.openProject({ projectId: summary.projectId });
        expect(opened.summary).toMatchObject({ projectId: summary.projectId, available: true, closedAt: null });
        expect(source.inside.text(`${PATH}/.ruimte/project.json`)).not.toBeNull();
    });

    test('a registered path that is no folder inside is refused at its open, and nothing is made there', async () => {
        const summary = await store.register({ folder: '/workspaces/typo', location: LOCATION });

        await expect(store.openProject({ projectId: summary.projectId })).rejects.toMatchObject({ code: 'folder-not-found' });
        expect(source.inside.text('/workspaces/typo/.ruimte/project.json')).toBeNull();
    });

    test('what was deleted inside goes from the trash of each root after its time, at an open and at a close', async () => {
        const longAgo = '2001-01-01T00-00-00.000Z-0a1b2c3d';
        const recent = '2026-01-30T00-00-00.000Z-0a1b2c3d';
        const trashes = [PATH, insideWorktreeRoot(PATH)].map(insideTrashOf);
        const fill = () => {
            for (const trash of trashes) {
                source.inside.seed({ [`${trash}/${longAgo}/old.txt`]: 'old', [`${trash}/${recent}/new.txt`]: 'new' });
            }
        };
        const left = () => trashes.flatMap((trash) => [source.inside.exists(`${trash}/${longAgo}`), source.inside.exists(`${trash}/${recent}`)]);

        const links = projectLinks();
        links.now = () => Date.UTC(2026, 0, 31);
        const projects = new ProjectStore(home, links, projectOverlays(home), watch);
        projects.useFiles(source);

        fill();
        const { summary } = await projects.openProject({ folder: PATH, location: LOCATION });
        await settle();
        expect(left()).toEqual([false, true, false, true]);

        fill();
        await projects.closeProject(summary.projectId, 'c1');
        expect(left()).toEqual([false, true, false, true]);
    });

    test('deleting it with its files leaves what the person deleted from it, still out of git', async () => {
        const { summary } = await openInside();
        const trashed = `${insideTrashOf(PATH)}/2026-01-01T00-00-00.000Z-0a1b2c3d/notes.txt`;
        source.inside.seed({ [trashed]: 'mine' });

        await store.delete(summary.projectId, true);

        expect(source.inside.text(trashed)).toBe('mine');
        expect(source.inside.text(`${PATH}/.ruimte/.gitignore`)).toContain('private/');
        expect(source.inside.exists(`${PATH}/.ruimte/project.json`)).toBe(false);
        expect(source.inside.exists(`${PATH}/.ruimte/private/project.json`)).toBe(false);
    });

    test('deleting it with its files leaves no folder of Ruimte behind when nothing was in its trash', async () => {
        const { summary } = await openInside();

        await store.delete(summary.projectId, true);

        expect(source.inside.exists(`${PATH}/.ruimte`)).toBe(false);
        expect(source.inside.text(`${PATH}/README.md`)).toBe('hello');
    });

    test('a client holding it holds no folder on the machine', async () => {
        const opened = await openInside();
        store.hold('c1', opened.summary.projectId, { startsLaunches: false });

        expect(await store.heldFolders('c1')).toEqual([]);
        expect(store.holdsProject('c1', opened.summary.projectId)).toBe(true);
    });

    test('a client holding a folder of the machine does not hold the project at the same path inside', async () => {
        const folder = join(root, 'app');
        await mkdir(folder);
        source.inside.seed({ [`${folder}/README.md`]: '' });
        const here = await store.openProject({ folder });
        const inside = await store.openProject({ folder, location: LOCATION });
        store.hold('c1', here.summary.projectId, { startsLaunches: false });

        expect(store.holdsProject('c1', here.summary.projectId)).toBe(true);
        expect(store.holdsProject('c1', inside.summary.projectId)).toBe(false);
    });

    test('a folder that is not there inside is refused, or made when asked', async () => {
        await expect(store.openProject({ folder: '/workspaces/none', location: LOCATION })).rejects.toMatchObject({ code: 'folder-not-found' });

        const made = await store.openProject({ folder: '/workspaces/new', location: LOCATION, createFolder: true });
        expect(made.summary.folder).toBe('/workspaces/new');
        expect(source.inside.exists('/workspaces/new/.ruimte/project.json')).toBe(true);
    });
});

test('the work of a project runs where its source says, apart from its files', async () => {
    const { summary } = await store.openProject({ folder: PATH, location: LOCATION });
    const inside = new FakeProjectFs({ place: { kind: 'mounted', id: projectKey(summary.projectId), life: 1 } });
    let lookup: FsLookup = { kind: 'ready', fs: inside };

    expect(store.workFsOf(summary.projectId)).toBe(store.fsOf(summary.projectId));
    store.useWork({ now: () => lookup });
    expect(store.workFsOf(summary.projectId)).toBe(inside);
    lookup = { kind: 'not-ready', reason: 'the container is stopped' };
    expect(() => store.workFsOf(summary.projectId)).toThrow('the container is stopped');
    expect(store.worksOnMachine(summary.projectId)).toBe(false);
});

test('a project on the machine works there only while its source says so', async () => {
    const folder = join(root, 'here');
    await mkdir(folder);
    const { summary } = await store.openProject({ folder });
    let lookup: FsLookup = { kind: 'ready', fs: hostFs };

    store.useWork({ now: () => lookup });
    expect(store.worksOnMachine(summary.projectId)).toBe(true);
    lookup = { kind: 'ready', fs: new FakeProjectFs({ place: { kind: 'mounted', id: projectKey(summary.projectId), life: 1 } }) };
    expect(store.worksOnMachine(summary.projectId)).toBe(false);
    lookup = { kind: 'not-ready', reason: 'the container is stopped' };
    expect(store.worksOnMachine(summary.projectId)).toBe(false);
});
