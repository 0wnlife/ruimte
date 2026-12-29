import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeInsideProject, type FakeInsideProject } from './inside-lookup-test-helpers.ts';
import { findAt, insidePlaceAt, insideRootsOf, isGone, namedInside, realAt, runsInside } from './inside-lookup.ts';

let root: string;
let app: FakeInsideProject;
let twin: FakeInsideProject;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-lookup-')));
    app = fakeInsideProject('app', join(root, 'app'), { '/workspaces/app.worktrees/fix/a.txt': 'of app' });
    twin = fakeInsideProject('twin', join(root, 'twin'), {
        '/workspaces/app.worktrees/fix/a.txt': 'of twin',
        '/workspaces/app.worktrees/fix/b.txt': 'only here'
    });
});

afterEach(async () => {
    app.stop();
    twin.stop();
    await rm(root, { recursive: true, force: true });
});

describe('a path that exists only inside', () => {
    test('leads to the project it names, also where another has the same path inside', async () => {
        const file = '/workspaces/app.worktrees/fix/a.txt';

        expect((await insidePlaceAt(app.at(file)))?.projectId).toBe('app');
        expect((await insidePlaceAt(twin.at(file)))?.projectId).toBe('twin');
        expect((await findAt(twin.at('/workspaces/app.worktrees/fix/b.txt')))?.stat.kind).toBe('file');
        expect(await findAt(app.at('/workspaces/app.worktrees/fix/b.txt'))).toBeNull();
    });

    test('is gone only once the environment says so, never because it cannot be asked', async () => {
        expect(await isGone(app.at('/workspaces/app.worktrees/fix'))).toBe(false);
        expect(await isGone(app.at('/workspaces/app.worktrees/other'))).toBe(true);

        app.refuse('Box is stopped');

        expect(await isGone(app.at('/workspaces/app.worktrees/other'))).toBe(false);
        await expect(realAt(app.at('/workspaces/app.worktrees/fix'))).rejects.toThrow('Box is stopped');
    });

    test('leads nowhere once no project runs there', async () => {
        const file = app.at('/workspaces/app.worktrees/fix/a.txt');

        app.stop();

        await expect(insidePlaceAt(file)).rejects.toMatchObject({ code: 'project-not-found' });
    });
});

test('a path an agent names as it sees it inside goes by its folder here, or by its own spelling where only the environment has it', () => {
    const folder = join(root, 'app');

    expect(namedInside(folder, '/workspaces/app/src/a.ts')).toEqual({ kind: 'inside', path: join(folder, 'src', 'a.ts') });
    expect(namedInside(folder, '/workspaces/app.worktrees/fix')).toEqual({ kind: 'inside', path: app.at('/workspaces/app.worktrees/fix') });
    expect(namedInside(folder, 'src/a.ts')).toEqual({ kind: 'here' });
    expect(namedInside(folder, 'src/../../app/a.ts')).toEqual({ kind: 'here' });
    expect(namedInside(folder, '../app.worktrees/fix')).toEqual({ kind: 'inside', path: app.at('/workspaces/app.worktrees/fix') });
    expect(namedInside(folder, '../a.ts', join(folder, 'src'))).toEqual({ kind: 'here' });
    expect(namedInside(folder, '../../a.ts', join(folder, 'src'))).toEqual({ kind: 'inside', path: app.at('/workspaces/a.ts') });
    expect(namedInside(folder, '../../a.ts', join(root, 'elsewhere', 'src'))).toEqual({ kind: 'inside', path: null });
    expect(namedInside(join(root, 'elsewhere'), '../a.ts')).toEqual({ kind: 'here' });
    expect([runsInside(folder), runsInside(join(root, 'elsewhere'))]).toEqual([true, false]);
    expect(namedInside(folder, app.at('/workspaces/app.worktrees/fix'))).toEqual({ kind: 'here' });
    expect(namedInside(join(root, 'elsewhere'), '/workspaces/app/src/a.ts')).toEqual({ kind: 'here' });
    expect(insideRootsOf(folder)).toEqual([app.at('/workspaces/app.worktrees')]);

    app.refuse('Box is stopped');

    expect(namedInside(folder, '/workspaces/app/src/a.ts')).toEqual({ kind: 'not-ready', reason: 'Box is stopped' });
    expect(namedInside(folder, '../a.ts')).toEqual({ kind: 'not-ready', reason: 'Box is stopped' });
    expect(namedInside(folder, 'src/a.ts')).toEqual({ kind: 'here' });
    expect(runsInside(folder)).toBe(true);
});
