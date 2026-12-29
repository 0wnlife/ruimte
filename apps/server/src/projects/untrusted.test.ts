import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentLineageStore } from '@adecore/agents/coordination';
import type { ChatProvider } from '@adecore/agents/providers';
import { ProjectFsError } from '../disk/fs-error.ts';
import { instanceKey } from '../disk/place-key.ts';
import { shippedProviders } from '../providers/table.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { PeerLinks } from './peer-links.ts';
import { UntrustedFolders, untrustedStartProblem, type NodeHome } from './untrusted.ts';

const newHome = tempHomes('ruimte-untrusted-');
let home: string;
let lineage: AgentLineageStore;
let links: PeerLinks;
let cwds: Map<string, string>;
let homes: Map<string, NodeHome>;
let untrusted: UntrustedFolders;

beforeEach(async () => {
    home = await newHome();
    lineage = new AgentLineageStore(home);
    links = new PeerLinks(home);
    await Promise.all([lineage.load(), links.load()]);
    cwds = new Map();
    homes = new Map();
    untrusted = new UntrustedFolders({
        lineage,
        folders: () => links.worktreeFolders(),
        cwdOf: (nodeId) => cwds.get(nodeId) ?? null,
        homeOf: (nodeId) => homes.get(nodeId) ?? null
    });
});

async function put(nodeId: string, openedBy: string, extra: { peer?: { machineId: string }; relation?: 'fork' } = {}): Promise<void> {
    await lineage.put({ projectId: 'p', nodeId, openedBy, depth: 1, agent: true, ...extra });
}

describe('an agent that came from another machine', () => {
    test('the node a machine gave its task is untrusted, and so is an agent it opened', async () => {
        await put('given', 'peer:machine-a:parent', { peer: { machineId: 'machine-a' } });
        await put('child', 'given');
        await put('grandchild', 'child');
        expect(untrusted.fromPeer('given')).toBe(true);
        expect(untrusted.fromPeer('child')).toBe(true);
        expect(untrusted.fromPeer('grandchild')).toBe(true);
    });

    test('an agent of a person stays trusted', async () => {
        await put('own', 'chat-lead');
        await put('own-child', 'own');
        expect(untrusted.fromPeer('own-child')).toBe(false);
        expect(untrusted.fromPeer('unknown')).toBe(false);
    });

    test('an agent any number of agents below it is untrusted', async () => {
        await put('agent-0', 'peer:machine-a:parent', { peer: { machineId: 'machine-a' } });
        for (let i = 1; i <= 40; i++) {
            await put(`agent-${i}`, `agent-${i - 1}`);
        }
        expect(untrusted.fromPeer('agent-40')).toBe(true);
    });

    test('a fork of such a chat is untrusted too', async () => {
        await put('given', 'peer:machine-a:parent', { peer: { machineId: 'machine-a' } });
        await put('fork', 'given', { relation: 'fork' });
        expect(untrusted.fromPeer('fork')).toBe(true);
    });

    test('a loop in the records ends', async () => {
        await put('one', 'two');
        await put('two', 'one');
        expect(untrusted.fromPeer('one')).toBe(false);
    });
});

describe('a folder made from work another machine sent', () => {
    test('a node that works in it is untrusted, whoever started it', async () => {
        const worktree = join(home, 'worktrees', 'task');
        await mkdir(join(worktree, 'src'), { recursive: true });
        await links.bind('machine-a', 'Studio', 'p');
        await links.recordTask('machine-a', 'given', { projectId: 'p', cwd: worktree, worktree: true });
        cwds.set('person-chat', join(worktree, 'src'));
        cwds.set('other-chat', join(home, 'elsewhere'));
        expect(untrusted.node('person-chat')).toBe(true);
        expect(untrusted.node('other-chat')).toBe(false);
        expect(untrusted.inFolder(worktree, null)).toBe(true);
    });

    test('a symlink into it does not hide it', async () => {
        const worktree = join(home, 'worktrees', 'task');
        await mkdir(worktree, { recursive: true });
        await symlink(worktree, join(home, 'shortcut'));
        await links.bind('machine-a', 'Studio', 'p');
        await links.recordTask('machine-a', 'given', { projectId: 'p', cwd: worktree, worktree: true });
        expect(untrusted.inFolder(join(home, 'shortcut'), null)).toBe(true);
    });

    test('a task in the project folder itself leaves that folder trusted', async () => {
        const folder = join(home, 'repo');
        await mkdir(folder, { recursive: true });
        await links.bind('machine-a', 'Studio', 'p');
        await links.recordTask('machine-a', 'given', { projectId: 'p', cwd: folder, worktree: false });
        expect(untrusted.inFolder(folder, null)).toBe(false);
    });
});

describe('a folder inside an environment made from work another machine sent', () => {
    const BOX = instanceKey('docker/container', 'box');
    const OTHER = instanceKey('docker/container', 'other');
    const SENT = '/workspaces/worktree/app/task';

    /* The files of an instance, whose links lead where the map says. */
    function filesOf(links: Record<string, string>): FakeProjectFs {
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: BOX, life: 1 } });
        fs.realpath = async (path) => links[path] ?? path;

        return fs;
    }

    test('stays untrusted after a restart, and says nothing of the same path here or in another instance', async () => {
        await links.untrustFolder(SENT, 'task', BOX);
        links = new PeerLinks(home);
        await links.load();

        expect(untrusted.inFolder(SENT, BOX)).toBe(true);
        expect(untrusted.inFolder(`${SENT}/src`, BOX)).toBe(true);
        expect(untrusted.inFolder(`${SENT}-2`, BOX)).toBe(false);
        expect(untrusted.inFolder(SENT, OTHER)).toBe(false);
        expect(untrusted.inFolder(SENT, null)).toBe(false);
    });

    test('a folder here says nothing of the same path in an instance', async () => {
        await links.untrustFolder(SENT);

        expect(untrusted.inFolder(SENT, null)).toBe(true);
        expect(untrusted.inFolder(SENT, BOX)).toBe(false);
    });

    test('a node is judged where its project lives, and in every place while that cannot be told', async () => {
        await links.untrustFolder(SENT, 'task', BOX);
        for (const nodeId of ['inside', 'elsewhere', 'here', 'stray']) {
            cwds.set(nodeId, SENT);
        }
        homes.set('inside', { place: BOX });
        homes.set('elsewhere', { place: OTHER });
        homes.set('here', { place: null });

        expect(untrusted.node('inside')).toBe(true);
        expect(untrusted.node('elsewhere')).toBe(false);
        expect(untrusted.node('here')).toBe(false);
        expect(untrusted.node('stray')).toBe(true);
    });

    test('a link into it does not hide it, wherever the link led before', async () => {
        await links.untrustFolder(SENT, 'task', BOX);
        const shortcut = '/workspaces/app/shortcut';

        await untrusted.follow(shortcut, filesOf({ [shortcut]: '/workspaces/app/src' }));
        expect(untrusted.inFolder(shortcut, BOX)).toBe(false);
        await untrusted.follow(shortcut, filesOf({ [shortcut]: `${SENT}/src` }));
        expect(untrusted.inFolder(shortcut, BOX)).toBe(true);
        expect(untrusted.inFolder(shortcut, OTHER)).toBe(false);
    });

    test('is found when its own path goes through a link', async () => {
        await links.untrustFolder(SENT, 'task', BOX);
        await untrusted.follow('/data/task/src', filesOf({ [SENT]: '/data/task' }));

        expect(untrusted.inFolder('/data/task/src', BOX)).toBe(true);
    });

    test('a start is not judged while the environment cannot say where its folder leads', async () => {
        const fs = filesOf({});
        fs.realpath = async () => {
            throw new ProjectFsError('timeout', 'no answer');
        };

        await expect(untrusted.follow('/workspaces/app', fs)).rejects.toThrow('no answer');
    });
});

function provider(kind: string): ChatProvider {
    return shippedProviders().find((candidate) => candidate.kind === kind)!;
}

describe('what may start in an untrusted place', () => {
    test('only a chat of a provider that can leave the configuration out', () => {
        expect(untrustedStartProblem(provider('claude'), false)).toBeNull();
        expect(untrustedStartProblem(provider('codex'), false)).toContain('Codex cannot run there');
        expect(untrustedStartProblem(provider('claude'), true)).toContain('terminal agent');
    });
});
