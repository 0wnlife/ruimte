import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFile, chmod, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { provideInsideFolders, startRefusal } from '../disk/machine-start.ts';
import { listDirectory } from '../fs/list.ts';
import { listSearchableFiles } from '../fs/search.ts';
import { runCommand } from '../routines/command-run.ts';
import { GitActions } from './actions.ts';
import { findCommits } from './find-commits.ts';
import { IdentityReader } from './identity.ts';
import { isTrackedPath } from './ignore.ts';
import { listRepos } from './repos.ts';
import { runGit, streamCommand } from './run.ts';
import { GitStatusWatcher } from './status-watcher.ts';
import { gitIn, initRepo, repoTemplate, testWorktrees, type RepoTemplate } from './test-repo.ts';
import { checkoutHost } from './worktree-host.ts';

const REFUSED = { code: 'runs-inside' };

let template: RepoTemplate;
let root: string;
let repo: string;
let folders: string[];
let stop: () => void;

beforeAll(async () => {
    template = await repoTemplate('ruimte-runs-inside', async (dir) => {
        await initRepo(join(dir, 'repo'), { 'one.txt': 'one\n' });
        await initRepo(join(dir, 'other'), { 'one.txt': 'one\n' });
    });
});

afterAll(async () => {
    await template.dispose();
});

beforeEach(async () => {
    root = await realpath(await template.copy());
    repo = join(root, 'repo');
    folders = [repo];
    stop = provideInsideFolders({ folders: () => folders, worktreeFolders: () => [join(root, 'worktrees')] });
});

afterEach(() => {
    stop();
});

describe('a repository a process inside an environment can write', () => {
    test('has no git, no gh and no agent CLI start in it', async () => {
        await expect(runGit(['status'], repo)).rejects.toMatchObject(REFUSED);
        await expect(streamCommand('git', ['fetch'], repo)).rejects.toMatchObject(REFUSED);
        await expect(streamCommand('gh', ['pr', 'list'], repo)).rejects.toMatchObject(REFUSED);
        await expect(streamCommand('/usr/bin/claude', ['-p'], repo)).rejects.toThrow(/^claude for this project runs inside/);
        await expect(runCommand(repo, 'echo ran', 100)).rejects.toMatchObject(REFUSED);
        expect((await runGit(['status'], join(root, 'other'))).code).toBe(0);
    });

    test.skipIf(process.platform === 'win32')('runs nothing its settings and hooks name', async () => {
        const ran = join(root, 'ran');
        await writeFile(join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch '${ran}'\n`);
        await chmod(join(repo, '.git', 'hooks', 'pre-commit'), 0o755);
        await appendFile(join(repo, '.git', 'config'), `[core]\n\tfsmonitor = "touch '${ran}'"\n`);

        await expect(new GitStatusWatcher().status(repo)).rejects.toMatchObject(REFUSED);
        await expect(new GitActions().run({ cwd: repo, actionId: 'a', kind: 'commit', subject: 'No', stageAll: true }, () => undefined)).rejects.toMatchObject(
            REFUSED
        );
        await expect(stat(ran)).rejects.toThrow();
    });

    test('is never read as no repository', async () => {
        await expect(listRepos(repo)).rejects.toMatchObject(REFUSED);
        await expect(new GitStatusWatcher().status(repo)).rejects.toMatchObject(REFUSED);
        await expect(listSearchableFiles(repo)).rejects.toMatchObject(REFUSED);
        await expect(findCommits(repo, undefined, ['abcdef1'])).rejects.toMatchObject(REFUSED);
        await expect(checkoutHost(testWorktrees(join(root, 'home')), null as never).checkoutOf(repo)).rejects.toMatchObject(REFUSED);
        await expect(checkoutHost(testWorktrees(join(root, 'home')), null as never).paths(repo)).rejects.toMatchObject(REFUSED);
        // One such path does not take the answers of the others with it.
        const { identities } = await new IdentityReader().read([repo, join(root, 'other')]);
        expect(identities[0]).toEqual({ path: repo, error: 'timed-out' });
        expect(identities[1]).not.toHaveProperty('error');
    });

    test('is listed among the loose checkouts of a folder, beside the ones git runs in', async () => {
        expect((await listRepos(root)).repos.map((found) => found.path)).toEqual([join(root, 'other'), repo]);
    });

    test('still opens and lists its files', async () => {
        expect(await isTrackedPath(join(repo, 'one.txt'))).toBe(false);
        expect((await listDirectory(repo, {})).entries.map((entry) => entry.path)).toContain(join(repo, 'one.txt'));
    });

    test('is judged the same by the worktrees git makes of it', async () => {
        const worktree = join(root, 'worktrees', 'one');
        await mkdir(join(root, 'worktrees'));
        await gitIn(repo, ['worktree', 'add', '--quiet', '-b', 'one', worktree]);
        expect(await startRefusal(worktree)).not.toBeNull();
        folders = [worktree];
        expect(await startRefusal(repo)).not.toBeNull();
    });
});
