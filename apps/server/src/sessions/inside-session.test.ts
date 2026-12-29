import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostFile, hostPath } from '../environments/boot.ts';
import { ownerOfNode, type StartOwner } from '../environments/start-owner.ts';
import { managerSessions } from '../launches/sessions.ts';
import type { TerminalEnvironments } from './manager.ts';
import { makeHarness, type Harness } from './test-helpers.ts';

const CLIENT_ENV = { PATH: '/usr/bin', TERM: 'xterm-256color' };

type Started = Parameters<TerminalEnvironments['placeTerminal']>[0];

let harness: Harness;
let starts: Started[];
// The first prompts that wait, each taken once.
let prompts: string[];
let reached: string[];
let refusal: string | null;
// The environment the project belongs to now.
let environment: string | null;
let holders: Map<string, string[]>;
let transcripts: string[];
// What each stop inside waits for; a test ends one when the process there is gone.
let stops: ReturnType<typeof Promise.withResolvers<'gone' | 'left'>>[];

/* Environments that place every start of a project inside, and one of none on the machine. */
function environments(): TerminalEnvironments {
    const mounts = () => [{ host: harness.home, inside: '/app' }];

    return {
        environmentOfOwner: (owner) => (owner.kind === 'project' ? environment : null),
        ownerOf: (nodeId, named) => ownerOfNode(holders.get(nodeId) ?? [], named, () => true),
        placeTerminal: (start) => {
            starts.push(start);

            if (refusal !== null) {
                return Promise.resolve({ kind: 'blocked', reason: refusal });
            }
            if (start.owner.kind !== 'project') {
                return Promise.resolve({ kind: 'machine' });
            }

            return (start.lateVariables?.() ?? Promise.resolve<Record<string, string>>({})).then((late) => ({
                kind: 'inside',
                terminal: {
                    shell: 'exec-client',
                    args: [],
                    // The id only lets a test find the terminal; what went inside late comes along to be looked at.
                    env: { ...CLIENT_ENV, RUIMTE_SESSION_ID: start.sessionId, WENT_INSIDE: late.RUIMTE_START_LINE ?? '' },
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
            }));
        }
    };
}

/* What is typed into a terminal inside, and the first line its shell got as a variable. */
function firstLineOf(sessionId: string): { typed: string; inside: string | undefined; onClient: string | undefined } {
    const { typed, options } = harness.adapter.forSession(sessionId);

    return { typed, inside: options.env.WENT_INSIDE, onClient: options.env.RUIMTE_START_LINE };
}

beforeEach(async () => {
    starts = [];
    prompts = [];
    reached = [];
    stops = [];
    refusal = null;
    environment = 'docker/container';
    transcripts = [];
    holders = new Map();
    harness = await makeHarness({
        environments: environments(),
        firstPrompt: () => Promise.resolve(prompts.shift() ?? null),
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

    await launches.create({
        sessionId: 'launch-1',
        projectId: 'p1',
        cwd: harness.home,
        exec: 'bun dev',
        env: { API_PREFIX: '/api' },
        environment: 'docker/container'
    });

    expect(starts[0]).toMatchObject({
        onlyIn: 'docker/container',
        owner: { projectId: 'p1' },
        run: { kind: 'shell-command', command: 'bun dev' },
        variables: { approved: { API_PREFIX: '/api' } }
    });
    expect(starts[0]!.variables.base.API_PREFIX).toBeUndefined();
    expect(starts[0]!.variables.base.RUIMTE_SESSION_ID).toBe('launch-1');
});

test('a launch keeps the program that leads inside on the variables of the machine', async () => {
    const launches = managerSessions(harness.manager, () => Promise.resolve(null));

    await launches.create({
        sessionId: 'launch-1',
        projectId: 'p1',
        cwd: harness.home,
        exec: 'bun dev',
        env: { PATH: '/app/bin', DOCKER_HOST: 'tcp://elsewhere' },
        environment: 'docker/container'
    });

    const { env } = harness.adapter.forSession('launch-1').options;
    expect(env).toMatchObject(CLIENT_ENV);
    expect(env.DOCKER_HOST).toBeUndefined();
    expect(starts[0]!.variables.approved).toEqual({ PATH: '/app/bin', DOCKER_HOST: 'tcp://elsewhere' });
});

test('a first line too long to type goes inside with the variables, for Codex and for a long prompt', async () => {
    await harness.create('node-1', { projectId: 'p1', agent: { kind: 'codex' } });
    const codex = firstLineOf('node-1');
    expect(codex).toMatchObject({ typed: 'eval "$RUIMTE_START_LINE"\n', onClient: undefined });
    expect(codex.inside).toMatch(/^codex /);

    prompts = [`Fix it: ${'word '.repeat(400)}`];
    await harness.create('node-2', { projectId: 'p1', agent: { kind: 'grok' } });
    const grok = firstLineOf('node-2');
    expect(grok).toMatchObject({ typed: 'eval "$RUIMTE_START_LINE"\n', onClient: undefined });
    expect(grok.inside).toContain('word '.repeat(400));
});

test('a first line short enough is typed', async () => {
    await harness.create('node-1', { projectId: 'p1', command: 'bun dev', forClient: { clientId: 'client', label: 'Dev' } });

    expect(firstLineOf('node-1')).toMatchObject({ typed: 'bun dev\n', inside: '' });
});

test('a prompt waits on where its terminal is refused', async () => {
    holders.set('node-1', ['p1']);
    prompts = ['Fix it'];
    refusal = 'Docker is not running';

    await expect(harness.create('node-1', { agent: { kind: 'claude' } })).rejects.toThrow('Docker is not running');
    expect(prompts).toEqual(['Fix it']);
});

test('a line inside never ends in the shell of a Windows machine', async () => {
    await harness.cleanup();
    harness = await makeHarness({ environments: environments(), platform: 'win32', findGitBash: () => '/git/bash', personShell: () => 'powershell.exe' });

    await harness.create('node-1', { projectId: 'p1', command: 'bun dev', forClient: { clientId: 'client', label: 'Dev' } });

    expect(harness.adapter.forSession('node-1').typed).toBe('bun dev\n');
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
        const token = starts[0]!.variables.base.RUIMTE_HOOK_TOKEN!;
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
