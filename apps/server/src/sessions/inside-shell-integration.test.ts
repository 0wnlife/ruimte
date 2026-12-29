import { afterEach, expect, jest, test } from 'bun:test';
import { pathToFileURL } from 'node:url';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { bootArgs, integrationArgs, type BootRun } from '../environments/boot.ts';
import type { TerminalPlace } from '../environments/environments.ts';
import { PathMap } from '../environments/path-map.ts';
import type { TerminalEnvironments } from './manager.ts';
import { INSIDE_SHELL_INTEGRATION } from './shell-integration.ts';
import { Recorder, makeHarness, type Harness } from './test-helpers.ts';

const harnesses: Harness[] = [];

afterEach(async () => {
    jest.useRealTimers();
    await Promise.all(harnesses.splice(0).map((harness) => harness.cleanup()));
});

/*
 * Environments that place every terminal inside and keep the run each one asked for, its paths inside mapped back through
 * `mounts`.
 */
function insideEverywhere(runs: BootRun[], mounts: { host: string; inside: string }[]): TerminalEnvironments {
    const paths = new PathMap(projectKey('p1'), mounts);

    return {
        environmentOfOwner: () => 'docker/container',
        ownerOf: () => ({ kind: 'project', projectId: 'p1' }),
        placeTerminal: ({ run, sessionId }): Promise<TerminalPlace> => {
            runs.push(run);

            return Promise.resolve({
                kind: 'inside',
                terminal: {
                    shell: 'exec-client',
                    args: ['boot'],
                    env: { RUIMTE_SESSION_ID: sessionId },
                    hostPath: (path: string) => paths.fromInside(path),
                    hostFile: () => null,
                    pidFile: '/tmp/pid',
                    signal: () => undefined,
                    stop: () => Promise.resolve('gone'),
                    ended: () => Promise.resolve('gone'),
                    discard: () => undefined
                }
            });
        }
    };
}

async function harness(runs: BootRun[], integrated: boolean, mounts: { host: string; inside: string }[] = []): Promise<Harness> {
    const made = await makeHarness({
        environments: insideEverywhere(runs, mounts),
        ...(integrated
            ? {
                  shellEnvironment: (_shell: string, env: Record<string, string>) => {
                      env.ZDOTDIR = '/machine/integration';
                  }
              }
            : {})
    });
    harnesses.push(made);

    return made;
}

test('the boot script points a login shell inside at its integration only once its files are there', () => {
    const run: BootRun = { kind: 'shell', integration: INSIDE_SHELL_INTEGRATION };
    const tail = (args: string[]) => args.slice(7);

    expect(tail(bootArgs({ file: '/tmp/env' }, '/tmp/pid', '/work', run))).toEqual([]);
    expect(tail(bootArgs({ file: '/tmp/env' }, '/tmp/pid', '/work', run, '/home/me/.cache/ruimte/shell/abc'))).toEqual([
        '--shell-integration',
        '/home/me/.cache/ruimte/shell/abc',
        INSIDE_SHELL_INTEGRATION.setup
    ]);
    expect(tail(bootArgs({ file: '/tmp/env' }, '/tmp/pid', '/work', { kind: 'shell' }, '/home/me/.cache/ruimte/shell/abc'))).toEqual([]);
});

test('the integration goes inside in a folder named by its content, each file as one line of stdin', () => {
    const first = integrationArgs({ files: { 'zsh/.zshenv': 'one', 'a/b': 'two' }, setup: '' });
    const same = integrationArgs({ files: { 'a/b': 'two', 'zsh/.zshenv': 'one' }, setup: 'other' });
    const changed = integrationArgs({ files: { 'zsh/.zshenv': 'three', 'a/b': 'two' }, setup: '' });

    expect(first.argv).toEqual(same.argv);
    expect(first.argv.slice(5)).toEqual(['a/b', 'zsh/.zshenv']);
    expect(changed.argv[4]).not.toBe(first.argv[4]);
    expect(first.input.split('\n').map((line) => Buffer.from(line, 'base64').toString())).toEqual(['two', 'one', '']);
});

test('a plain shell inside asks for the integration, and a launch, an agent or a command never does', async () => {
    const runs: BootRun[] = [];
    const sessions = await harness(runs, true);

    await sessions.create('shell');
    await sessions.create('launch', { exec: 'bun dev' });
    await sessions.create('typed', { command: 'ls' });
    await sessions.create('agent', { agent: { kind: 'claude' } });

    expect(runs[0]).toEqual({ kind: 'shell', integration: INSIDE_SHELL_INTEGRATION });
    expect(runs[1]).toEqual({ kind: 'shell-command', command: 'bun dev' });
    expect(runs.slice(2)).toEqual([{ kind: 'shell' }, { kind: 'shell' }]);
    // The machine's integration names files here, which a shell inside cannot read.
    expect(sessions.adapter.forSession('shell').options.env.ZDOTDIR).toBeUndefined();
});

test('a manager without shell integration starts a shell inside without it too', async () => {
    const runs: BootRun[] = [];
    const sessions = await harness(runs, false);

    await sessions.create('shell');

    expect(runs).toEqual([{ kind: 'shell' }]);
});

test('the shell of a bound folder gets the integration, and the cwd it reports inside reaches screen and client as the folder here', async () => {
    const runs: BootRun[] = [];
    const sessions = await harness(runs, true, [{ host: '/home/person/app', inside: '/workspaces/app' }]);
    const recorder = new Recorder();
    sessions.manager.subscribe('client', recorder.sink());

    await sessions.create('shell');
    await sessions.manager.attach('shell', 'client', 80, 24);
    const pty = sessions.adapter.forSession('shell');
    pty.emit('\x1b]7;file://localhost/workspaces/app/src\x07$ ');

    expect(runs).toEqual([{ kind: 'shell', integration: INSIDE_SHELL_INTEGRATION }]);
    expect(recorder.output).toContain('\x1b]7;file:///home/person/app/src\x07');
    expect(recorder.output).not.toContain('/workspaces/app');
    expect((await sessions.manager.attach('shell', 'other', 80, 24)).screen).toContain('"cwd":"/home/person/app/src"');

    // A folder that exists only inside goes by the path that names it as one there.
    const named = insideOnlyFrom(projectKey('p1'), ['workspaces', 'app.worktrees', 'fix']);
    jest.useFakeTimers();
    pty.emit('\r\n\x1b]7;file://localhost/workspaces/app.worktrees/fix\x07$ ');
    jest.advanceTimersByTime(16);
    jest.useRealTimers();
    expect(recorder.output).toContain(`\x1b]7;${pathToFileURL(named).href}\x07`);
    expect((await sessions.manager.attach('shell', 'third', 80, 24)).screen).toContain(`"cwd":${JSON.stringify(named)}`);
});
