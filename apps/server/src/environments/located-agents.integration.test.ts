import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendLaunch } from '@adecore/agents/chat';
import { FakeWatch } from '@adecore/agents/testing';
import { emptyCanvasView, type ProjectContent } from '@ruimte/contracts';
import type { AgentCall } from '../agent-calls/host.ts';
import { makeWorktrees, worktreeSource } from '../agent-calls/worktree.ts';
import { initRepo, NO_WORKTREE_AGENTS } from '../git/test-repo.ts';
import { checkoutHost } from '../git/worktree-host.ts';
import { WorktreeSets } from '../git/worktree-sets.ts';
import { Worktrees } from '../git/worktrees.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { projectLinks } from '../projects/project-file-test-helpers.ts';
import { ProjectStore } from '../projects/project-store.ts';
import { approvalPlace, CommandApprovals } from '../sessions/command-approvals.ts';
import { agentBounds } from '../wiring/agent-bounds.ts';
import { Environments, type EnvironmentProvider } from './environments.ts';
import { insideWorktreeRoot, type InsideLocation } from './location.ts';

/*
 * A project that lives inside an environment, end to end: a provider whose exec prefix only names the instance
 * (`env RUIMTE_TEST_INSTANCE=<id>`), so "inside" is a folder on this machine, with the real boot script and the real
 * file guest. Two instances, a project in each, and a canvas on the machine whose two nodes run in them.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-located-agents-')));
const home = join(base, 'home');
const insideHome = join(base, 'inside-home');
const ONE: InsideLocation = { environment: 'test/box', instance: 'one' };
const TWO: InsideLocation = { environment: 'test/box', instance: 'two' };
const THREE: InsideLocation = { environment: 'test/box', instance: 'three' };
const appPath = join(base, 'one', 'app');
const webPath = join(base, 'two', 'web');
const canvasFolder = join(base, 'canvas');
// A folder the user inside may not write in, as `/workspaces` often is the system's, holding a project of its own.
const locked = join(base, 'locked');
const lockedPath = join(locked, 'app');

function provider(): EnvironmentProvider {
    return {
        id: 'test/box',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        instances: () => Promise.resolve([ONE, TWO, THREE].map((location) => ({ id: location.instance, title: location.instance }))),
        // Its loopback is the machine's, so nothing is relayed.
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
const projectIds: Record<'app' | 'web' | 'canvas', string> = { app: '', web: '', canvas: '' };

afterAll(async () => {
    await chmod(locked, 0o755).catch(() => undefined);
    environments?.dispose();
    store?.closeAll();
    await rm(base, { recursive: true, force: true });
});

async function output(stream: ReadableStream<Uint8Array>): Promise<string> {
    return (await new Response(stream).text()).trim();
}

/* A terminal of a node, placed where its project lives and run as its exec client would be, without a tty. */
async function runTerminal(nodeId: string, cwd: string, env: Record<string, string>, script: string): Promise<string> {
    const placed = await environments.placeTerminal(cwd, nodeId, env, { kind: 'argv', argv: ['sh', '-c', script] });

    if (placed.kind !== 'inside') {
        throw new Error(`${nodeId} was placed ${placed.kind === 'blocked' ? `nowhere: ${placed.reason}` : 'on the machine'}`);
    }

    const child = Bun.spawn([placed.terminal.shell, ...placed.terminal.args], {
        cwd: placed.terminal.hostCwd ?? base,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome }
    });
    const [text, errors, code] = await Promise.all([output(child.stdout), output(child.stderr), child.exited]);

    expect(errors).toBe('');
    expect(code).toBe(0);

    return text;
}

/* An agent's call on these worktrees, by a caller whose folder no project stores. */
function agentCall(worktrees: Worktrees): AgentCall {
    return {
        caller: 'agent',
        host: { checkouts: checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS)), projects: store, untrusted: { node: () => false } }
    } as unknown as AgentCall;
}

describe.skipIf(process.platform === 'win32' || Bun.which('node') === null)('agents of projects that live inside an environment', () => {
    test('open the projects inside their instances', async () => {
        await initRepo(appPath, { 'README.md': 'app\n' });
        await mkdir(join(appPath, 'src'));
        await mkdir(webPath, { recursive: true });
        await mkdir(canvasFolder, { recursive: true });
        await mkdir(insideHome, { recursive: true });
        store = new ProjectStore(home, projectLinks(), projectOverlays(home), new FakeWatch());
        environments = new Environments({
            connect: () => new Socket(),
            folderOf: (projectId) => store.index.folderOf(projectId),
            located: () =>
                store.locatedProjects().map(({ projectId, location, folder }) => ({
                    projectId,
                    location: { environment: location.environment, instance: location.instance },
                    folder
                })),
            projectOfNode: (nodeId) => store.placementOf(nodeId)?.projectId ?? store.index.locate(nodeId)?.projectId ?? null,
            hostCwd: base,
            machineEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome, SHELL: '/bin/sh' },
            log: () => undefined
        });
        environments.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
        store.useFiles(environments);

        projectIds.app = (await store.openProject({ folder: appPath, location: { ...ONE, title: 'one' } })).summary.projectId;
        projectIds.web = (await store.openProject({ folder: webPath, location: { ...TWO, title: 'two' } })).summary.projectId;
        projectIds.canvas = (await store.openProject({ folder: canvasFolder })).summary.projectId;
        // Ruimte never starts an instance itself: these run, and opening a project there made them ready.
        expect(await environments.status(projectIds.app)).toMatchObject({ ready: true });
        expect(await environments.status(projectIds.web)).toMatchObject({ ready: true });

        expect(store.locationOf(projectIds.app)).toMatchObject(ONE);
        expect(environments.fsFor(projectIds.app).key).toBe('test/box/one');
        expect(environments.fsFor(projectIds.web).key).toBe('test/box/two');
    });

    test('start a chat in its project inside, with its paths there passed as they are', async () => {
        await environments.place({ projectId: projectIds.app, cwd: join(appPath, 'src') });
        const launch = { cwd: join(appPath, 'src'), command: ['sh'], env: {} } as unknown as BackendLaunch;
        const exited = Promise.withResolvers<number | null>();
        const chat = environments.decorate(launch).spawn!({
            command: ['sh', '-c', 'printf "%s|%s|%s|%s" "$RUIMTE_TEST_INSTANCE" "$(pwd)" "$PROJECT_SRC" "$1"', 'sh', join(appPath, 'README.md')],
            cwd: join(appPath, 'src'),
            env: { PROJECT_SRC: join(appPath, 'src'), ELSEWHERE: '/no/mount/shows/this' },
            onExit: (code) => exited.resolve(code)
        });
        chat.stdin.end();

        expect(await output(chat.stdout)).toBe(`one|${join(appPath, 'src')}|${join(appPath, 'src')}|${join(appPath, 'README.md')}`);
        expect(await exited.promise).toBe(0);
    });

    // Root may write anywhere, so only another user meets a folder it cannot write in.
    test.skipIf(process.getuid?.() === 0)('make an agent worktree under the home inside when the folder beside its project cannot be written', async () => {
        await initRepo(lockedPath, { 'README.md': 'locked\n' });
        await chmod(locked, 0o555);
        const projectId = (await store.openProject({ folder: lockedPath, location: { ...THREE, title: 'three' } })).summary.projectId;
        const fs = environments.fsFor(projectId);
        const worktrees = new Worktrees(home, NO_WORKTREE_AGENTS);
        worktrees.rootsBeside(environments.worktreeRootOf);
        const call = agentCall(worktrees);
        const made = await makeWorktrees(call, await worktreeSource(call, lockedPath, undefined, fs), { folder: lockedPath, projectId, fs }, [
            { fresh: 'agent' }
        ]);
        const root = join(insideHome, 'worktree', 'app');

        expect(environments.worktreeRootOf('test/box/three', lockedPath)).toBe(root);
        expect(made.worktrees.map((worktree) => worktree.path)).toEqual([join(root, 'agent')]);
        // The guest's jail reaches it, as the file requests and an agent's cwd do.
        expect((await fs.stat(join(root, 'agent', 'README.md'))).kind).toBe('file');
        const bounds = agentBounds({
            commandApprovals: new CommandApprovals(join(home, 'approvals-three')),
            ceilingOf: () => null,
            startedBy: () => null,
            madeByAgent: () => true,
            folderOf: () => lockedPath,
            approvalPlaceOf: () => null,
            worktreePaths: async () => [],
            insideOf: () => ({ folder: lockedPath, fs: () => environments.fsFor(projectId), worktreeRootOf: environments.worktreeRootOf })
        });
        await expect(bounds.checkCwd('agent', join(root, 'agent'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('agent', join(insideWorktreeRoot(lockedPath), 'agent'))).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(bounds.checkCwd('agent', insideHome)).rejects.toMatchObject({ code: 'cwd-outside-project' });
        // Nothing went beside the project.
        expect(existsSync(join(locked, 'worktree'))).toBe(false);
    });

    test('make an agent worktree inside, under the worktree root of its project there', async () => {
        const fs = environments.fsFor(projectIds.app);
        const call = agentCall(new Worktrees(home, NO_WORKTREE_AGENTS));
        const made = await makeWorktrees(call, await worktreeSource(call, appPath, undefined, fs), { folder: appPath, projectId: projectIds.app, fs }, [
            { fresh: 'agent' }
        ]);

        expect(made.worktrees.map((worktree) => worktree.path)).toEqual([join(insideWorktreeRoot(appPath), 'agent')]);
        expect((await fs.stat(join(insideWorktreeRoot(appPath), 'agent', 'README.md'))).kind).toBe('file');
        // Nothing went under the machine's own worktree folder.
        expect(await Bun.file(join(home, 'worktrees')).exists()).toBe(false);
    });

    test('hold an agent cwd to its project and worktree root inside, and keep its approvals apart', async () => {
        const approvals = new CommandApprovals(join(home, 'approvals'));
        await approvals.load();
        const bounds = agentBounds({
            commandApprovals: approvals,
            ceilingOf: () => null,
            startedBy: () => null,
            madeByAgent: () => true,
            folderOf: () => appPath,
            approvalPlaceOf: (nodeId) => approvalPlace(appPath, nodeId === 'agent' ? ONE : null),
            worktreePaths: async () => [],
            insideOf: () => ({ folder: appPath, fs: () => environments.fsFor(projectIds.app), worktreeRootOf: environments.worktreeRootOf })
        });

        await expect(bounds.checkCwd('agent', join(appPath, 'src'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('agent', join(insideWorktreeRoot(appPath), 'agent'))).resolves.toBeUndefined();
        // A folder that is there, but outside the project's own folders inside: the guest's jail does not reach it either.
        await expect(bounds.checkCwd('agent', canvasFolder)).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(bounds.checkCwd('agent', join(appPath, '..', '..'))).rejects.toMatchObject({ code: 'cwd-outside-project' });

        await bounds.commands.approve('agent', 'bun dev', appPath);
        expect(await bounds.commands.approved('agent', 'bun dev', appPath)).toBe(true);
        expect(approvals.has(appPath, 'agent', 'bun dev', appPath)).toBe(false);
    });

    test('run two nodes of one canvas each in the instance of the project it was placed in', async () => {
        const canvas = emptyCanvasView('main', 'Canvas');
        const content: ProjectContent = {
            name: 'canvas',
            color: '#123456',
            views: [
                {
                    ...canvas,
                    nodes: [
                        { id: 'n-app', kind: 'terminal', title: 'app', x: 0, y: 0, w: 560, h: 360, runsIn: { projectId: projectIds.app } },
                        { id: 'n-web', kind: 'terminal', title: 'web', x: 600, y: 0, w: 560, h: 360, runsIn: { projectId: projectIds.web } }
                    ]
                }
            ]
        };
        await store.save(projectIds.canvas, 0, content);

        expect(store.placementOf('n-app')).toEqual({ projectId: projectIds.app, folder: appPath });
        expect(store.placementOf('n-web')).toEqual({ projectId: projectIds.web, folder: webPath });

        const script = 'printf "%s|%s|%s" "$RUIMTE_TEST_INSTANCE" "$(pwd)" "$PROJECT_DIR"';
        expect(await runTerminal('n-app', appPath, { PROJECT_DIR: appPath }, script)).toBe(`one|${appPath}|${appPath}`);
        expect(await runTerminal('n-web', webPath, { PROJECT_DIR: webPath }, script)).toBe(`two|${webPath}|${webPath}`);
    });
});
