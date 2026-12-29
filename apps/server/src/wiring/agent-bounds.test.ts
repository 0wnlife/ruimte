import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instanceKey } from '../disk/place-key.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { approvalPlace, CommandApprovals } from '../sessions/command-approvals.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { agentBounds, type AgentBounds } from './agent-bounds.ts';

let root: string;
let project: string;
let approvals: CommandApprovals;
let bounds: AgentBounds;
const inside = new FakeProjectFs().seed({ '/workspaces/app/src/main.ts': '', '/workspaces/app/README.md': '', '/workspaces/worktree/app/feature/x': '' });

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-agent-bounds-')));
    project = join(root, 'project');
    await mkdir(join(project, 'src'), { recursive: true });
    approvals = new CommandApprovals(join(root, 'home'));
    await approvals.load();
    bounds = agentBounds({
        commandApprovals: approvals,
        ceilingOf: (nodeId) => (nodeId === 'child' || nodeId === 'plans-chat' ? 'supervised' : null),
        startedBy: (nodeId) => (nodeId === 'plans-chat' ? 'extension:acme.plans' : nodeId === 'child' ? 'parent' : null),
        madeByAgent: (nodeId) => nodeId === 'child' || nodeId === 'inside-child',
        folderOf: (nodeId) => (nodeId === 'unplaced' ? null : nodeId.startsWith('inside') ? '/workspaces/app' : project),
        approvalPlaceOf: (nodeId) =>
            nodeId === 'unplaced'
                ? null
                : nodeId.startsWith('inside')
                  ? approvalPlace('/workspaces/app', { environment: 'test/box', instance: 'one' })
                  : project,
        worktreePaths: () => Promise.resolve([]),
        insideOf: (nodeId) =>
            nodeId.startsWith('inside') ? { folder: '/workspaces/app', fs: () => inside, worktreeRootOf: (_place, path) => insideWorktreeRoot(path) } : null
    });
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('the bounds the daemon builds its terminals and chats with', () => {
    test('hold a command until a person approved it for its node', async () => {
        expect(await bounds.commands.approved('node', 'bun dev', project)).toBe(false);

        await bounds.commands.approve('node', 'bun dev', project);
        expect(await bounds.commands.approved('node', 'bun dev', project)).toBe(true);
        expect(await bounds.commands.approved('node', 'rm -rf .', project)).toBe(false);
        expect(await bounds.commands.approved('other', 'bun dev', project)).toBe(false);
    });

    test('hold an approved command again once it would run in another folder', async () => {
        await bounds.commands.approve('node', 'bun dev', join(project, 'src'));

        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'src'))).toBe(true);
        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'other'))).toBe(false);
        expect(await bounds.commands.approved('node', 'bun dev', project)).toBe(false);
    });

    test('keep an approval made before the folder was bound for a terminal in its project folder', async () => {
        await approvals.approve(project, 'node', 'bun dev');

        expect(await bounds.commands.approved('node', 'bun dev', project)).toBe(true);
        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'src'))).toBe(false);
    });

    test('hold every command of a node no project places, and refuse to approve one', async () => {
        expect(await bounds.commands.approved('unplaced', 'bun dev', project)).toBe(false);
        await expect(bounds.commands.approve('unplaced', 'bun dev', project)).rejects.toThrow('No project this machine knows places unplaced');
    });

    test('keep a node an agent made inside its project folder', async () => {
        await expect(bounds.checkCwd('child', join(project, 'src'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('child', root)).rejects.toMatchObject({ code: 'cwd-outside-project' });
    });

    test('hold the cwd of a node in a project inside an environment against its path there, never the machine', async () => {
        await expect(bounds.checkCwd('inside-child', '/workspaces/app/src')).resolves.toBeUndefined();
        await expect(bounds.checkCwd('inside-child', '/workspaces/worktree/app/feature')).resolves.toBeUndefined();
        await expect(bounds.checkCwd('inside-child', '/workspaces/other')).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(bounds.checkCwd('inside-child', '/workspaces/app/missing')).rejects.toMatchObject({ code: 'bad-cwd' });
        await expect(bounds.checkCwd('inside-child', '/workspaces/app/README.md')).rejects.toMatchObject({ code: 'bad-cwd' });
    });

    test('keep the approvals of a node inside apart from a folder on the machine with the same path', async () => {
        await approvals.approve('/workspaces/app', 'inside-node', 'bun dev', '/workspaces/app');
        expect(await bounds.commands.approved('inside-node', 'bun dev', '/workspaces/app')).toBe(false);

        await bounds.commands.approve('inside-node', 'bun dev', '/workspaces/app/src');
        expect(await bounds.commands.approved('inside-node', 'bun dev', '/workspaces/app/src')).toBe(true);
        expect(await bounds.commands.approved('inside-node', 'bun dev', '/workspaces/app')).toBe(false);
        expect(approvals.has('/workspaces/app', 'inside-node', 'bun dev', '/workspaces/app/src')).toBe(false);
    });

    test('hold the cwd of a node in a subfolder project inside to its path and the worktree root of its repository', async () => {
        const repository = new FakeProjectFs({
            place: placeInside({ environment: 'test', instance: 'box' }),
            spawn: () => ({ code: 0, stdout: new TextEncoder().encode('/workspaces/repo\n'), stderr: '' })
        }).seed({ '/workspaces/repo/web/src/main.ts': '', '/workspaces/repo/api/main.ts': '', '/workspaces/worktree/repo/feature/web/main.ts': '' });
        const subfolder = agentBounds({
            commandApprovals: approvals,
            ceilingOf: () => null,
            startedBy: () => null,
            madeByAgent: () => true,
            folderOf: () => '/workspaces/repo/web',
            approvalPlaceOf: () => null,
            worktreePaths: () => Promise.resolve([]),
            insideOf: () => ({ folder: '/workspaces/repo/web', fs: () => repository, worktreeRootOf: (_place, path) => insideWorktreeRoot(path) })
        });

        await expect(subfolder.checkCwd('child', '/workspaces/repo/web/src')).resolves.toBeUndefined();
        await expect(subfolder.checkCwd('child', '/workspaces/worktree/repo/feature/web')).resolves.toBeUndefined();
        await expect(subfolder.checkCwd('child', '/workspaces/repo/api')).rejects.toMatchObject({ code: 'cwd-outside-project' });
    });

    test('hold the cwd of a node inside to the worktree root its instance decided, under the home there, and nowhere else', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'test', instance: 'box' }) }).seed({
            '/workspaces/app/src/main.ts': '',
            '/home/node/worktree/app/feature/main.ts': '',
            '/workspaces/worktree/app/feature/main.ts': '',
            '/home/node/notes/a.md': ''
        });
        const fallback = agentBounds({
            commandApprovals: approvals,
            ceilingOf: () => null,
            startedBy: () => null,
            madeByAgent: () => true,
            folderOf: () => '/workspaces/app',
            approvalPlaceOf: () => null,
            worktreePaths: () => Promise.resolve([]),
            insideOf: () => ({
                folder: '/workspaces/app',
                fs: () => fs,
                worktreeRootOf: (place, path) => (place === instanceKey('test', 'box') ? '/home/node/worktree/app' : insideWorktreeRoot(path))
            })
        });

        await expect(fallback.checkCwd('child', '/home/node/worktree/app/feature')).resolves.toBeUndefined();
        await expect(fallback.checkCwd('child', '/workspaces/worktree/app/feature')).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(fallback.checkCwd('child', '/home/node/notes')).rejects.toMatchObject({ code: 'cwd-outside-project' });
    });

    test("hold an agent's child to its ceiling, and no longer a chat an extension opened with supervised written down", () => {
        expect(bounds.modeCeiling('child')).toBe('supervised');
        expect(bounds.modeCeiling('plans-chat')).toBeNull();
    });
});
