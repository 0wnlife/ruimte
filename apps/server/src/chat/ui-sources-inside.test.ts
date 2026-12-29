import { expect, test } from 'bun:test';
import type { ChatInfo, GitStatus } from '@ruimte/contracts';
import { storedPlace } from '../disk/fs-place.ts';
import { instanceKey, projectKey } from '../disk/place-key.ts';
import { currentGit } from '../git/executor.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { ruimteUiSources, type UiSourceHosts } from './ui-sources.ts';

const FOLDER = '/workspaces/app';

function statusOf(files: GitStatus['files'] = []): GitStatus {
    return {
        repo: true,
        root: FOLDER,
        branch: 'main',
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        base: null,
        mergeBase: null,
        files,
        truncated: false,
        live: false
    };
}

/* A project inside an environment, with nothing at its path on the machine: every read has to go through its files there. */
function inside() {
    const fs = new FakeProjectFs({
        place: placeInside({ environment: 'test', instance: 'box' }),
        spawn: (argv) =>
            argv[0] === 'git' && argv.slice(-2).join(' ') === 'rev-parse --show-toplevel'
                ? { code: 0, stdout: new TextEncoder().encode(`${FOLDER}\n`), stderr: '' }
                : { code: 1, stdout: new Uint8Array(), stderr: 'unknown' }
    }).seed({ [`${FOLDER}/src/a.ts`]: 'a', [`${FOLDER}/README.md`]: 'r', '/etc/passwd': 'x' });
    const reads: Array<{ cwd: string; on: string | null }> = [];
    const diffs: Array<{ root: string; path: string; on: string | null }> = [];
    const hosts: UiSourceHosts = {
        fsOf: (projectId) => {
            expect(projectId).toBe('p');
            return fs;
        },
        place: () => ({ projectId: 'p', folder: FOLDER }),
        node: () => null,
        worktreePaths: async () => [],
        worktreeAt: async () => null,
        gitStatus: async (cwd) => {
            reads.push({ cwd, on: storedPlace(currentGit().fs.place) });
            return statusOf([{ path: 'src/a.ts', state: 'unstaged', status: 'M' } as GitStatus['files'][number]]);
        },
        gitLog: async () => ({ commits: [], cursor: null }),
        gitDiff: async (root, path) => {
            diffs.push({ root, path, on: storedPlace(currentGit().fs.place) });
            return { diff: 'patch' };
        },
        tasks: () => [],
        launches: async () => [],
        databases: () => ({ captureUiAccess: async () => [], authorizeUiRead: async () => {}, query: async () => Promise.reject(new Error('unused')) })
    };
    return { fs, hosts, reads, diffs };
}

const info = (): ChatInfo => ({ chatId: 'writer', cwd: FOLDER }) as ChatInfo;

test('a chat of a project inside reads its git status there, with git on its file system', async () => {
    const { hosts, reads } = inside();
    const host = ruimteUiSources(hosts);
    const access = await host.capture(info());

    expect(access).toMatchObject({ projectId: 'p', folder: FOLDER, cwd: FOLDER, roots: [FOLDER] });
    await host.sources['git.status']!.authorize(info(), access, { repo: 'src' });
    await host.sources['git.status']!.read(info(), { repo: '.' }, new AbortController().signal, access);
    expect(reads).toEqual([{ cwd: FOLDER, on: instanceKey('test', 'box') }]);
    await expect(host.sources['git.status']!.authorize(info(), access, { repo: '/etc' })).rejects.toThrow('outside');
});

test('a link and a diff inside are placed and read there', async () => {
    const { hosts, diffs } = inside();
    const host = ruimteUiSources(hosts);
    const access = await host.capture(info());

    expect(await host.link!(info(), access, { type: 'File', path: 'README.md' })).toMatchObject({ state: 'chip', target: { path: `${FOLDER}/README.md` } });
    await expect(host.link!(info(), access, { type: 'File', path: '/etc/passwd' })).rejects.toMatchObject({ reason: 'outside-project' });
    expect(await host.diff!(info(), access, { path: 'src/a.ts' })).toEqual({ patch: 'patch' });
    expect(diffs).toEqual([{ root: FOLDER, path: 'src/a.ts', on: instanceKey('test', 'box') }]);
});

test('an environment that is not ready refuses with its reason', async () => {
    const { hosts } = inside();
    const host = ruimteUiSources({
        ...hosts,
        fsOf: () => {
            throw new Error('Box is not ready');
        }
    });

    await expect(host.capture(info())).rejects.toMatchObject({ reason: 'access-unavailable', message: expect.stringContaining('not ready') });
});

test('a folder of the machine bound to an environment reads its files here and runs its git there', async () => {
    const { fs, hosts, reads } = inside();
    const works = new FakeProjectFs({ place: { kind: 'mounted', id: projectKey('p'), life: 1 } });
    const host = ruimteUiSources({
        ...hosts,
        fsOf: () => fs,
        workFsOf: () => works,
        gitStatus: async (cwd) => {
            reads.push({ cwd, on: currentGit().fs.place.kind });
            return statusOf();
        }
    });
    const access = await host.capture(info());

    await host.sources['git.status']!.read(info(), { repo: '.' }, new AbortController().signal, access);
    expect(reads).toEqual([{ cwd: FOLDER, on: 'mounted' }]);
});

test('while the environment of a bound folder is not ready its files still open, and what needs git says why', async () => {
    const { hosts } = inside();
    const host = ruimteUiSources({
        ...hosts,
        workFsOf: () => {
            throw new Error('Box is stopped');
        }
    });
    const access = await host.capture(info());

    expect(await host.link!(info(), access, { type: 'File', path: 'README.md' })).toMatchObject({ state: 'chip' });
    await expect(host.link!(info(), access, { type: 'Diff', path: 'src/a.ts' })).rejects.toMatchObject({
        reason: 'access-unavailable',
        message: 'Box is stopped'
    });
});
