import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchStatus } from '@ruimte/contracts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { freePort } from '../free-port-test-helpers.ts';
import { foregroundGroup } from '../processes/foreground.ts';
import { BunPtyAdapter } from '../pty/bun-pty.ts';
import { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionManager } from '../sessions/manager.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import { testPath, waitFor } from '../sessions/test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { LaunchRunner } from './runner.ts';
import { managerSessions } from './sessions.ts';
import { DESCRIBED_ON_MACHINE } from './spelling.ts';
import { LaunchStore } from './store.ts';
import { choicesIn } from './test-helpers.ts';

/*
 * What no fake can prove: that a real login shell runs the command, that a real port answers the
 * probe, and that Ctrl+C in the terminal reaches the server behind the shell.
 */

let root: string;
let manager: SessionManager;
let store: LaunchStore;
let runner: LaunchRunner;
let statuses: LaunchStatus[];

function lastOf(launchId: string): LaunchStatus | undefined {
    return statuses.findLast((status) => status.launchId === launchId);
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-launch-')));
    const approvals = new CommandApprovals(join(root, 'home'));
    await approvals.load();
    store = new LaunchStore({
        projects: {
            folderOf: () => root,
            worktreePaths: () => Promise.resolve([]),
            environmentOf: () => null,
            describedIn: () => Promise.resolve(DESCRIBED_ON_MACHINE)
        },
        approvals,
        afterSettle: choicesIn(),
        beforeStart: choicesIn()
    });
    // A home of its own, so the profile a login shell reads is empty.
    manager = new SessionManager({ ...OPEN_BOUNDS, adapter: new BunPtyAdapter(), env: { PATH: testPath, HOME: root, SHELL: '/bin/bash' } });
    runner = new LaunchRunner({
        store,
        sessions: managerSessions(manager, foregroundGroup),
        checkCwd: (folder, cwd) => checkCwd(folder, cwd, () => Promise.resolve([]))
    });
    statuses = [];
    runner.subscribe('c1', (event) => {
        if (event.event === 'launch.status') {
            statuses.push(event.payload);
        }
    });
});

afterEach(async () => {
    runner.close();
    store.closeAll();
    manager.killAll();
    await waitFor(() => manager.list().every((session) => session.exited), 'every shell to exit').catch(() => undefined);
    await rm(root, { recursive: true, force: true });
});

describe('a launch in a real shell', () => {
    test('a server runs once its port answers and stops on Ctrl+C', async () => {
        const port = await freePort();
        const command = `'${process.execPath}' -e 'Bun.serve({ port: ${port}, fetch: () => new Response("ok") }); console.log("listening")'`;
        await store.save('p1', 0, [{ id: 'serve', name: 'Serve', kind: 'service', command, url: `http://localhost:${port}`, shared: false }]);

        expect(await runner.start('p1', 'serve', { actor: 'person' })).toEqual({ outcome: 'started' });
        await waitFor(() => lastOf('serve')?.state === 'running', 'the server to answer', 10_000);
        expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('ok');

        await runner.stop('p1', 'serve');
        await waitFor(() => lastOf('serve')?.state === 'exited', 'the server to stop', 10_000);
        expect(lastOf('serve')?.stopped).toBe(true);
    });
});

// The checkouts of the folder come from a real git.
test('what a project describes is not answered from this machine while its environment is away', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    const fs = new FakeProjectFs();
    fs.refuse(root, 'ended');
    const away = new LaunchStore({
        projects: {
            folderOf: () => root,
            worktreePaths: () => Promise.resolve([]),
            environmentOf: () => null,
            describedIn: () => Promise.resolve({ fs, spell: (path) => path })
        },
        approvals: new CommandApprovals(join(root, 'home')),
        afterSettle: choicesIn(),
        beforeStart: choicesIn()
    });

    await expect(away.detect('p1')).rejects.toMatchObject({ code: 'environment-not-ready' });
});
