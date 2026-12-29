import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnOptions, SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { BundleStore, fetchBundle, makeBundle } from './bundles.ts';
import { gitExecutorOn, onGit } from './run.ts';
import type { Worktrees } from './worktrees.ts';

const TOP = '/workspaces/atlas';
const COMMON = `${TOP}/.git`;
const BUNDLE_BYTES = new TextEncoder().encode('# v2 git bundle\nc0ffee1 refs/ruimte/handoff/x\n\nPACK');

function ok(stdout = ''): SpawnResult {
    return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

let home: string;

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-bundles-inside-'));
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

/* A repository inside an environment whose git answers what a bundle asks, writing and reading the bundle there. */
function insideRepository(): { fs: FakeProjectFs; verified: Uint8Array[] } {
    const verified: Uint8Array[] = [];
    const fs: FakeProjectFs = new FakeProjectFs({
        key: 'dev/box',
        spawn: async (argv) => {
            const [command, ...args] = argv;
            if (command === 'sh') {
                const [out, ...parts] = args.slice(3);
                const pieces = await Promise.all(parts.map((part) => fs.read(part!)));
                await fs.write(out!, Buffer.concat(pieces), { atomic: false });
                return ok();
            }
            const joined = args.join(' ');
            if (joined === 'rev-parse --show-toplevel') {
                return ok(`${TOP}\n`);
            }
            if (joined === 'rev-parse --path-format=absolute --git-common-dir') {
                return ok(`${COMMON}\n`);
            }
            if (joined.startsWith('rev-parse --verify')) {
                return ok('c0ffee1\n');
            }
            if (joined.startsWith('commit-tree')) {
                return ok('c0ffee1\n');
            }
            if (args[0] === 'bundle' && args[1] === 'create') {
                await fs.write(args[3]!, BUNDLE_BYTES, { atomic: false });
                return ok();
            }
            if (args[0] === 'bundle' && args[1] === 'verify') {
                verified.push(await fs.read(args[2]!));
                return ok();
            }
            if (args[0] === 'bundle' && args[1] === 'list-heads') {
                return ok('c0ffee1 refs/ruimte/handoff/x\n');
            }
            return ok(args[0] === 'config' ? 'Someone\n' : '');
        }
    }).seed({ [`${COMMON}/HEAD`]: 'ref: refs/heads/main\n' });
    return { fs, verified };
}

const checkpoints = { take: async () => 'tree1', head: async () => null };

describe('a bundle of a repository inside an environment', () => {
    test('is written by git there and copied out into the store on the machine, leaving nothing inside', async () => {
        const { fs } = insideRepository();
        const store = new BundleStore(home);

        const made = await onGit(gitExecutorOn(fs), () =>
            makeBundle(store, checkpoints, { path: TOP, from: 'files', haves: [], name: 'task' }, 'bundle-inside-1')
        );

        expect(made.size).toBe(BUNDLE_BYTES.byteLength);
        expect(new Uint8Array(await readFile(store.pathOf('bundle-inside-1')))).toEqual(BUNDLE_BYTES);
        expect(fs.exists(`${COMMON}/ruimte-bundles/bundle-inside-1.bundle`)).toBe(false);
        // Git inside wrote it in the repository's own git folder, never at a path of the machine.
        expect(fs.spawned.some(({ argv }) => argv.includes(`${COMMON}/ruimte-bundles/bundle-inside-1.bundle`))).toBe(true);
    });

    test('that came back is copied in piece by piece, taken in there, and its copy inside goes', async () => {
        const { fs, verified } = insideRepository();
        const store = new BundleStore(home);
        await store.receive('bundle-back-1', 0, BUNDLE_BYTES, BUNDLE_BYTES.byteLength);
        const sha = new Bun.CryptoHasher('sha256').update(BUNDLE_BYTES).digest('hex');
        const worktrees = { addFresh: async (_top: string, branch: string) => ({ worktree: { path: `/workspaces/worktree/atlas/${branch}`, branch } }) };

        const taken = await onGit(gitExecutorOn(fs), () =>
            fetchBundle(store, worktrees as unknown as Worktrees, TOP, {
                projectId: 'p1',
                bundleId: 'bundle-back-1',
                sha256: sha,
                branch: 'fix',
                into: 'remote-ref',
                machine: 'studio'
            })
        );

        expect(taken.branch).toBe('ruimte/fix');
        expect(verified).toEqual([BUNDLE_BYTES]);
        expect((await fs.list(`${COMMON}/ruimte-bundles`)).map((entry) => entry.name)).toEqual([]);
    });

    test('leaves nothing inside when the copy in fails halfway', async () => {
        const { fs } = insideRepository();
        const store = new BundleStore(home);
        await store.receive('bundle-back-1', 0, BUNDLE_BYTES, BUNDLE_BYTES.byteLength);
        const { spawn } = fs;
        Object.assign(fs, {
            spawn: async (argv: readonly string[], options: SpawnOptions) => {
                if (argv[0] !== 'sh') {
                    return await spawn.call(fs, argv, options);
                }
                await fs.write(argv[4]!, BUNDLE_BYTES.slice(0, 4), { atomic: false });
                return { code: 1, stdout: new Uint8Array(), stderr: 'no space left on device' };
            }
        });

        await expect(
            onGit(gitExecutorOn(fs), () =>
                fetchBundle(store, {} as Worktrees, TOP, {
                    projectId: 'p1',
                    bundleId: 'bundle-back-1',
                    sha256: new Bun.CryptoHasher('sha256').update(BUNDLE_BYTES).digest('hex'),
                    branch: 'fix',
                    into: 'remote-ref'
                })
            )
        ).rejects.toThrow('no space left on device');

        expect(await fs.list(`${COMMON}/ruimte-bundles`)).toEqual([]);
    });

    test('clears what an instance that ended left behind, and never a bundle still on its way', async () => {
        const { fs } = insideRepository();
        const store = new BundleStore(home);
        const left = `${COMMON}/ruimte-bundles/left.incoming.bundle`;
        fs.seed({ [left]: 'half' });
        const make = (id: string): Promise<unknown> =>
            onGit(gitExecutorOn(fs), () => makeBundle(store, checkpoints, { path: TOP, from: 'files', haves: [], name: 'task' }, id));

        await Promise.all([make('bundle-inside-1'), make('bundle-inside-2')]);

        expect(fs.exists(left)).toBe(false);
        expect(new Uint8Array(await readFile(store.pathOf('bundle-inside-1')))).toEqual(BUNDLE_BYTES);
        expect(new Uint8Array(await readFile(store.pathOf('bundle-inside-2')))).toEqual(BUNDLE_BYTES);
    });
});
