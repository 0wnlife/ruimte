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
import { Environments } from './environments.ts';
import { insideWorktreeRoot, locationKey, type InsideLocation } from './location.ts';
import type { EnvironmentProvider } from './provider.ts';
import { CHAT_ID_VARIABLE } from './start-owner.ts';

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
const CHAT = 'chat-app';
const appPath = join(base, 'one', 'app');
const webPath = join(base, 'two', 'web');
const otherFolder = join(base, 'canvas');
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
const projectIds: Record<'app' | 'web', string> = { app: '', web: '' };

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
    const placed = await environments.placeTerminal({
        owner: environments.ownerOf(nodeId),
        cwd,
        sessionId: nodeId,
        run: { kind: 'argv', argv: ['sh', '-c', script] },
        variables: { base: env }
    });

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
        await mkdir(otherFolder, { recursive: true });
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
            projectsHolding: (nodeId) => {
                const projectId = nodeId === CHAT ? projectIds.app : store.index.locate(nodeId)?.projectId;

                return projectId === undefined ? [] : [projectId];
            },
            onMachine: () => [],
            machineEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome, SHELL: '/bin/sh' },
            log: () => undefined
        });
        environments.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
        store.useFiles(environments.files);

        projectIds.app = (await store.openProject({ folder: appPath, location: { ...ONE, title: 'one' } })).summary.projectId;
        projectIds.web = (await store.openProject({ folder: webPath, location: { ...TWO, title: 'two' } })).summary.projectId;
        // Ruimte never starts an instance itself: these run, and opening a project there made them ready.
        expect(await environments.status(projectIds.app)).toMatchObject({ ready: true });
        expect(await environments.status(projectIds.web)).toMatchObject({ ready: true });

        expect(store.locationOf(projectIds.app)).toMatchObject(ONE);
        expect(environments.files.fsFor(projectIds.app).place).toMatchObject({ id: locationKey(ONE) });
        expect(environments.files.fsFor(projectIds.web).place).toMatchObject({ id: locationKey(TWO) });
    });

    test('start a chat in its project inside, with its paths there passed as they are', async () => {
        await environments.place({ owner: { kind: 'project', projectId: projectIds.app }, cwd: join(appPath, 'src') });
        const launch = { cwd: join(appPath, 'src'), command: ['sh'], env: { [CHAT_ID_VARIABLE]: CHAT } } as unknown as BackendLaunch;
        const exited = Promise.withResolvers<number | null>();
        const chat = environments.ofProcess(launch).spawn!({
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
        const fs = environments.files.fsFor(projectId);
        const worktrees = new Worktrees(home, NO_WORKTREE_AGENTS);
        worktrees.rootsBeside(environments.files.worktreeRootOf);
        const call = agentCall(worktrees);
        const made = await makeWorktrees(call, await worktreeSource(call, { folder: lockedPath, projectId }, undefined), { folder: lockedPath, projectId }, [
            { fresh: 'agent' }
        ]);
        const root = join(insideHome, 'worktree', 'app');

        expect(environments.files.worktreeRootOf(locationKey(THREE), lockedPath)).toBe(root);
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
            insideOf: () => ({ folder: lockedPath, fs: () => environments.files.fsFor(projectId), worktreeRootOf: environments.files.worktreeRootOf })
        });
        await expect(bounds.checkCwd('agent', join(root, 'agent'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('agent', join(insideWorktreeRoot(lockedPath), 'agent'))).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(bounds.checkCwd('agent', insideHome)).rejects.toMatchObject({ code: 'cwd-outside-project' });
        // Nothing went beside the project.
        expect(existsSync(join(locked, 'worktree'))).toBe(false);
    });

    test('make an agent worktree inside, under the worktree root of its project there', async () => {
        const fs = environments.files.fsFor(projectIds.app);
        const call = agentCall(new Worktrees(home, NO_WORKTREE_AGENTS));
        const made = await makeWorktrees(
            call,
            await worktreeSource(call, { folder: appPath, projectId: projectIds.app }, undefined),
            { folder: appPath, projectId: projectIds.app },
            [{ fresh: 'agent' }]
        );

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
            insideOf: () => ({ folder: appPath, fs: () => environments.files.fsFor(projectIds.app), worktreeRootOf: environments.files.worktreeRootOf })
        });

        await expect(bounds.checkCwd('agent', join(appPath, 'src'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('agent', join(insideWorktreeRoot(appPath), 'agent'))).resolves.toBeUndefined();
        // A folder that is there, but outside the project's own folders inside: the guest's jail does not reach it either.
        await expect(bounds.checkCwd('agent', otherFolder)).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(bounds.checkCwd('agent', join(appPath, '..', '..'))).rejects.toMatchObject({ code: 'cwd-outside-project' });

        await bounds.commands.approve('agent', 'bun dev', appPath);
        expect(await bounds.commands.approved('agent', 'bun dev', appPath)).toBe(true);
        expect(approvals.has(appPath, 'agent', 'bun dev', appPath)).toBe(false);
    });

    test('run a node of each project in the instance that project lives in', async () => {
        const script = 'printf "%s|%s|%s" "$RUIMTE_TEST_INSTANCE" "$(pwd)" "$PROJECT_DIR"';

        for (const [nodeId, projectId, folder, instance] of [
            ['n-app', projectIds.app, appPath, 'one'],
            ['n-web', projectIds.web, webPath, 'two']
        ] as const) {
            const content: ProjectContent = {
                name: nodeId,
                color: '#123456',
                views: [
                    { ...emptyCanvasView(`main-${nodeId}`, 'Canvas'), nodes: [{ id: nodeId, kind: 'terminal', title: nodeId, x: 0, y: 0, w: 560, h: 360 }] }
                ]
            };
            await store.save(projectId, await store.revision(projectId), content);

            expect(await runTerminal(nodeId, folder, { PROJECT_DIR: folder }, script)).toBe(`${instance}|${folder}|${folder}`);
        }
    });
});
