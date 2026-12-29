import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { homeCatalog } from './home-catalog.ts';
import { SharedSet } from './shared-set.ts';

let home: string;
let path: string;

beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-shared-set-')));
    path = join(home, '.ruimte', 'environment-copies.json');
    await Promise.all(['.ruimte', '.ssh', '.aws', '.claude', '.claude-work', 'notes'].map((name) => mkdir(join(home, name))));
    await writeFile(join(home, '.gitconfig'), '[credential]\n    helper = osxkeychain\n');
    await writeFile(join(home, '.npmrc'), '');
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

function sharedSet(): SharedSet {
    return new SharedSet({
        path,
        home,
        env: {},
        platform: 'linux',
        ruimteHome: join(home, '.ruimte'),
        accounts: () => ['.claude', '.claude-work'].map((name) => ({ kind: 'claude', title: 'Claude Code', folder: join(home, name) }))
    });
}

async function copied(shared: SharedSet, projectId = 'p1'): Promise<string[]> {
    return (await shared.homeOf(projectId)).map((copy) => copy.at);
}

async function accountIds(shared: SharedSet): Promise<string[]> {
    return (await shared.list(null)).items.filter((item) => item.kind === 'account').map((item) => item.id);
}

test('git, gh, ssh and the accounts are on by default, everything else is off', async () => {
    const shared = sharedSet();

    expect((await shared.list(null)).items.filter((item) => item.on).map((item) => item.id)).toEqual([
        'accounts',
        ...(await accountIds(shared)),
        'git',
        'gh',
        'ssh'
    ]);
    // Only what is there.
    expect(await copied(shared)).toEqual(['.gitconfig', '.ssh']);
    expect(shared.sharesAccount('p1', join(home, '.claude'))).toBe(true);
});

test('a project leaves out and adds for itself alone, and follows the machine again once it chose the same', async () => {
    const shared = sharedSet();
    shared.set(null, 'npm', true);
    shared.set('p1', 'ssh', false);
    shared.set('p1', 'aws', true);
    await shared.add('p1', join(home, 'notes'));

    expect(await copied(shared, 'p1')).toEqual(['.gitconfig', '.npmrc', '.aws', 'notes']);
    expect(await copied(shared, 'p2')).toEqual(['.gitconfig', '.ssh', '.npmrc']);
    expect((await shared.list('p1')).items.find((item) => item.id === 'own:notes')).toMatchObject({ kind: 'own', on: true, machine: false, removable: true });
    expect((await shared.list(null)).items.some((item) => item.kind === 'own')).toBe(false);

    shared.set('p1', 'ssh', true);
    shared.set(null, 'ssh', false);
    expect(await copied(shared, 'p1')).not.toContain('.ssh');

    // As the next daemon reads it.
    expect(await copied(sharedSet(), 'p1')).toEqual(['.gitconfig', '.npmrc', '.aws', 'notes']);
});

test('each account can be off on its own, and a choice for all of them replaces those', async () => {
    const shared = sharedSet();
    const [first] = await accountIds(shared);
    const shares = (projectId: string) => ['.claude', '.claude-work'].map((name) => shared.sharesAccount(projectId, join(home, name)));

    shared.set(null, first!, false);
    expect(shares('p1')).toEqual([false, true]);
    shared.set('p1', first!, true);
    expect([shares('p1'), shares('p2')]).toEqual([
        [true, true],
        [false, true]
    ]);
    shared.set('p1', 'accounts', false);
    expect(shares('p1')).toEqual([false, false]);
    shared.set(null, 'accounts', true);
    expect(shares('p2')).toEqual([true, true]);
});

test('takes only what is in the home folder, and never the accounts or the data of Ruimte', async () => {
    const shared = sharedSet();
    await symlink(join(home, '.ruimte'), join(home, 'notes', 'link'));

    for (const refused of [
        'notes',
        '/etc/hosts',
        home,
        join(home, 'gone'),
        join(home, '.ruimte'),
        join(home, '.claude', 'x'),
        join(home, 'notes', 'link'),
        '~/.gitconfig'
    ]) {
        await expect(shared.add(null, refused)).rejects.toThrow();
    }

    await shared.add(null, '~/notes');
    await expect(shared.add('p1', '~/notes')).rejects.toThrow('on the list already');
    expect(await copied(shared)).toContain('notes');
    shared.remove(null, 'own:notes');
    expect(await copied(shared)).not.toContain('notes');
    expect(() => shared.set(null, 'own:notes', true)).toThrow('not on the list');
});

test('leaves out what became a way to the data of Ruimte since it was added', async () => {
    const shared = sharedSet();
    await shared.add(null, join(home, 'notes'));
    await rm(join(home, 'notes'), { recursive: true });
    await symlink(join(home, '.ruimte'), join(home, 'notes'));

    expect(await copied(shared)).not.toContain('notes');
});

test('leaves out what a process inside can swap for a link, but not a folder that is mounted itself', async () => {
    const shared = sharedSet();
    const dotfiles = join(home, 'dotfiles');
    await mkdir(dotfiles);
    await writeFile(join(dotfiles, 'gitconfig'), '');
    await rm(join(home, '.gitconfig'));
    await symlink(join(dotfiles, 'gitconfig'), join(home, '.gitconfig'));
    expect(await copied(shared)).toEqual(['.gitconfig', '.ssh']);

    const minded = provideInsideFolders({ folders: () => [dotfiles, join(home, '.ssh')], worktreeFolders: () => [] });

    try {
        expect(await copied(shared)).toEqual(['.ssh']);
    } finally {
        minded();
    }
});

test('copies nothing while its file will not read, and never writes over it', async () => {
    await writeFile(path, '{ "machine": ');
    const shared = sharedSet();

    expect(await copied(shared)).toEqual([]);
    expect(shared.sharesAccount('p1', join(home, '.claude'))).toBe(false);
    expect((await shared.list(null)).unreadable).toContain(path);
    expect(() => shared.set(null, 'ssh', false)).toThrow('cannot be read');
    expect(await readFile(path, 'utf8')).toBe('{ "machine": ');
});

test('says beside the git settings what will not work inside', async () => {
    expect((await sharedSet().list(null)).items.find((item) => item.id === 'git')?.notes).toEqual([{ code: 'helper', detail: 'osxkeychain' }]);
});

test('every place inside is one of the home folder there, on each system', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
        const paths = homeCatalog({ home, env: {}, platform }).flatMap((item) => item.paths);

        expect(paths.every(({ at }) => at.startsWith('.') && !at.includes('..') && !at.includes('\\'))).toBe(true);
    }
});
