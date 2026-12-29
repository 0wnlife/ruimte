import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ENVIRONMENT_COPY_NOTE_DETAIL, MAX_ENVIRONMENT_COPY_NOTES, EnvironmentCopiesSchema, type EnvironmentCopy } from '@ruimte/contracts';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { copiesOf } from './copies-list.ts';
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

function sharedSet(env: Record<string, string> = {}): SharedSet {
    return new SharedSet({
        path,
        home,
        env,
        platform: 'linux',
        ruimteHome: join(home, '.ruimte'),
        accounts: () => ['.claude', '.claude-work'].map((name) => ({ kind: 'claude', title: 'Claude Code', folder: join(home, name) }))
    });
}

async function copied(shared: SharedSet, projectId = 'p1'): Promise<string[]> {
    return (await shared.homeOf(projectId)).map((copy) => copy.at);
}

async function skipped(shared: SharedSet, at: string, projectId = 'p1'): Promise<string[] | undefined> {
    return (await shared.homeOf(projectId)).find((copy) => copy.at === at)?.skip.toSorted();
}

async function notes(shared: SharedSet, id: string, projectId: string | null = null): Promise<EnvironmentCopy['notes']> {
    return (await copiesOf(shared, projectId)).items.find((item) => item.id === id)?.notes;
}

async function accountIds(shared: SharedSet): Promise<string[]> {
    return (await copiesOf(shared, null)).items.filter((item) => item.kind === 'account').map((item) => item.id);
}

test('git, gh, ssh and the accounts are on by default, everything else is off', async () => {
    const shared = sharedSet();

    expect((await copiesOf(shared, null)).items.filter((item) => item.on).map((item) => item.id)).toEqual([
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
    expect((await copiesOf(shared, 'p1')).items.find((item) => item.id === 'own:notes')).toMatchObject({
        kind: 'own',
        on: true,
        machine: false,
        removable: true
    });
    expect((await copiesOf(shared, null)).items.some((item) => item.kind === 'own')).toBe(false);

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
    expect(await notes(shared, 'own:notes')).toEqual([{ code: 'kept', detail: join(home, 'notes') }]);
});

describe('a folder that holds other items of the list', () => {
    beforeEach(async () => {
        await Promise.all(['gh', 'gcloud', 'composer', 'other'].map((name) => mkdir(join(home, '.config', name), { recursive: true })));
    });

    test('leaves out what is off below it, and what an item that is on leaves out itself', async () => {
        const shared = sharedSet();
        await shared.add(null, '~/.config');
        shared.set(null, 'gcloud', true);
        shared.set(null, 'gh', false);
        const skip = await skipped(shared, '.config');

        expect(skip).toEqual(expect.arrayContaining(['gh', 'gcloud/logs', 'composer/auth.json', 'nvim']));
        expect(skip).not.toContain('gcloud');
        expect(skip).not.toContain('git');
        expect(await copied(shared)).toEqual(expect.arrayContaining(['.config', '.config/gcloud']));
    });

    test('leaves out for a project what it turned off while the machine has it on', async () => {
        const shared = sharedSet();
        await shared.add(null, '~/.config');
        shared.set('p1', 'gh', false);

        expect(await skipped(shared, '.config', 'p1')).toContain('gh');
        expect(await skipped(shared, '.config', 'p2')).not.toContain('gh');
    });

    test('knows an item by its real place too, whichever of the two is a link', async () => {
        const shared = sharedSet();
        const dotfiles = join(home, 'dotfiles');
        await mkdir(join(dotfiles, 'secret'), { recursive: true });
        await rm(join(home, '.config', 'gh'), { recursive: true });
        await symlink(join(dotfiles, 'secret'), join(home, '.config', 'gh'));
        await symlink(join(home, '.config'), join(home, 'settings'));
        await shared.add(null, dotfiles);
        await shared.add(null, '~/settings');
        shared.set(null, 'gh', false);

        expect(await skipped(shared, 'dotfiles')).toEqual(['secret']);
        expect(await skipped(shared, 'settings')).toContain('gh');
    });

    test('leaves out what would land in the place of an item that comes from elsewhere, on or off', async () => {
        const xdg = join(home, 'xdg');
        await Promise.all(['gh', 'git'].map((name) => mkdir(join(xdg, name), { recursive: true })));
        await mkdir(join(home, '.config', 'git'));
        // The very folder that `nvim` comes from, so there is nothing older to keep out.
        await mkdir(join(xdg, 'nvim'));
        await symlink(join(xdg, 'nvim'), join(home, '.config', 'nvim'));
        const shared = sharedSet({ XDG_CONFIG_HOME: xdg });
        await shared.add(null, '~/.config');
        shared.set(null, 'nvim', true);
        shared.set('p1', 'gh', false);

        for (const projectId of ['p1', 'p2']) {
            const skip = await skipped(shared, '.config', projectId);

            expect(skip).toEqual(expect.arrayContaining(['gh', 'git']));
            expect(skip).not.toContain('nvim');
        }
        expect((await shared.homeOf('p1')).some(({ item }) => item === 'gh')).toBe(false);
        expect((await shared.homeOf('p2')).find(({ item }) => item === 'gh')).toMatchObject({ host: join(xdg, 'gh'), at: '.config/gh' });
    });

    test('leaves out an item that is on and refused', async () => {
        const shared = sharedSet();
        const bound = join(home, 'bound');
        await mkdir(join(bound, 'gh'), { recursive: true });
        await rm(join(home, '.config', 'gh'), { recursive: true });
        await symlink(join(bound, 'gh'), join(home, '.config', 'gh'));
        await shared.add(null, '~/.config');
        const minded = provideInsideFolders({ folders: () => [bound], worktreeFolders: () => [] });

        try {
            expect(await skipped(shared, '.config')).toContain('gh');
        } finally {
            minded();
        }
    });

    test('a path of their own in an item that is off is copied, and both say so', async () => {
        const shared = sharedSet();
        const [gh, hosts] = [join(home, '.config', 'gh'), join(home, '.config', 'gh', 'hosts.yml')];
        await writeFile(hosts, '');
        await shared.add(null, hosts);
        expect(await notes(shared, 'own:.config/gh/hosts.yml', 'p1')).toEqual([]);
        shared.set('p1', 'gh', false);

        expect(await copied(shared, 'p1')).toContain('.config/gh/hosts.yml');
        expect(await notes(shared, 'own:.config/gh/hosts.yml', 'p1')).toEqual([{ code: 'within', detail: gh }]);
        expect(await notes(shared, 'gh', 'p1')).toEqual([{ code: 'through', detail: hosts }]);
        expect(await notes(shared, 'gh')).toEqual([]);
    });
});

test('a path a project adds itself is on, whatever it chose about it while the machine had it', async () => {
    const shared = sharedSet();
    await shared.add(null, '~/notes');
    shared.set('p1', 'own:notes', false);
    shared.remove(null, 'own:notes');
    await shared.add('p1', '~/notes');

    expect(await copied(shared, 'p1')).toContain('notes');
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
        // Not read either: a process inside may have put any file there. The helper in it would be a note of its own.
        await writeFile(join(dotfiles, 'gitconfig'), '[credential]\n    helper = osxkeychain\n');
        expect(await notes(shared, 'git')).toEqual([{ code: 'written', detail: dotfiles }]);
        expect(await notes(shared, 'ssh')).toEqual([]);
    } finally {
        minded();
    }
});

test('copies nothing while its file will not read, and never writes over it', async () => {
    await writeFile(path, '{ "machine": ');
    const shared = sharedSet();

    expect(await copied(shared)).toEqual([]);
    expect(shared.sharesAccount('p1', join(home, '.claude'))).toBe(false);
    expect((await copiesOf(shared, null)).unreadable).toContain(path);
    expect(() => shared.set(null, 'ssh', false)).toThrow('cannot be read');
    expect(await readFile(path, 'utf8')).toBe('{ "machine": ');
});

test('reads no settings that are no plain file or too large, and keeps the notes within what a client takes', async () => {
    const config = join(home, '.gitconfig');
    const helper = '[credential]\n    helper = osxkeychain\n';

    await writeFile(config, `${helper}${'#'.repeat(256 * 1024)}`);
    expect(await notes(sharedSet(), 'git')).toEqual([]);
    await rm(config);
    await mkdir(config);
    expect(await notes(sharedSet(), 'git')).toEqual([]);

    await writeFile(
        join(home, '.ssh', 'config'),
        [`IdentityFile /${'k'.repeat(5000)}`, ...Array.from({ length: 300 }, (_, i) => `IdentityFile /keys/${i}`)].join('\n')
    );
    const listed = await copiesOf(sharedSet(), null);
    const ssh = listed.items.find((item) => item.id === 'ssh')?.notes;

    expect(ssh).toHaveLength(MAX_ENVIRONMENT_COPY_NOTES);
    expect(ssh?.[0]?.detail).toHaveLength(MAX_ENVIRONMENT_COPY_NOTE_DETAIL);
    expect(EnvironmentCopiesSchema.safeParse(listed).success).toBe(true);
});

test('says beside the git settings what will not work inside', async () => {
    expect((await copiesOf(sharedSet(), null)).items.find((item) => item.id === 'git')?.notes).toEqual([{ code: 'helper', detail: 'osxkeychain' }]);
});

test('every place inside is one of the home folder there, on each system', () => {
    for (const platform of ['linux', 'darwin', 'win32']) {
        const paths = homeCatalog({ home, env: {}, platform }).flatMap((item) => item.paths);

        expect(paths.every(({ at }) => at.startsWith('.') && !at.includes('..') && !at.includes('\\'))).toBe(true);
    }
});
