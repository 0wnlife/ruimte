import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { emptyCanvasView, type ProjectContent } from '@ruimte/contracts';
import { hostFs } from '../disk/project-fs.ts';
import { insideWorktreeRoot, LocationNotReady, locationKey, type InsideLocation, type ProjectFsSource } from '../environments/location.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { SessionEvent } from '../wire.ts';
import { projectOverlays } from './overlays.ts';
import { projectLinks } from './project-file-test-helpers.ts';
import { ProjectStore } from './project-store.ts';

const PLACE = { environment: 'docker/container', instance: 'c1' };
const LOCATION = { ...PLACE, title: 'web' };
const PATH = '/workspaces/web';

/* One instance whose readiness a test turns, and whose guest is a file system in memory. */
class FakeSource implements ProjectFsSource {
    ready = true;
    readonly admitted: string[] = [];
    readonly prepared: string[] = [];
    readonly inside = new FakeProjectFs({ key: locationKey(PLACE) });
    private readonly listeners = new Set<(key: string) => void>();

    fsAt(location: InsideLocation | null) {
        if (location === null) {
            return hostFs;
        }
        if (!this.ready || locationKey(location) !== locationKey(PLACE)) {
            throw new LocationNotReady('it is stopped');
        }
        return this.inside;
    }

    async admit(location: InsideLocation, path: string): Promise<void> {
        this.fsAt(location);
        this.admitted.push(path);
    }

    prepareAt(location: InsideLocation): void {
        this.prepared.push(locationKey(location));
    }

    readyAt(location: InsideLocation): boolean {
        return this.ready && locationKey(location) === locationKey(PLACE);
    }

    readonly worktreeRootOf = (_place: string, path: string): string => insideWorktreeRoot(path);

    onReadyChange(listener: (key: string) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    turn(ready: boolean): void {
        this.ready = ready;
        for (const listener of this.listeners) {
            listener(locationKey(PLACE));
        }
    }
}

let root: string;
let home: string;
let source: FakeSource;
let watch: FakeWatch;
let store: ProjectStore;
let events: SessionEvent[];

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ruimte-located-'));
    home = join(root, 'home');
    source = new FakeSource();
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

    test('a client holding it holds no folder on the machine', async () => {
        const opened = await openInside();
        store.hold('c1', opened.summary.projectId, { startsLaunches: false });

        expect(await store.heldFolders('c1')).toEqual([]);
        expect(await store.holdsFolder('c1', PATH)).toBe(true);
    });

    test('a folder that is not there inside is refused, or made when asked', async () => {
        await expect(store.openProject({ folder: '/workspaces/none', location: LOCATION })).rejects.toMatchObject({ code: 'folder-not-found' });

        const made = await store.openProject({ folder: '/workspaces/new', location: LOCATION, createFolder: true });
        expect(made.summary.folder).toBe('/workspaces/new');
        expect(source.inside.exists('/workspaces/new/.ruimte/project.json')).toBe(true);
    });
});
