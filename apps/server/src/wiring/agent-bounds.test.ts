import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandApprovals } from '../sessions/command-approvals.ts';
import { agentBounds, type AgentBounds } from './agent-bounds.ts';

let root: string;
let project: string;
let approvals: CommandApprovals;
let bounds: AgentBounds;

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
        madeByAgent: (nodeId) => nodeId === 'child',
        folderOf: (nodeId) => (nodeId === 'unplaced' ? null : project),
        worktreePaths: () => Promise.resolve([]),
        ready: () => Promise.resolve()
    });
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('the bounds the daemon builds its terminals and chats with', () => {
    test('hold a command until a person approved it for its node', async () => {
        expect(await bounds.commands.approved('node', 'bun dev', project, null)).toBe(false);

        await bounds.commands.approve('node', 'bun dev', project, null);
        expect(await bounds.commands.approved('node', 'bun dev', project, null)).toBe(true);
        expect(await bounds.commands.approved('node', 'rm -rf .', project, null)).toBe(false);
        expect(await bounds.commands.approved('other', 'bun dev', project, null)).toBe(false);
    });

    test('hold an approved command again once it would run in another folder', async () => {
        await bounds.commands.approve('node', 'bun dev', join(project, 'src'), null);

        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'src'), null)).toBe(true);
        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'other'), null)).toBe(false);
        expect(await bounds.commands.approved('node', 'bun dev', project, null)).toBe(false);
    });

    test('keep an approval made before the folder was bound for a terminal in its project folder', async () => {
        await approvals.approve({ folder: project, environment: null }, 'node', 'bun dev');

        expect(await bounds.commands.approved('node', 'bun dev', project, null)).toBe(true);
        expect(await bounds.commands.approved('node', 'bun dev', join(project, 'src'), null)).toBe(false);
    });

    test('keep the approvals of this machine under the name they always had, so nobody is asked again', async () => {
        await bounds.commands.approve('node', 'bun dev', project, null);
        const known = createHash('sha256')
            .update(JSON.stringify([project, 'node', 'bun dev']))
            .digest('hex');
        expect(await readdir(join(root, 'home', 'command-approvals'))).toEqual([`${known}.json`]);

        expect(await bounds.commands.approved('node', 'bun dev', project, 'docker/box')).toBe(false);
        await bounds.commands.approve('node', 'bun test', project, 'docker/box');
        expect(await bounds.commands.approved('node', 'bun test', project, 'docker/box')).toBe(true);
        expect(await bounds.commands.approved('node', 'bun test', project, 'docker/other')).toBe(false);
        expect(await bounds.commands.approved('node', 'bun test', project, null)).toBe(false);
    });

    test('hold every command of a node no project places, and refuse to approve one', async () => {
        expect(await bounds.commands.approved('unplaced', 'bun dev', project, null)).toBe(false);
        await expect(bounds.commands.approve('unplaced', 'bun dev', project, null)).rejects.toThrow('No project this machine knows places unplaced');
    });

    test('keep a node an agent made inside its project folder', async () => {
        await expect(bounds.checkCwd('child', join(project, 'src'))).resolves.toBeUndefined();
        await expect(bounds.checkCwd('child', root)).rejects.toMatchObject({ code: 'cwd-outside-project' });
    });

    test("hold an agent's child to its ceiling, and no longer a chat an extension opened with supervised written down", () => {
        expect(bounds.modeCeiling('child')).toBe('supervised');
        expect(bounds.modeCeiling('plans-chat')).toBeNull();
    });
});
