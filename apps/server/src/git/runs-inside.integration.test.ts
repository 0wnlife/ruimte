import { describe, expect, spyOn } from 'bun:test';
import { appendFile, chmod, mkdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostFs } from '../disk/host-fs.ts';
import { provideInsideFolders, startRefusal } from '../disk/machine-start.ts';
import { grepFiles } from '../fs/grep.ts';
import { listDirectory } from '../fs/list.ts';
import { listSearchableFiles } from '../fs/search.ts';
import { ShownChanges } from '../hosts/shown-changes.ts';
import { runCommand } from '../routines/command-run.ts';
import { afterAll, afterEach, beforeAll, beforeEach, test } from '../testing/machine-test.ts';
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
        await expect(streamCommand('/usr/bin/claude', ['-p'], repo)).rejects.toThrow(/^claude does not start here/);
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

    test.skipIf(process.platform === 'win32')('a program starts in the folder that was judged, not where its path leads a moment later', async () => {
        const linked = join(root, 'linked');
        await symlink(join(root, 'other'), linked);
        const spawned = spyOn(Bun, 'spawn');

        try {
            await runGit(['status'], linked);
            await streamCommand('git', ['status'], linked);
            expect(spawned.mock.calls.map((call) => (call[1] as { cwd: string }).cwd)).toEqual(spawned.mock.calls.map(() => join(root, 'other')));
        } finally {
            spawned.mockRestore();
        }
    });

    test.skipIf(process.platform === 'win32')('is still searched for text with ripgrep, which runs nothing from the folder', async () => {
        await writeFile(join(repo, '.env.sample'), 'needle\n');
        const events = [
            { type: 'begin', data: { path: { text: './.env.sample' } } },
            { type: 'match', data: { lines: { text: 'needle\n' }, line_number: 1, submatches: [{ start: 0, end: 6 }] } },
            { type: 'end', data: {} },
            { type: 'summary', data: {} }
        ];
        // In place of ripgrep, which not every machine has: it finds a dot name only when it is asked to look for those.
        const program = join(root, 'bin', 'rg');
        await mkdir(join(root, 'bin'));
        await writeFile(
            program,
            `#!/bin/sh\ncase "$*" in *--hidden*) cat <<'EVENTS'\n${events.map((event) => JSON.stringify(event)).join('\n')}\nEVENTS\n;; esac\n`
        );
        await chmod(program, 0o755);
        const path = process.env.PATH;
        process.env.PATH = `${join(root, 'bin')}:${path}`;

        try {
            expect((await grepFiles(repo, 'needle')).matches.map((match) => match.path)).toEqual(['.env.sample']);
        } finally {
            process.env.PATH = path;
        }
    });

    test('says why its pull requests do not show, unless others in the list do', async () => {
        const registry = { here: async (cwd: string) => (await runGit(['status'], cwd)) && null };
        const changes = new ShownChanges(
            registry as never,
            () => 0,
            async () => ({ key: '', inside: false })
        );
        await expect(changes.branches([repo], false)).rejects.toMatchObject(REFUSED);
        expect(await changes.branches([repo, join(root, 'other')], false)).toEqual({ branches: [{ cwd: repo }, { cwd: join(root, 'other') }] });
    });

    test('is never read as no repository', async () => {
        await expect(listRepos(repo)).rejects.toMatchObject(REFUSED);
        await expect(new GitStatusWatcher().status(repo)).rejects.toMatchObject(REFUSED);
        await expect(listSearchableFiles(repo)).rejects.toMatchObject(REFUSED);
        await expect(findCommits(repo, undefined, ['abcdef1'])).rejects.toMatchObject(REFUSED);
        await expect(checkoutHost(testWorktrees(join(root, 'home')), null as never).checkoutOf(repo)).rejects.toMatchObject(REFUSED);
        await expect(checkoutHost(testWorktrees(join(root, 'home')), null as never).paths(repo)).rejects.toMatchObject(REFUSED);
        // One such path does not take the answers of the others with it.
        const { identities } = await new IdentityReader().read([repo, join(root, 'other')], async () => ({ kind: 'ready', fs: hostFs }));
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
