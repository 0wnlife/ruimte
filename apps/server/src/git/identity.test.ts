import { expect, test } from 'bun:test';
import { ProjectFsError } from '../disk/fs-error.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import { IdentityReader, withoutCredentials } from './identity.ts';

test('a URL loses the user and the password it carried', () => {
    expect(withoutCredentials('https://ada:secret@example.com/owner/repo.git')).toBe('https://example.com/owner/repo.git');
    expect(withoutCredentials('https://token@example.com/owner/repo.git')).toBe('https://example.com/owner/repo.git');
});

test('an SSH URL keeps the user it logs in as, and loses its password', () => {
    expect(withoutCredentials('ssh://git@example.com:2222/owner/repo.git')).toBe('ssh://git@example.com:2222/owner/repo.git');
    expect(withoutCredentials('ssh://git:secret@example.com/owner/repo.git')).toBe('ssh://git@example.com/owner/repo.git');
});

test('a query parameter that carries a secret goes, and the others stay', () => {
    expect(withoutCredentials('https://example.com/owner/repo.git?access_token=abc&ref=main')).toBe('https://example.com/owner/repo.git?ref=main');
    expect(withoutCredentials('https://example.com/repo.git?private_token=abc')).toBe('https://example.com/repo.git');
});

test('an address without credentials stays as it was written', () => {
    expect(withoutCredentials('https://example.com/owner/repo.git')).toBe('https://example.com/owner/repo.git');
    expect(withoutCredentials('git@example.com:owner/repo.git')).toBe('git@example.com:owner/repo.git');
    expect(withoutCredentials('/srv/git/repo')).toBe('/srv/git/repo');
});

test('an environment that ended takes only its own folder out of the answer', async () => {
    const environment = (id: string, spawn: FakeSpawn): FsLookup => ({
        kind: 'ready',
        fs: new FakeProjectFs({ place: { kind: 'environment', id: projectKey(id), life: 1 }, spawn }).seed({ '/w/a': '' })
    });
    const places: Record<string, FsLookup> = {
        '/w/ended': environment('ended', () => {
            throw new ProjectFsError('ended', 'the environment stopped');
        }),
        '/w': environment(
            'there',
            scriptedGit({ 'rev-parse --show-toplevel': answer('/w\n/w/.git\n'), 'rev-parse --verify HEAD': answer('abc\n'), '': answer() })
        )
    };
    const { identities } = await new IdentityReader().read(['/w/ended', '/w'], async (path) => places[path]!);

    expect(identities).toMatchObject([
        { path: '/w/ended', error: 'timed-out' },
        { path: '/w', heads: ['abc'] }
    ]);
});
