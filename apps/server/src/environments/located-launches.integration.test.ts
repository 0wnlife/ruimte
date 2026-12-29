import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { AgentCall } from '../agent-calls/host.ts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { makeWorktrees, worktreeSource } from '../agent-calls/worktree.ts';
import { AgentFiles } from '../agent-files/files.ts';
import { initRepo, NO_WORKTREE_AGENTS } from '../git/test-repo.ts';
import { checkoutHost } from '../git/worktree-host.ts';
import { WorktreeSets } from '../git/worktree-sets.ts';
import { Worktrees } from '../git/worktrees.ts';
import { LaunchRunner, type LaunchSessions } from '../launches/runner.ts';
import { LaunchStore } from '../launches/store.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { projectLinks } from '../projects/project-file-test-helpers.ts';
import { ProjectStore } from '../projects/project-store.ts';
import { approvalPlace, CommandApprovals } from '../sessions/command-approvals.ts';
import { Environments } from './environments.ts';
import { insideWorktreeRoot, locationKey, type InsideLocation } from './location.ts';
import type { EnvironmentProvider } from './provider.ts';

/*
 * Launches and agent files of a project that lives inside an environment, end to end: a provider whose exec prefix
 * only names the instance (`env RUIMTE_TEST_INSTANCE=<id>`), so "inside" is a folder on this machine, with the real boot
 * script and the real file guest. The project is a subfolder of its repository, so its worktrees go under the worktree
 * root of the repository, which the guest's jail has to reach.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-located-launches-')));
const home = join(base, 'home');
const insideHome = join(base, 'inside-home');
const ONE: InsideLocation = { environment: 'test/box', instance: 'one' };
const repoPath = join(base, 'one', 'repo');
const webPath = join(repoPath, 'web');

function provider(): EnvironmentProvider {
    return {
        id: 'test/box',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        instances: () => Promise.resolve([{ id: ONE.instance, title: ONE.instance }]),
        network: () => Promise.resolve('host'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: 'running' }),
        control: () => Promise.resolve(),
        exec: (target) => Promise.resolve(['env', `RUIMTE_TEST_INSTANCE=${target.instance ?? ''}`]),
        mounts: () => Promise.resolve([])
    };
}

let store: ProjectStore;
let environments: Environments;
let runner: LaunchRunner | null = null;
let projectId = '';

afterAll(async () => {
    runner?.close();
    environments?.dispose();
    store?.closeAll();
    await rm(base, { recursive: true, force: true });
});

/* Launch sessions that run the placed terminal as its exec client would, without a tty, and tell its exit. */
function placedSessions(): LaunchSessions {
    const listeners = new Set<(sessionId: string, exitCode: number) => void>();

    return {
        create: async ({ sessionId, projectId: named, cwd, exec, env }) => {
            const placed = await environments.placeTerminal({
                owner: environments.ownerOf(sessionId, named),
                cwd,
                sessionId,
                run: { kind: 'shell-command', command: exec },
                variables: { base: {}, approved: env }
            });

            if (placed.kind !== 'inside') {
                throw new Error(`${sessionId} was placed ${placed.kind === 'blocked' ? `nowhere: ${placed.reason}` : 'on the machine'}`);
            }

            const child = Bun.spawn([placed.terminal.shell, ...placed.terminal.args], {
                cwd: placed.terminal.hostCwd ?? base,
                stdout: 'ignore',
                stderr: 'ignore',
                env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome }
            });

            void child.exited.then((code) => {
                for (const listener of listeners) {
                    listener(sessionId, code);
                }
            });
        },
        interrupt: () => undefined,
        signal: async () => undefined,
        remove: async () => undefined,
        observeExit: (listener) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }
    };
}

/* An agent's call on these worktrees, by a caller whose folder no project stores. */
function agentCall(worktrees: Worktrees): AgentCall {
    return {
        caller: 'agent',
        host: { checkouts: checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS)), projects: store, untrusted: { node: () => false } }
    } as unknown as AgentCall;
}

describe.skipIf(process.platform === 'win32' || Bun.which('node') === null)('launches and agent files of a project inside an environment', () => {
    test('open the project in a subfolder of its repository inside', async () => {
        await mkdir(webPath, { recursive: true });
        await initRepo(repoPath, { 'web/README.md': 'web\n' });
        await mkdir(insideHome, { recursive: true });
        store = new ProjectStore(home, projectLinks(), projectOverlays(home), new FakeWatch());
        environments = new Environments({
            connect: () => new Socket(),
            folderOf: (id) => store.index.folderOf(id),
            located: () =>
                store.locatedProjects().map((located) => ({
                    projectId: located.projectId,
                    location: { environment: located.location.environment, instance: located.location.instance },
                    folder: located.folder
                })),
            projectsHolding: (nodeId) => store.index.projectsPlacing(nodeId),
            machineEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome, SHELL: '/bin/sh' },
            log: () => undefined
        });
        environments.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
        store.useFiles(environments.files);

        projectId = (await store.openProject({ folder: webPath, location: { ...ONE, title: 'one' } })).summary.projectId;
        expect(await environments.status(projectId)).toMatchObject({ ready: true });
        expect(environments.files.fsFor(projectId).place).toMatchObject({ kind: 'environment', id: locationKey(ONE) });
    });

    test('make a worktree under the worktree root of the repository, which the guest reaches', async () => {
        const fs = environments.files.fsFor(projectId);
        const call = agentCall(new Worktrees(home, NO_WORKTREE_AGENTS));
        const made = await makeWorktrees(call, await worktreeSource(call, webPath, undefined, fs), { folder: webPath, projectId, fs }, [{ fresh: 'agent' }]);
        const worktree = join(insideWorktreeRoot(repoPath), 'agent');

        expect(made.worktrees.map((entry) => entry.path)).toEqual([worktree]);
        expect((await fs.stat(join(worktree, 'web', 'README.md'))).kind).toBe('file');
    });

    test('run an approved launch inside, in its folder there, through the placement of its project', async () => {
        const approvals = new CommandApprovals(join(home, 'approvals'));
        await approvals.load();
        const fs = environments.files.fsFor(projectId);
        const launches = new LaunchStore({
            projects: {
                folderOf: (id) => store.index.folderOf(id),
                placeOf: (id, folder) => ({ fs: environments.files.fsFor(id), approvals: approvalPlace(folder, ONE) }),
                worktreePaths: async () => []
            },
            approvals,
            afterSettle: { choiceOf: () => null, choose: async () => undefined },
            beforeStart: { choiceOf: () => null, choose: async () => undefined },
            seams: new FakeWatch()
        });
        runner = new LaunchRunner({
            store: launches,
            sessions: placedSessions(),
            checkCwd: (folder, cwd, id) => checkCwd(folder, cwd, async () => [], environments.files.fsFor(id)),
            probe: async () => false
        });
        await launches.save(projectId, 0, [
            { id: 'stamp', name: 'Stamp', kind: 'task', command: 'printf "%s|%s" "$RUIMTE_TEST_INSTANCE" "$(pwd)" > stamp.txt', shared: false }
        ]);

        expect(approvals.has(webPath, 'launch:stamp', JSON.stringify(['', webPath, []]))).toBe(false);
        expect(await fs.stat(join(webPath, '.ruimte', 'private', 'launches.json'))).toMatchObject({ kind: 'file' });

        const started = await runner.start(projectId, 'stamp', { actor: 'agent' });
        expect(started.outcome).toBe('started');
        expect((await runner.ended(projectId, 'stamp'))?.exitCode).toBe(0);
        expect(new TextDecoder().decode(await fs.read(join(webPath, 'stamp.txt')))).toBe(`one|${webPath}`);
        launches.closeAll();
    });

    test('hand a tool a file inside the project, and refuse one outside its folders there', async () => {
        const fs = environments.files.fsFor(projectId);
        const files = await AgentFiles.inside(fs, webPath, [join(insideWorktreeRoot(repoPath), 'agent')], []);
        const into = Buffer.alloc(64);

        expect(into.subarray(0, await files.read('README.md', into)).toString()).toBe('web\n');
        expect(into.subarray(0, await files.read(join(insideWorktreeRoot(repoPath), 'agent', 'web', 'README.md'), into)).toString()).toBe('web\n');
        await expect(files.read(join(repoPath, '.git', 'HEAD'), into)).rejects.toMatchObject({ code: 'path-outside' });
    });
});
