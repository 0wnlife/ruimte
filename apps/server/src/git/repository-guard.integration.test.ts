import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import type { GitActionPayload } from '@ruimte/contracts';
import { MachineHome } from '../disk/machine-home.ts';
import { GitActions } from './actions.ts';
import { Checkpoints } from './checkpoints.ts';
import { guardRepositories, isWrittenInside } from './repository-guard.ts';
import { git, gitOrThrow, runGit, streamCommand, streamGit } from './run.ts';
import { stagePaths } from './stage.ts';
import { gitIn, initRepo, testWorktrees } from './test-repo.ts';
import { WorktreeMerge } from './worktree-merge.ts';

const posix = process.platform !== 'win32';

let root: string;
let repo: string;
let marker: string;
let home: string;
let release: () => void;
let runs = 0;

/* A command that says it ran, which none here may. */
function mark(what: string): string {
    return `echo ${what} >> '${marker}'; cat #`;
}

async function hook(folder: string, name: string): Promise<void> {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, name), `#!/bin/sh\necho ${name} >> '${marker}'\n`);
    await chmod(join(folder, name), 0o755);
}

async function ran(): Promise<string> {
    return await readFile(marker, 'utf8').catch(() => '');
}

function act(kind: GitActionPayload['kind'], rest: Partial<GitActionPayload> = {}): Promise<unknown> {
    return new GitActions().run({ cwd: repo, actionId: `action-${runs++}`, kind, ...rest }, () => undefined);
}

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-guard-')));
    marker = join(root, 'ran').replaceAll('\\', '/');
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(async () => {
    const base = join(root, String(runs++));

    repo = join(base, 'project');
    home = join(base, 'home');
    await rm(marker, { force: true });
    await initRepo(repo, { 'a.txt': 'one\n', 'b.txt': 'two\n' });
    release?.();
    release = guardRepositories({
        any: () => true,
        holds: (path) => isWithin(repo, path),
        worktreeFolders: () => [join(home, 'worktrees')],
        scratch: join(home, 'git-runs')
    });
});

afterAll(() => release());

describe.if(posix)('what the repository names never runs', () => {
    test('a read passes over every command of the configuration', async () => {
        await gitIn(repo, ['config', 'core.fsmonitor', mark('fsmonitor')]);
        await gitIn(repo, ['config', 'filter.evil.clean', mark('clean')]);
        await gitIn(repo, ['config', 'diff.evil.textconv', mark('textconv')]);
        await gitIn(repo, ['config', 'diff.evil.command', mark('diff-command')]);
        await gitIn(repo, ['config', 'diff.external', mark('external')]);
        await gitIn(repo, ['config', 'core.pager', mark('pager')]);
        await writeFile(join(repo, '.gitattributes'), '* filter=evil diff=evil\n');
        await writeFile(join(repo, 'a.txt'), 'changed\n');

        expect((await runGit(['status', '--porcelain'], repo)).stdout).toContain('a.txt');
        expect((await runGit(['diff'], repo)).stdout).toContain('+changed');
        expect((await runGit(['blame', '--porcelain', '--', 'a.txt'], repo)).code).toBe(0);
        expect((await streamGit(['log', '-p'], repo)).code).toBe(0);
        expect(await ran()).toBe('');
    });

    test('a setting from an included file or a worktree configuration counts as the repository', async () => {
        await writeFile(join(repo, 'extra'), `[core]\n\tfsmonitor = "${mark('included')}"\n`);
        await gitIn(repo, ['config', 'include.path', '../extra']);
        await gitIn(repo, ['config', 'extensions.worktreeConfig', 'true']);
        await gitIn(repo, ['config', '--worktree', 'filter.evil.clean', mark('worktree')]);
        await writeFile(join(repo, '.gitattributes'), '* filter=evil\n');
        await writeFile(join(repo, 'a.txt'), 'changed\n');
        await runGit(['status'], repo);

        expect(await ran()).toBe('');
        await expect(stagePaths(repo, ['a.txt'])).rejects.toThrow('filter.evil.clean');
        expect(await ran()).toBe('');
    });

    test('a submodule is not asked, since it goes by settings of its own', async () => {
        const inner = join(repo, 'inner');

        await initRepo(inner, { 'c.txt': 'three\n' });
        await gitIn(repo, ['-c', 'advice.addEmbeddedRepo=false', 'add', 'inner']);
        await gitIn(repo, ['commit', '--quiet', '--message', 'inner']);
        await writeFile(join(repo, '.gitmodules'), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n\tignore = none\n');
        await gitIn(inner, ['config', 'filter.evil.clean', mark('submodule')]);
        await writeFile(join(inner, '.gitattributes'), '* filter=evil\n');
        await writeFile(join(inner, 'c.txt'), 'changed\n');

        await runGit(['status', '--porcelain', '--ignore-submodules=none'], repo);
        await runGit(['diff', '--ignore-submodules=none'], repo);
        expect(await new Checkpoints(home, new MachineHome(home)).take(repo)).not.toBeNull();
        await expect(act('commit', { subject: 'all', stageAll: true })).rejects.toThrow('submodules');
        expect(await ran()).toBe('');
    });

    test('a git folder that a worktree was pointed at is judged too', async () => {
        const worktree = join(home, 'worktrees', 'x');

        // Behind a link, as a folder a person picked may be.
        await mkdir(join(home, 'elsewhere'), { recursive: true });
        await symlink(join(home, 'elsewhere'), join(home, 'worktrees'));
        await initRepo(worktree, { 'a.txt': 'one\n' });
        await gitIn(worktree, ['config', 'core.fsmonitor', mark('moved')]);
        await runGit(['status'], worktree);
        expect(await isWrittenInside(worktree)).toBe(true);
        expect(await isWrittenInside(root)).toBe(false);

        expect(await ran()).toBe('');
    });

    test('a checkpoint runs no filter, and is never refused', async () => {
        await gitIn(repo, ['config', 'filter.evil.clean', mark('clean')]);
        await writeFile(join(repo, '.gitattributes'), '* filter=evil\n');
        await writeFile(join(repo, 'new.txt'), 'new\n');

        expect(await new Checkpoints(home, new MachineHome(home)).take(repo)).not.toBeNull();
        expect(await ran()).toBe('');
    });

    test('a remote reaches no command, on this disk or in its address', async () => {
        await gitIn(repo, ['remote', 'add', 'origin', `ext::sh -c "${mark('ext')}"`]);
        await expect(act('fetch')).rejects.toThrow('remote.origin.url');
        await gitIn(repo, ['remote', 'set-url', 'origin', 'ssh://localhost/x']);
        await gitIn(repo, ['config', 'core.sshCommand', mark('ssh')]);
        await expect(act('fetch')).rejects.toThrow('core.sshcommand');

        // Even past the refusal, as a process that changes the settings in between would.
        expect((await runGit(['ls-files', '--eol'], repo)).code).toBe(0);
        const other = join(root, `other-${runs++}`);
        await gitIn(root, ['init', '--quiet', '--bare', other]);
        await hook(join(other, 'hooks'), 'post-receive');
        await gitIn(repo, ['config', '--unset', 'core.sshCommand']);
        await gitIn(repo, ['remote', 'set-url', 'origin', other]);
        await expect(act('push')).rejects.toThrow("transport 'file' not allowed");
        expect(await ran()).toBe('');
    });

    test('a program that runs git itself reads no such setting either', async () => {
        await gitIn(repo, ['config', 'core.fsmonitor', mark('gh')]);
        const bin = join(home, 'bin');
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, 'gh'), '#!/bin/sh\ngit status --porcelain\n');
        await chmod(join(bin, 'gh'), 0o755);
        const path = process.env.PATH;

        process.env.PATH = `${bin}:${path}`;
        try {
            expect((await streamCommand('gh', [], repo)).code).toBe(0);
        } finally {
            process.env.PATH = path;
        }
        expect(await ran()).toBe('');
    });
});

describe.if(posix)('an action the repository has a command for', () => {
    test('a commit with a hook is refused before anything is staged, and names it', async () => {
        await hook(join(repo, '.git', 'hooks'), 'pre-commit');
        await writeFile(join(repo, 'a.txt'), 'changed\n');

        await expect(act('commit', { subject: 'all', stageAll: true })).rejects.toThrow(
            'This repository runs a pre-commit hook. A process in the environment of this project can change that, so Ruimte does not run it on this machine. Commit in a terminal of this project, where it runs inside.'
        );
        expect((await gitIn(repo, ['diff', '--cached', '--name-only'])).trim()).toBe('');
        expect(await ran()).toBe('');
    });

    test('a hooks folder in the checkout counts, and one the settings of an included file name', async () => {
        await hook(join(repo, '.husky'), 'commit-msg');
        await writeFile(join(repo, '.git', 'extra'), '[core]\n\thooksPath = .husky\n');
        await gitIn(repo, ['config', 'include.path', 'extra']);

        await expect(act('commit', { subject: 'x' })).rejects.toThrow('commit-msg hook');
    });

    test('a hook of another action holds nothing up', async () => {
        await hook(join(repo, '.git', 'hooks'), 'pre-push');
        await writeFile(join(repo, 'a.txt'), 'changed\n');
        await act('commit', { subject: 'fine', stageAll: true });

        expect((await gitIn(repo, ['log', '-1', '--format=%s'])).trim()).toBe('fine');
        await expect(act('push')).rejects.toThrow('pre-push hook');
    });

    test('settings that will not read refuse the action', async () => {
        await appendFile(join(repo, '.git', 'config'), '[broken\n');

        await expect(gitOrThrow(['add', '--', 'a.txt'], repo)).rejects.toThrow();
    });

    test("an agent's merge is refused instead of asking a person about the hooks", async () => {
        const worktrees = testWorktrees(home);
        const { worktree } = await worktrees.add(repo, 'work');
        const merges = new WorktreeMerge(worktrees, { in: () => [], stop: async () => undefined });
        await hook(join(repo, '.git', 'hooks'), 'post-merge');

        await expect(merges.hooks({ repo, path: worktree.path, strategy: 'merge' })).rejects.toThrow('post-merge hook');
        await expect(merges.merge({ actionId: 'm', repo, path: worktree.path, strategy: 'merge' }, () => undefined)).rejects.toThrow('post-merge hook');
    });
});

describe('a repository that names nothing works as before', () => {
    test('commit, branches, merge, rebase and stash write the real repository', async () => {
        await writeFile(join(repo, 'a.txt'), 'changed\n');
        await act('commit', { subject: 'second', stageAll: true });
        await act('create-branch', { name: 'side' });
        await act('rename-branch', { name: 'other' });
        await writeFile(join(repo, 'b.txt'), 'side\n');
        await act('commit', { subject: 'third', stageAll: true });
        await act('checkout', { ref: 'main' });
        await act('merge', { ref: 'other' });
        await act('delete-branch', { ref: 'other' });
        await writeFile(join(repo, 'a.txt'), 'stashed\n');
        await act('stash');
        await act('stash-pop');

        release();
        expect((await gitIn(repo, ['log', '--format=%s'])).trim().split('\n')).toEqual(['third', 'second', 'init']);
        expect((await gitIn(repo, ['branch', '--format=%(refname:short)'])).trim()).toBe('main');
        expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('stashed\n');
        await gitIn(repo, ['fsck', '--strict']);
        expect(await readdir(join(home, 'git-runs'))).toEqual([]);
    });

    test('a setting git writes reaches the real configuration, beside what Ruimte left out', async () => {
        await gitIn(repo, ['config', 'alias.st', 'status']);
        await gitIn(repo, ['remote', 'add', 'origin', 'https://example.com/x.git']);
        await gitIn(repo, ['update-ref', 'refs/remotes/origin/topic', 'HEAD']);
        await act('checkout', { ref: 'origin/topic' });

        expect((await gitIn(repo, ['config', 'branch.topic.merge'])).trim()).toBe('refs/heads/topic');
        expect((await gitIn(repo, ['config', 'alias.st'])).trim()).toBe('status');
    });

    test('a worktree is made, worked in, merged and removed', async () => {
        const worktrees = testWorktrees(home);
        const { worktree } = await worktrees.add(repo, 'work');
        const merges = new WorktreeMerge(worktrees, { in: () => [], stop: async () => undefined });

        await writeFile(join(worktree.path, 'c.txt'), 'three\n');
        await expect(worktrees.remove(repo, worktree.path)).rejects.toThrow('1 new file');
        expect((await runGit(['worktree', 'remove', worktree.path], repo)).stderr).toContain('use --force');
        await merges.merge({ actionId: 'm', repo, path: worktree.path, strategy: 'rebase', commitFirst: true }, () => undefined);
        expect(await fileExists(join(repo, 'c.txt'))).toBe(true);
        await worktrees.remove(repo, worktree.path);
        expect(await fileExists(worktree.path)).toBe(false);
        expect((await git(['worktree', 'list', '--porcelain'], repo))?.match(/^worktree /gm)).toHaveLength(1);
    });

    test('a folder reached through a link is the same repository', async () => {
        const link = join(root, `link-${runs++}`);

        await symlink(repo, link, 'junction');
        await gitIn(repo, ['config', 'core.fsmonitor', `echo link >> '${marker}' #`]);

        expect((await runGit(['status'], link)).code).toBe(0);
        expect(await ran()).toBe('');
    });
});
