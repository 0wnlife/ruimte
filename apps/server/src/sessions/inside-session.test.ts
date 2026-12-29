import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostFile, hostPath } from '../environments/boot.ts';
import { ownerOfNode, type StartOwner } from '../environments/start-owner.ts';
import { managerSessions } from '../launches/sessions.ts';
import type { TerminalEnvironments } from './manager.ts';
import { makeHarness, type Harness } from './test-helpers.ts';

type Started = Parameters<TerminalEnvironments['placeTerminal']>[0];

let harness: Harness;
let starts: Started[];
let reached: string[];
let holders: Map<string, string[]>;
let transcripts: string[];
// What each stop inside waits for; a test ends one when the process there is gone.
let stops: ReturnType<typeof Promise.withResolvers<'gone' | 'left'>>[];

/* Environments that place every start of a project inside, and one of none on the machine. */
function environments(): TerminalEnvironments {
    const mounts = () => [{ host: harness.home, inside: '/app' }];

    return {
        ownerOf: (nodeId, named) => ownerOfNode(holders.get(nodeId) ?? [], named, () => true),
        placeTerminal: (start) => {
            starts.push(start);

            if (start.owner.kind !== 'project') {
                return Promise.resolve({ kind: 'machine' });
            }

            return Promise.resolve({
                kind: 'inside',
                terminal: {
                    shell: 'exec-client',
                    args: [],
                    hostCwd: null,
                    pidFile: '/tmp/pid',
                    hostPath: (path) => hostPath(path, mounts()),
                    hostFile: (path) => hostFile(path, mounts()),
                    signal: (signal) => reached.push(signal),
                    stop: ({ graceMs } = {}) => {
                        const stop = Promise.withResolvers<'gone' | 'left'>();
                        reached.push(`stop ${graceMs ?? 'with grace'}`);
                        stops.push(stop);

                        return stop.promise;
                    },
                    ended: () => {
                        reached.push('ended');

                        return Promise.resolve('gone');
                    },
                    discard: () => undefined
                }
            });
        }
    };
}

beforeEach(async () => {
    starts = [];
    reached = [];
    stops = [];
    transcripts = [];
    holders = new Map();
    harness = await makeHarness({
        environments: environments(),
        claudeTitles: {
            forTranscript: (path) => {
                transcripts.push(path);

                return Promise.resolve(null);
            }
        }
    });
});

afterEach(async () => {
    harness.manager.killAll();
    for (const stop of stops) {
        stop.resolve('gone');
    }
    await harness.cleanup();
});

/* Lets what a settled stop goes on to do run. */
async function settled(): Promise<void> {
    for (let turn = 0; turn < 10; turn++) {
        await Promise.resolve();
    }
}

test('a kill ends the process inside before the program here that leads to it', async () => {
    await harness.create('node-1', { projectId: 'p1' });
    const pty = harness.adapter.forSession('node-1');

    await harness.manager.kill('node-1');
    expect(reached).toEqual(['HUP', 'stop with grace']);
    expect(pty.signals).toEqual([]);

    // Also when it could not be reached: the terminal here still ends.
    stops[0]!.resolve('left');
    await settled();
    expect(pty.signals).toEqual(['SIGHUP']);
});

test('a launch inside gets its signals there, and its kill at once', async () => {
    await harness.create('node-1', { projectId: 'p1' });
    const pty = harness.adapter.forSession('node-1');
    const launches = managerSessions(harness.manager, () => {
        throw new Error('no process here is the one to signal');
    });

    await launches.signal('node-1', 'SIGTERM');
    expect(reached).toEqual(['TERM']);
    await launches.signal('node-1', 'SIGKILL');
    expect(reached).toEqual(['TERM', 'stop 0']);
    expect(pty.signals).toEqual([]);
});

test('a terminal whose program here exited has the process inside looked after', async () => {
    await harness.create('node-1', { projectId: 'p1' });

    harness.adapter.forSession('node-1').exit(0);
    await settled();

    expect(reached).toEqual(['ended']);
});

test('a start says whose it is: the project that holds the node, else the one that is named', async () => {
    holders.set('saved', ['p1']);
    holders.set('other', ['p1']);
    const owners: StartOwner[] = [{ kind: 'project', projectId: 'p1' }, { kind: 'project', projectId: 'p2' }, { kind: 'unknown' }, { kind: 'none' }];

    await harness.create('saved');
    await harness.create('new', { projectId: 'p2' });
    await harness.create('stray');
    await harness.create('login', { forClient: { clientId: 'client', label: 'Sign in' } });

    expect(starts.map((start) => start.owner)).toEqual(owners);
    // A client that names another project than the node's own could otherwise choose where it runs.
    await expect(harness.create('other', { projectId: 'p2' })).rejects.toMatchObject({ code: 'wrong-project' });
});

test('what a person approved for a launch goes apart from what the machine has', async () => {
    const launches = managerSessions(harness.manager, () => Promise.resolve(null));

    await launches.create({ sessionId: 'launch-1', projectId: 'p1', cwd: harness.home, exec: 'bun dev', env: { API_PREFIX: '/api' } });

    expect(starts[0]).toMatchObject({
        owner: { projectId: 'p1' },
        run: { kind: 'shell-command', command: 'bun dev' },
        variables: { approved: { API_PREFIX: '/api' } }
    });
    expect(starts[0]!.variables.base.API_PREFIX).toBeUndefined();
    expect(starts[0]!.variables.base.RUIMTE_SESSION_ID).toBe('launch-1');
});

test('a transcript a hook inside names is read only as the file here a mount shows', async () => {
    const home = await realpath(harness.home);
    const outside = `${home}-outside.jsonl`;
    await mkdir(join(home, '.claude'));
    await writeFile(join(home, '.claude', 'one.jsonl'), '');
    await writeFile(outside, '');
    await symlink(outside, join(home, '.claude', 'out.jsonl'));

    try {
        await harness.create('node-1', { projectId: 'p1', agent: { kind: 'claude' } });
        const token = harness.adapter.forSession('node-1').options.env.RUIMTE_HOOK_TOKEN!;
        const say = (path: string) =>
            harness.manager.applyHook('claude', token, { session_id: 'claude-1', transcript_path: path, hook_event_name: 'UserPromptSubmit', prompt: 'hi' });

        // A file of the machine's by its path here, and one a link leads to.
        await say(outside);
        await say('/app/.claude/out.jsonl');
        expect(harness.manager.get('node-1')?.agent?.transcriptPath).toBeNull();

        await say('/app/.claude/one.jsonl');
        expect(harness.manager.get('node-1')?.agent?.transcriptPath).toBe(join(home, '.claude', 'one.jsonl'));

        await rm(join(home, '.claude', 'one.jsonl'));
        await symlink(outside, join(home, '.claude', 'one.jsonl'));
        await harness.manager.applyHook('claude', token, { session_id: 'claude-1', hook_event_name: 'Stop' });
        await harness.agents.settled();
        expect(transcripts).not.toContain(outside);
    } finally {
        await rm(outside, { force: true });
    }
});
