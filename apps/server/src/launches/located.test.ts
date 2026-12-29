import { describe, expect, test } from 'bun:test';
import { win32 } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { LaunchConfigEntry } from '@ruimte/contracts';
import { approvalPlace } from '../sessions/command-approvals.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { detectDiskOf, detectLaunches, detectPathsOf, type DetectDisk } from './detect.ts';
import { probeInside } from './inside-probe.ts';
import { LaunchRunner, type LaunchSessions } from './runner.ts';
import { LaunchError, LaunchStore } from './store.ts';
import { choicesIn } from './test-helpers.ts';

const FOLDER = '/workspaces/app';
const LOCATION = { environment: 'ext/containers', instance: 'box' };
const PLACE = approvalPlace(FOLDER, LOCATION);

const server: LaunchConfigEntry = {
    id: 'server',
    name: 'Server',
    kind: 'service',
    cwd: 'web',
    command: 'bun run dev',
    url: 'http://localhost:5173',
    autostart: true,
    shared: false
};

/* Approvals in memory, by place, key and digest. */
function memoryApprovals() {
    const kept = new Set<string>();
    return {
        kept,
        has: (place: string, key: string, digest: string) => kept.has(JSON.stringify([place, key, digest])),
        approve: async (place: string, key: string, digest: string) => {
            kept.add(JSON.stringify([place, key, digest]));
        }
    };
}

/* A store over one project inside an instance, whose file system says not ready while `ready` is false. */
function locatedStore(fs: FakeProjectFs, state: { ready: boolean } = { ready: true }) {
    const approvals = memoryApprovals();
    const store = new LaunchStore({
        projects: {
            folderOf: (projectId) => (projectId === 'p1' ? FOLDER : null),
            placeOf: () => {
                if (!state.ready) {
                    throw new LaunchError('environment-not-ready', 'This project lives in Box, which is not ready. Start it first.');
                }
                return { fs, approvals: PLACE };
            },
            worktreePaths: async () => []
        },
        approvals,
        afterSettle: choicesIn(),
        beforeStart: choicesIn(),
        seams: new FakeWatch()
    });
    return { store, approvals };
}

/* Sessions that only note what was created. */
function notingSessions(): LaunchSessions & { created: Array<{ sessionId: string; cwd: string; exec: string }> } {
    const created: Array<{ sessionId: string; cwd: string; exec: string }> = [];
    return {
        created,
        create: async ({ sessionId, cwd, exec }) => {
            created.push({ sessionId, cwd, exec });
        },
        interrupt: () => undefined,
        signal: async () => undefined,
        remove: async () => undefined,
        observeExit: () => () => undefined
    };
}

describe('the launches of a project inside an environment', () => {
    test('are read and written through its file system, with the path inside as their folder', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' }).seed({ [`${FOLDER}/web/package.json`]: '{}' });
        const { store } = locatedStore(fs);

        const rev = await store.save('p1', 0, [server]);

        expect(rev).toBe(1);
        expect(JSON.parse(fs.text(`${FOLDER}/.ruimte/private/launches.json`)!).launches[0].command).toBe('bun run dev');
        const [resolved] = await store.resolveAll('p1');
        expect(resolved!.cwd).toBe(`${FOLDER}/web`);
        store.closeAll();
    });

    test('are approved under the instance and the path inside, never the bare path', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const { store, approvals } = locatedStore(fs);

        await store.save('p1', 0, [server]);

        expect([...approvals.kept].every((entry) => JSON.parse(entry)[0] === PLACE)).toBe(true);
        expect(approvals.kept.size).toBe(1);
        expect((await store.read('p1')).approved).toEqual(['server']);
        store.closeAll();
    });

    test('are approved for its worktrees under the instance too', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const { store, approvals } = locatedStore(fs);
        await store.save('p1', 0, [server]);

        await store.approveWorktrees('p1', 'server');

        expect([...approvals.kept].map((entry) => JSON.parse(entry)[0])).toEqual([PLACE, PLACE]);
        expect((await store.read('p1')).worktrees).toEqual(['server']);
        store.closeAll();
    });

    test('take an interrupted save from its own files, never from the machine', async () => {
        const own = `${FOLDER}/.ruimte/private/launches.json`;
        const after = JSON.stringify({ version: 1, rev: 4, order: [], launches: [], overlays: {} });
        const fs = new FakeProjectFs({ key: 'ext/containers/box' }).seed({
            [`${FOLDER}/.ruimte/private/pending-launches.json`]: JSON.stringify({ version: 1, files: [{ path: own, before: null, after }] })
        });
        const { store } = locatedStore(fs);

        expect((await store.read('p1')).rev).toBe(4);
        expect(fs.text(own)).toBe(after);
        store.closeAll();
    });

    test('refuse a folder outside the project in the flavor of the path inside', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const { store } = locatedStore(fs);

        await expect(store.save('p1', 0, [{ ...server, cwd: '../elsewhere' }])).rejects.toMatchObject({ code: 'launches-invalid' });
        store.closeAll();
    });

    test('are refused with the reason while the instance is not ready', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const { store } = locatedStore(fs, { ready: false });

        await expect(store.read('p1')).rejects.toMatchObject({ code: 'environment-not-ready' });
    });

    test('autostart once the instance is ready, never before, and are placed by their project', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const state = { ready: true };
        const { store } = locatedStore(fs, state);
        await store.save('p1', 0, [server]);
        store.closeAll();
        state.ready = false;
        const sessions = notingSessions();
        const checked: string[] = [];
        const runner = new LaunchRunner({
            store,
            sessions,
            checkCwd: async (_folder, cwd, projectId) => {
                checked.push(`${projectId} ${cwd}`);
            },
            probe: async () => false
        });

        await runner.opened('p1');
        expect(sessions.created).toEqual([]);

        state.ready = true;
        await runner.readyAgain(['p1']);
        await runner.readyAgain(['p1']);

        expect(sessions.created.map((created) => created.cwd)).toEqual([`${FOLDER}/web`]);
        expect(checked).toEqual([`p1 ${FOLDER}/web`]);
        expect(runner.projectOfSession(sessions.created[0]!.sessionId)).toBe('p1');
        runner.close();
        store.closeAll();
    });

    test('a project closed while its instance was not ready autostarts nothing once it is', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' });
        const state = { ready: true };
        const { store } = locatedStore(fs, state);
        await store.save('p1', 0, [server]);
        store.closeAll();
        state.ready = false;
        const sessions = notingSessions();
        const runner = new LaunchRunner({ store, sessions, checkCwd: async () => undefined, probe: async () => false });

        await runner.opened('p1');
        await runner.end('p1');
        state.ready = true;
        await runner.readyAgain(['p1']);

        expect(sessions.created).toEqual([]);
        runner.close();
    });

    test('are detected from the files inside', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' }).seed({
            [`${FOLDER}/package.json`]: JSON.stringify({ scripts: { dev: 'vite' } }),
            [`${FOLDER}/bun.lock`]: ''
        });

        const suggestions = await detectLaunches(FOLDER, [], { disk: detectDiskOf(fs, null) });

        expect(suggestions.map((suggestion) => [suggestion.launch.command, suggestion.launch.url])).toEqual([['bun run dev', 'http://localhost:5173']]);
    });

    test('are detected in every checkout the folder holds there, found with git inside', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box', spawn: () => ({ code: 128, stdout: new Uint8Array(), stderr: 'not a repository' }) }).seed({
            [`${FOLDER}/api/.git`]: 'gitdir: /elsewhere',
            [`${FOLDER}/api/package.json`]: JSON.stringify({ scripts: { dev: 'vite' } }),
            [`${FOLDER}/api/bun.lock`]: ''
        });
        const { store } = locatedStore(fs);

        const suggestions = await store.detect('p1');

        expect(suggestions.map((suggestion) => [suggestion.launch.cwd, suggestion.launch.command])).toEqual([['api', 'bun run dev']]);
        expect(fs.spawned.every(({ options }) => options.cwd.startsWith(FOLDER))).toBe(true);
        expect(fs.spawned.length).toBeGreaterThan(0);
    });

    test('take paths apart in the flavor of their disk, never the machine', async () => {
        const runFile = `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Web" type="js.build_tools.npm" factoryName="npm">
    <package-json value="$PROJECT_DIR$/web/package.json" />
    <command value="run" />
    <scripts><script value="dev" /></scripts>
  </configuration>
</component>`;
        const inside = new FakeProjectFs({ key: 'ext/containers/box' }).seed({
            [`${FOLDER}/.run/web.run.xml`]: runFile,
            [`${FOLDER}/web/package.json`]: JSON.stringify({ scripts: { dev: 'vite' } })
        });
        // A Windows machine's own disk, as detection reads it: its paths in the win32 flavor.
        const files = new Map([
            ['C:\\work\\app\\.run\\web.run.xml', runFile],
            ['C:\\work\\app\\web\\package.json', JSON.stringify({ scripts: { dev: 'vite' } })]
        ]);
        const windows: DetectDisk = {
            paths: detectPathsOf(win32),
            home: 'C:\\Users\\dev',
            text: async (path) => files.get(path) ?? null,
            exists: async (path) => files.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}\\`)),
            entries: async (directory) => {
                const below = [...files.keys()].filter((file) => file.startsWith(`${directory}\\`)).map((file) => file.slice(directory.length + 1).split('\\'));
                const names = new Map(below.map((parts) => [parts[0]!, parts.length === 1]));
                return [...names].map(([name, file]) => ({ name, file, directory: !file }));
            }
        };

        const seen = (suggestions: Awaited<ReturnType<typeof detectLaunches>>) =>
            suggestions.map((suggestion) => [suggestion.source, suggestion.path, suggestion.launch.cwd ?? '', suggestion.private]);

        expect(seen(await detectLaunches(FOLDER, [], { disk: detectDiskOf(inside, null) }))).toEqual([['run-xml', '.run/web.run.xml', 'web', false]]);
        expect(seen(await detectLaunches('C:\\work\\app', [], { disk: windows }))).toEqual([['run-xml', '.run/web.run.xml', 'web', false]]);
    });
});

describe('a run configuration that names the home folder', () => {
    const runFile = `<component name="ProjectRunConfigurationManager">
  <configuration default="false" name="Serve" type="PhpBuiltInWebServerConfigurationType" factoryName="PHP Built-in Web Server" document_root="$USER_HOME$/public" port="8000" host="localhost" />
</component>`;
    const inside = () => new FakeProjectFs({ key: 'ext/containers/box' }).seed({ [`${FOLDER}/.run/serve.run.xml`]: runFile });

    test("means the one inside, never the machine's", async () => {
        const [suggestion] = await detectLaunches(FOLDER, [], { disk: detectDiskOf(inside(), '/home/dev') });

        expect(suggestion?.launch.command).toContain('/home/dev/public');
    });

    test('is not imported while that folder is unknown', async () => {
        const suggestions = await detectLaunches(FOLDER, [], { disk: detectDiskOf(inside(), null) });

        expect(suggestions.filter((suggestion) => suggestion.unsupported === undefined)).toEqual([]);
        expect(JSON.stringify(suggestions)).toContain('$USER_HOME$');
    });
});

test('the launches of a project are read again once its instance is ready, and the clients hear it', async () => {
    const fs = new FakeProjectFs({ key: 'ext/containers/box' });
    const { store } = locatedStore(fs);
    await store.save('p1', 0, [server]);
    const heard: unknown[] = [];
    store.subscribe('c1', (event) => heard.push(event));
    const path = `${FOLDER}/.ruimte/private/launches.json`;
    const file = JSON.parse(fs.text(path)!);
    fs.seed({ [path]: JSON.stringify({ ...file, rev: 7, launches: [{ ...file.launches[0], name: 'Renamed' }] }) });

    await store.reload('p1');

    expect(heard).toMatchObject([{ event: 'launches.changed', payload: { projectId: 'p1', document: { rev: 7, launches: [{ name: 'Renamed' }] } } }]);
    store.closeAll();
});

describe('a service inside', () => {
    test('is asked for on the loopback inside, through the guest', async () => {
        const asked: string[] = [];
        const fs = new FakeProjectFs({
            key: 'ext/containers/box',
            spawn: (argv) => {
                asked.push(`${argv.at(-2)}:${argv.at(-1)}`);
                return { code: argv.at(-2) === '::1' ? 0 : 1, stdout: new Uint8Array(), stderr: '' };
            }
        }).seed({ [`${FOLDER}/README.md`]: '' });

        expect(await probeInside(fs, FOLDER, 'localhost', 5173)).toBe(true);
        expect(asked).toEqual(['127.0.0.1:5173', '::1:5173']);
    });

    test('is asked for on both loopbacks when it listens on every address', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' }).seed({ [`${FOLDER}/README.md`]: '' });
        await probeInside(fs, FOLDER, '::', 5173);

        expect(fs.spawned.map(({ argv }) => argv.slice(-2))).toEqual([
            ['127.0.0.1', '5173'],
            ['::1', '5173']
        ]);
    });

    test('that nothing answers is not running', async () => {
        const fs = new FakeProjectFs({ key: 'ext/containers/box' }).seed({ [`${FOLDER}/README.md`]: '' });

        expect(await probeInside(fs, FOLDER, '127.0.0.1', 5173)).toBe(false);
    });
});
