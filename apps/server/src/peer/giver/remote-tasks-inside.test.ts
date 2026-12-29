import { beforeEach, describe, expect, test } from 'bun:test';
import { CodedError } from '@adecore/agents';
import { TaskStore } from '@adecore/agents/coordination';
import type { PeerResultResult, Task } from '@ruimte/contracts';
import { ProjectFsError, type SpawnResult } from '../../disk/project-fs.ts';
import { BundleStore } from '../../git/bundles.ts';
import { currentGit } from '../../git/run.ts';
import type { Worktrees } from '../../git/worktrees.ts';
import { OutboxStore, type OutboxWork, type StartRemoteAgentEntry, type TakeRemoteResultEntry } from '../../outbox/outbox.ts';
import { ProjectError } from '../../projects/project-error.ts';
import { tempHomes } from '../../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../../testing/fake-project-fs.ts';
import { FilesUnreachable } from '../project-files.ts';
import type { PeerLink } from './peer-connection.ts';
import { RemoteTasks } from './remote-tasks.ts';

const MACHINE = 'machine-b';
const PROJECT = 'project-1';
const NODE = 'chat-child';
const PLACE = 'dev/box';
const TOP = '/workspaces/atlas';
const COMMON = `${TOP}/.git`;
const WORKTREE = '/workspaces/worktree/atlas/ruimte/fix-it';
const BUNDLE_BYTES = new TextEncoder().encode('# v2 git bundle\nc0ffee1 refs/ruimte/handoff/x\n\nPACK');
const newHome = tempHomes('ruimte-remote-tasks-inside-');

let home: string;
let tasks: TaskStore;
let outbox: OutboxStore;
let task: Task;
let fs: FakeProjectFs;
let ready: boolean;
let requests: Array<{ type: string; payload: unknown }>;
let answer: (type: string) => unknown;
let untrusted: unknown[];
let woken: string[];
let remoteTasks: RemoteTasks;

function ok(stdout = ''): SpawnResult {
    return { code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* The instance's file system, whose git answers what a bundle that goes and one that comes back ask. */
function instance(): FakeProjectFs {
    const made: FakeProjectFs = new FakeProjectFs({
        key: PLACE,
        spawn: async ([command, ...args]) => {
            if (command === 'sh') {
                const [out, ...parts] = args.slice(3);
                await made.write(out!, Buffer.concat(await Promise.all(parts.map((part) => made.read(part)))), { atomic: false });
                return ok();
            }
            const joined = args.join(' ');
            if (joined === 'rev-parse --show-toplevel') {
                return ok(`${TOP}\n`);
            }
            if (joined === 'rev-parse --path-format=absolute --git-common-dir') {
                return ok(`${COMMON}\n`);
            }
            if (joined.startsWith('rev-parse --verify') || joined.startsWith('commit-tree')) {
                return ok('c0ffee1\n');
            }
            if (joined.startsWith('bundle create')) {
                await made.write(args[3]!, BUNDLE_BYTES, { atomic: false });
                return ok();
            }
            return ok(joined.startsWith('bundle list-heads') ? 'c0ffee1 refs/ruimte/handoff/x\n' : '');
        }
    }).seed({ [`${COMMON}/HEAD`]: 'ref: refs/heads/main\n' });
    return made;
}

/* The instance goes away: every call of its file guest fails from now on. */
function end(instance: FakeProjectFs): void {
    const ended = async (): Promise<never> => {
        throw new ProjectFsError('ended', 'the box stopped');
    };
    Object.assign(instance, { spawn: ended, stat: ended, delete: ended, deleteTree: ended });
}

function fsOf(): FakeProjectFs {
    if (!ready) {
        throw new ProjectError('environment-not-ready', 'The box is stopped. Start it first.');
    }
    return fs;
}

const link: PeerLink = {
    request: async <T>(type: string, payload: unknown): Promise<T> => {
        requests.push({ type, payload });
        return (await answer(type)) as T;
    },
    readPiece: async () => ({ size: BUNDLE_BYTES.byteLength, offset: 0, bytes: BUNDLE_BYTES }),
    onFrame: () => () => undefined,
    onLost: () => undefined,
    close: () => undefined
};

const worktrees = {
    addFresh: async (_top: string, branch: string, _origin: unknown, options: { beforeAdd?: (path: string, branch: string) => Promise<void> }) => {
        expect(currentGit().fs).toBe(fs);
        await options.beforeAdd?.(WORKTREE, branch);
        return { worktree: { path: WORKTREE, branch } };
    },
    claim: async () => undefined
} as unknown as Worktrees;

function done(): PeerResultResult {
    return {
        status: 'done',
        result: { text: 'Fixed', source: 'turn', at: 5 },
        bundle: {
            bundleId: 'bundle-back',
            size: BUNDLE_BYTES.byteLength,
            sha256: new Bun.CryptoHasher('sha256').update(BUNDLE_BYTES).digest('hex'),
            commit: 'c0ffee1',
            base: null,
            branch: 'fix-it'
        }
    };
}

/* The entry of one kind, as the outbox hands it to its handler. */
async function owed<Kind extends 'start-remote-agent' | 'take-remote-result'>(work: Extract<OutboxWork, { kind: Kind }>): Promise<void> {
    await outbox.put(PROJECT, NODE, work, 0, 0);
}

async function startEntry(sent?: true): Promise<StartRemoteAgentEntry> {
    await owed({
        kind: 'start-remote-agent',
        payload: {
            machineId: MACHINE,
            taskId: task.id,
            remoteProjectId: 'remote-project',
            parentId: 'chat-lead',
            provider: 'claude',
            node: 'chat',
            ceiling: 'supervised',
            depth: 1,
            source: TOP,
            branch: 'fix-it',
            ...(sent === undefined ? {} : { sent })
        }
    });
    return outbox.ofKind('start-remote-agent')[0]!;
}

async function takeEntry(): Promise<TakeRemoteResultEntry> {
    await owed({ kind: 'take-remote-result', payload: { machineId: MACHINE, taskId: task.id } });
    return outbox.ofKind('take-remote-result')[0]!;
}

beforeEach(async () => {
    home = await newHome();
    tasks = new TaskStore(home);
    outbox = new OutboxStore(home);
    await Promise.all([tasks.load(), outbox.load()]);
    task = await tasks.open({ projectId: PROJECT, parentId: 'chat-lead', childId: NODE, title: 'Fix it', prompt: 'Fix it', machine: MACHINE }, 0);
    fs = instance();
    ready = true;
    requests = [];
    answer = () => ({});
    untrusted = [];
    woken = [];
    remoteTasks = new RemoteTasks({
        connections: { link: () => link },
        reconnect: { owe: async () => undefined },
        refresh: () => undefined,
        tasks,
        coordinator: { settleFromElsewhere: async (id, result, status = 'done') => await tasks.settle(id, status, result, 1) },
        placed: () => true,
        git: () => ({ bundles: new BundleStore(home), checkpoints: { take: async () => 'tree1', head: async () => 'c0ffee1' }, worktrees }),
        folderOf: () => TOP,
        fsOf,
        labelOf: () => 'Studio',
        untrustFolder: async (...folder) => void untrusted.push(folder),
        outbox,
        enqueue: async (projectId, target, work) => void (await outbox.put(projectId, target, work, 0, 0)),
        wake: (target) => void woken.push(target),
        now: () => 1,
        log: () => undefined
    });
});

describe('a task given from a project inside an environment', () => {
    test('sends the checkout as git inside wrote it, and owes the result', async () => {
        answer = (type) => (type === 'peer.bundlePut' ? { received: BUNDLE_BYTES.byteLength } : { cwd: '/studio/work', branch: null });

        expect(await remoteTasks.start(await startEntry())).toBeUndefined();

        expect(requests.map(({ type }) => type)).toEqual(['peer.bundlePut', 'peer.taskStart']);
        expect(requests[0]!.payload).toMatchObject({ data: Buffer.from(BUNDLE_BYTES).toString('base64') });
        expect(fs.spawned.some(({ argv }) => argv[1] === 'bundle' && argv[2] === 'create')).toBe(true);
        expect(outbox.ofKind('take-remote-result')[0]!.payload.haves).toEqual(['c0ffee1']);
    });

    test('fails with the reason while the instance is not ready, and asks nothing', async () => {
        ready = false;

        await remoteTasks.start(await startEntry());

        expect(requests).toEqual([]);
        expect(tasks.get(task.id)).toMatchObject({ status: 'failed', result: { text: expect.stringContaining('The box is stopped') } });
        expect(outbox.ofKind('stop-remote-agent')).toEqual([]);
    });

    test('owes a stop when an earlier try may have started the agent and the instance is not ready now', async () => {
        ready = false;

        await remoteTasks.start(await startEntry(true));

        expect(tasks.get(task.id)?.status).toBe('failed');
        expect(outbox.ofKind('stop-remote-agent').map((entry) => entry.payload)).toEqual([{ machineId: MACHINE, nodeId: NODE }]);
    });

    test('owes no stop when that machine itself refuses the start', async () => {
        answer = (type) => {
            if (type === 'peer.bundlePut') {
                return { received: BUNDLE_BYTES.byteLength };
            }
            throw new CodedError('depth-limit', 'Too deep');
        };

        await remoteTasks.start(await startEntry(true));

        expect(tasks.get(task.id)?.status).toBe('failed');
        expect(outbox.ofKind('stop-remote-agent')).toEqual([]);
    });
});

describe('work that comes back to a project inside an environment', () => {
    test('is taken in by git there, in a worktree untrusted under its instance, and then acknowledged', async () => {
        answer = done;

        expect(await remoteTasks.take(await takeEntry())).toBeUndefined();

        expect(untrusted).toEqual([[WORKTREE, 'ruimte/fix-it', PLACE]]);
        expect(tasks.get(task.id)).toMatchObject({ status: 'done', result: { text: expect.stringContaining(`in the worktree ${WORKTREE}`) } });
        expect(requests.at(-1)?.payload).toEqual({ nodeId: NODE, ack: true });
    });

    test('stays on its machine while the instance is not ready, and is asked for once it is', async () => {
        answer = done;
        ready = false;
        const entry = await takeEntry();

        expect(await remoteTasks.take(entry)).toBe('wait');
        remoteTasks.filesChanged();

        expect(requests).toEqual([]);
        expect(woken).toEqual([]);
        expect(tasks.get(task.id)?.status).toBe('open');

        ready = true;
        remoteTasks.filesChanged();
        remoteTasks.filesChanged();
        expect(woken).toEqual([NODE]);

        await remoteTasks.take(entry);
        expect(tasks.get(task.id)?.status).toBe('done');
    });

    test('is not given up on when the instance goes while the machine answers', async () => {
        answer = () => {
            ready = false;
            return done();
        };

        expect(await remoteTasks.take(await takeEntry())).toBe('wait');

        expect(tasks.get(task.id)?.status).toBe('open');
        expect(requests).toHaveLength(1);
    });

    test('is tried again when the instance ends while git takes it in', async () => {
        answer = () => {
            end(fs);
            return done();
        };

        await expect(remoteTasks.take(await takeEntry())).rejects.toBeInstanceOf(FilesUnreachable);

        expect(tasks.get(task.id)?.status).toBe('open');
        expect(requests).toHaveLength(1);
    });

    test('waits while the instance it lies in on the other machine is not ready', async () => {
        answer = () => {
            throw new CodedError('environment-not-ready', 'That box is stopped');
        };

        expect(await remoteTasks.take(await takeEntry())).toBe('wait');

        expect(tasks.get(task.id)?.status).toBe('open');
    });
});
