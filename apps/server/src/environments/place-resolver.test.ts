import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectKey } from '../disk/place-key.ts';
import { EnvironmentBindings } from './bindings.ts';
import type { Mount } from './boot.ts';
import { PlaceResolver, type KnownPlaces } from './place-resolver.ts';
import type { PlaceLookup, Placement } from './placement.ts';
import type { StartOwner } from './start-owner.ts';
import { EnvironmentUnits, type LocatedProject } from './units.ts';

const P1: StartOwner = { kind: 'project', projectId: 'p1' };

let root: string;
let project: string;
let worktrees: string;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-places-')));
    project = join(root, 'project');
    worktrees = join(root, 'worktrees');
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(join(worktrees, 'a', 'web'), { recursive: true });
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

/* A resolver over these bindings and projects inside, with nothing made ready. */
function resolver(bindings: EnvironmentBindings, located: LocatedProject[] = [], known: Partial<KnownPlaces> = {}): PlaceResolver {
    return new PlaceResolver(bindings, new EnvironmentUnits(bindings, () => located), {
        prepared: () => undefined,
        failure: () => undefined,
        title: () => '',
        livesAt: () => ({ missing: '' }),
        ...known
    });
}

/* A resolver whose p1 runs in Docker, ready with these mounts. */
function bound(mounts: Mount[] = [{ host: project, inside: '/app' }], known: Partial<KnownPlaces> = {}): PlaceResolver {
    const bindings = new EnvironmentBindings(undefined);
    bindings.set('p1', 'docker/container');

    return resolver(bindings, [], {
        prepared: (key) => (key === projectKey('p1') ? ({ mounts } as unknown as Placement) : undefined),
        title: () => 'Docker',
        ...known
    });
}

function cwdOf(place: PlaceLookup): string {
    return place.kind === 'inside' ? place.cwd : place.kind;
}

test('a folder goes by its real path, whatever link it was reached through', async () => {
    const alias = join(root, 'alias');
    await symlink(project, alias);

    expect(cwdOf(bound().placeNow({ owner: P1, cwd: join(alias, 'src') }))).toBe('/app/src');
});

test('a link in the project that leads out of it starts nothing on the machine', async () => {
    await mkdir(join(root, 'other'));
    await symlink(join(root, 'other'), join(project, 'way-out'));

    expect(bound().placeNow({ owner: P1, cwd: join(project, 'way-out') })).toMatchObject({
        kind: 'blocked',
        reason: expect.stringContaining('is not shared with Docker')
    });
});

test('a worktree runs inside where its folder is mounted, whatever its `.git` says or whether it is there', async () => {
    const places = bound([
        { host: project, inside: '/app' },
        { host: worktrees, inside: '/worktrees' }
    ]);
    const web = join(worktrees, 'a', 'web');

    expect(cwdOf(places.placeNow({ owner: P1, cwd: web }))).toBe('/worktrees/a/web');
    // What a process inside can write: a `.git` that names another repository, in the worktree and in a folder of it.
    await writeFile(join(worktrees, 'a', '.git'), 'gitdir: /somewhere/else/.git/worktrees/a\n');
    await mkdir(join(web, '.git'));
    expect(cwdOf(places.placeNow({ owner: P1, cwd: web }))).toBe('/worktrees/a/web');
    expect(cwdOf(places.placeNow({ owner: P1, cwd: worktrees }))).toBe('/worktrees');
});

test('a worktree whose folder is not mounted is blocked, its root and a link in it too', async () => {
    const places = bound();
    await symlink(root, join(worktrees, 'a', 'up'));

    for (const cwd of [worktrees, join(worktrees, 'a'), join(worktrees, 'a', 'web'), join(worktrees, 'a', 'up')]) {
        expect(places.placeNow({ owner: P1, cwd }).kind).toBe('blocked');
    }
});

test('a folder that cannot be read is blocked, never on the machine', async () => {
    const loop = join(project, 'loop');
    await symlink(loop, loop);

    expect(bound().placeNow({ owner: P1, cwd: join(project, 'gone') })).toMatchObject({
        kind: 'blocked',
        reason: expect.stringContaining('cannot tell where')
    });
    expect(bound().placeNow({ owner: P1, cwd: loop }).kind).toBe('blocked');
});

test('another project runs on the machine, also in a folder of the bound one', () => {
    expect(bound().placeNow({ owner: { kind: 'project', projectId: 'p2' }, cwd: join(project, 'src') })).toEqual({ kind: 'machine' });
});

test('a start of no project runs on the machine, and one whose project is not known only where nothing may run inside', () => {
    const nothingBound = resolver(new EnvironmentBindings(undefined));

    expect(bound().placeNow({ owner: { kind: 'none' }, cwd: project })).toEqual({ kind: 'machine' });
    expect(nothingBound.placeNow({ owner: { kind: 'unknown' }, cwd: project })).toEqual({ kind: 'machine' });
    expect(bound().placeNow({ owner: { kind: 'unknown' }, cwd: root }).kind).toBe('blocked');
});

test('one whose project is not known is blocked too while a project lives inside an environment', () => {
    const places = resolver(new EnvironmentBindings(undefined), [
        { projectId: 'in1', location: { environment: 'docker/container', instance: 'box' }, folder: '/workspaces/app' }
    ]);

    expect(places.placeNow({ owner: { kind: 'unknown' }, cwd: project }).kind).toBe('blocked');
});

test('a bindings file that will not read blocks every project, and is never written over', async () => {
    const path = join(root, 'environments.json');
    await writeFile(path, '{ "p1": ');
    const bindings = new EnvironmentBindings(path);
    const places = resolver(bindings);

    for (const owner of [P1, { kind: 'project', projectId: 'p2' }, { kind: 'unknown' }] satisfies StartOwner[]) {
        expect(places.placeNow({ owner, cwd: project })).toMatchObject({ kind: 'blocked', reason: expect.stringContaining(path) });
    }
    expect(places.placeNow({ owner: { kind: 'none' }, cwd: project })).toEqual({ kind: 'machine' });
    expect(() => bindings.set('p2', 'docker/container')).toThrow('cannot be read');
    expect(() => bindings.set('p1', null)).toThrow('cannot be read');
    expect(await readFile(path, 'utf8')).toBe('{ "p1": ');
});

test('a bindings file that is not there is an empty one', async () => {
    const path = join(root, 'environments.json');
    const bindings = new EnvironmentBindings(path);

    expect(bindings.unreadable).toBeNull();
    bindings.set('p1', 'docker/container');
    expect(new EnvironmentBindings(path).of('p1')).toBe('docker/container');
});
