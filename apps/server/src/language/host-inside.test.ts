import { beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileUri } from '@adecore/lsp';
import { LANGUAGE_ERROR_CODES, type LanguageServerStatus } from '@ruimte/contracts';
import { NO_MACHINE_HOME } from '../disk/machine-home.ts';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { projectKey } from '../disk/place-key.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { changeRefusal } from '../fs/inside-place.ts';
import * as reporter from '../telemetry/reporter.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { SessionEvent } from '../wire.ts';
import { CustomLanguageServers } from './custom.ts';
import { LanguageHost } from './host.ts';
import type { InsideExec, LanguageInside } from './inside.ts';
import { nativeProgramFile, nativeStubsOf } from './native.ts';
import type { ProjectSqlSettings } from './profiles.ts';
import type { LanguageProcessSpec } from './runtime.ts';
import { STABLE_AFTER_MS } from './server.ts';
import { fakeStubScripts, fakeSpawner, FULL_CAPABILITIES, settle, type FakeSpawner } from './test-fakes.ts';
import { WorktreeBuildChoices } from './worktree-build.ts';

/* Where the environment shows the project's folder. */
const INSIDE = '/workspaces/app';
const KEY = projectKey('p1');
const newHome = tempHomes('ruimte-language-inside-');
let root = '';
/* The project's folder on this machine. */
let app = '';

beforeEach(async () => {
    root = await newHome();
    app = join(root, 'app');
    await mkdir(join(app, 'src'), { recursive: true });
    await writeFile(join(app, 'package.json'), '{}');
    await writeFile(join(app, 'src', 'a.ts'), 'let a = 1;\n');
});

interface InsideRig {
    host: LanguageHost;
    spawner: FakeSpawner;
    /* What is inside, by the paths there. */
    fs: FakeProjectFs;
    execs: number;
    /* The specs the exec was asked to start, as the server built them. */
    specs: LanguageProcessSpec[];
    /* What the PATH inside finds, which a test changes as an install there would. */
    programs: Set<string>;
    /* The statuses the client heard, in order. */
    heard: LanguageServerStatus[];
    /* Everything the client heard. */
    events: SessionEvent[];
    /* The environment goes before anyone was told. */
    cut: () => void;
    /* The time the servers read. */
    time: { now: number };
    /* The environment comes back or goes. */
    turn: (ready: boolean) => Promise<void>;
    /* Settles once the project's server of a kind says it is ready, or fails once it says it crashed, unless it did so before. */
    ready: (server?: string, afterCrash?: boolean) => Promise<void>;
}

function insideRig(
    options: {
        programs?: string[];
        ready?: boolean;
        agentWorktrees?: { main: string; paths: string[] };
        capabilities?: Parameters<typeof fakeSpawner>[0];
        /* The home inside, for the short programs that copy PHP's stubs there. */
        home?: string;
        untrusted?: (path: string) => boolean;
        sql?: ProjectSqlSettings;
    } = {}
): InsideRig {
    const spawner = fakeSpawner(options.capabilities);
    const fs: FakeProjectFs = new FakeProjectFs({
        ...(options.home === undefined ? {} : { spawn: fakeStubScripts(() => fs, options.home) })
    }).seed({ [`${INSIDE}/src/a.ts`]: 'let a = 1;\n' });
    const mounted = new MountedFs(fs, { life: 1, paths: new PathMap(KEY, [{ host: app, inside: INSIDE }]), title: 'Box' });
    const specs: LanguageProcessSpec[] = [];
    const programs = new Set(options.programs ?? ['tsgo']);
    const listeners = new Set<(status: LanguageServerStatus) => void>();
    const readyListeners = new Set<Parameters<LanguageInside['onChange']>[0]>();
    let isReady = options.ready !== false;
    const requireReady = (): void => {
        if (!isReady) {
            throw new Error('Box is stopped');
        }
    };
    const rig: InsideRig = {
        host: undefined as unknown as LanguageHost,
        spawner,
        fs,
        execs: 0,
        specs,
        programs,
        heard: [],
        events: [],
        time: { now: 1_000 },
        cut: () => {
            isReady = false;
        },
        turn: async (ready) => {
            isReady = ready;
            for (const listener of readyListeners) {
                listener(KEY);
            }
            await settle();
        },
        ready: (server = 'typescript', afterCrash = false) => waitReady(rig.host, listeners, server, afterCrash)
    };
    const exec: InsideExec = {
        title: 'Box',
        find: async (wanted) => new Set(wanted.filter(({ program }) => programs.has(program)).map(({ server }) => server)),
        spawn: (spec) => {
            specs.push(spec);
            return spawner.spawn(spec);
        }
    };
    const inside: LanguageInside = {
        homeOf: (projectId) => (projectId === 'p1' ? { key: KEY, environment: 'ext/box', title: 'Box' } : null),
        fsOf: () => {
            requireReady();
            return mounted;
        },
        agentWorktrees: () => {
            requireReady();
            return Promise.resolve(options.agentWorktrees ?? null);
        },
        changeRefusal: async (projectId, paths) => {
            requireReady();
            const home = { refuse: async () => undefined, refuseHolding: async () => undefined, policy: async () => NO_MACHINE_HOME };

            return await changeRefusal({ projectId, fs: mounted, folder: app, roots: [app], shownWorktrees: async () => [], within: null, home }, paths);
        },
        exec: async () => {
            requireReady();
            rig.execs++;
            return exec;
        },
        onChange: (listener) => {
            readyListeners.add(listener);
            return () => readyListeners.delete(listener);
        }
    };
    rig.host = new LanguageHost({
        root,
        folderOf: (projectId) => (projectId === 'p1' ? app : projectId === 'machine' ? root : null),
        agentWorktrees: async (folder) => ({ main: folder, paths: [] }),
        holders: () => ['client-1'],
        machineHome: { refuse: async () => undefined },
        untrusted: (path) => options.untrusted?.(path) === true,
        // A server of the machine would start here; none may for a project linked to an environment.
        spawn: () => {
            throw new Error('started on the machine');
        },
        now: () => rig.time.now,
        worktreeBuild: new WorktreeBuildChoices({ path: join(root, 'worktree-build.json') }),
        custom: new CustomLanguageServers({ path: join(root, 'custom.json'), resolve: (command) => `/bin/${command}` }),
        inside,
        sqlSettings: async () => options.sql ?? null,
        // `load` looks for the machine's toolchains; a runner that has one on its PATH would start its `--version` here.
        findProgram: () => [],
        run: async (spec) => {
            throw new Error(`ran ${spec.command} on the machine`);
        }
    });
    rig.host.subscribe('client-1', (event) => {
        rig.events.push(event);
        if (event.event !== 'language.status' || event.payload.projectId !== 'p1') {
            return;
        }
        rig.heard.push(event.payload.status);
        for (const listener of listeners) {
            listener(event.payload.status);
        }
    });
    return rig;
}

function statusOf(statuses: LanguageServerStatus[], server: string): LanguageServerStatus | undefined {
    return statuses.find((status) => status.server === server);
}

/*
 * Waits on the status the server itself reports, never on a count of event loop turns: a PHP start first reads and
 * hashes the stubs on the disk of the machine, which takes as long as the disk takes.
 */
async function waitReady(host: LanguageHost, heard: Set<(status: LanguageServerStatus) => void>, server: string, afterCrash: boolean): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const judge = (status: LanguageServerStatus | undefined): void => {
        if (status?.server !== server) {
            return;
        }
        if (status.state === 'ready') {
            resolve();
        } else if (status.state === 'crashed' && !afterCrash) {
            reject(new Error(`${server} crashed: ${status.message ?? ''}`));
        }
    };
    // Listening before the first look, so a status that changes during it is heard.
    heard.add(judge);
    try {
        judge(statusOf(await host.status('p1'), server));
        await promise;
    } finally {
        heard.delete(judge);
    }
    // What follows ready (the documents it opens) runs on promises of the fakes alone.
    await settle();
}

const STUBS_COMMIT = 'a'.repeat(40);

/* A PHP server installed on the machine as an earlier Ruimte laid it out, with its stubs beside it. */
async function phpOnTheMachine(): Promise<void> {
    const install = join(root, 'php-native', 'versions', '1.0.0');
    const program = join(install, 'bin', nativeProgramFile('php-native', process.platform));
    const stubs = nativeStubsOf(join(root, 'php-native'), STUBS_COMMIT);
    await mkdir(join(install, 'bin'), { recursive: true });
    await writeFile(program, '');
    await mkdir(join(stubs, 'standard'), { recursive: true });
    await writeFile(join(stubs, 'standard', 'basic.php'), '<?php\n');
    await writeFile(join(stubs, '.complete'), '');
    await writeFile(
        join(install, 'installed.json'),
        JSON.stringify({ versions: { 'php-language-server': '1.0.0' }, version: '1.0.0', source: 'release', stubs: STUBS_COMMIT, executable: program })
    );
    await writeFile(join(root, 'php-native', 'current.json'), JSON.stringify({ current: '1.0.0' }));
}

describe('the servers of a project linked to an environment', () => {
    it("gives the PHP server inside the machine's stubs, copied there, and its storage there, so it fetches nothing", async () => {
        await phpOnTheMachine();
        const { host, spawner, fs, specs, ready } = insideRig({ programs: ['php-language-server'], home: '/home/dev' });
        await host.load();

        await host.open('client-1', { projectId: 'p1', path: 'index.php', languageId: 'php', text: '<?php\n' });
        // The stubs are read from the disk of the machine first.
        await ready('php-native');

        expect(specs[0]).toMatchObject({ command: 'php-language-server', args: ['--stdio'], cwd: app });
        const [server] = spawner.processes;
        const options = (server!.server.paramsOf('initialize')[0] as { initializationOptions: { stubsPath: string; storagePath: string } })
            .initializationOptions;
        expect(options.storagePath).toBe('/home/dev/.cache/ruimte/php-language-server');
        expect(options.stubsPath).toMatch(/^\/home\/dev\/\.cache\/ruimte\/php-stubs\/[0-9a-f]{16}$/);
        expect(fs.text(`${options.stubsPath}/standard/basic.php`)).toBe('<?php\n');
        expect(fs.exists(`${options.stubsPath}/.complete`)).toBe(true);
    });

    it('starts no PHP server inside while the machine has no stubs to give it', async () => {
        const { host, specs } = insideRig({ programs: ['php-language-server'], home: '/home/dev' });
        await host.load();

        await host.open('client-1', { projectId: 'p1', path: 'index.php', languageId: 'php', text: '<?php\n' });
        await settle();
        const php = statusOf(await host.status('p1'), 'php-native');

        expect(specs).toHaveLength(0);
        expect(php?.state).toBe('crashed');
        expect(php?.message).toContain('Install the PHP language server on this machine first');
    });

    it('runs its server inside by its name, with no PATH of the machine', async () => {
        const { host, spawner, specs, ready } = insideRig();

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();

        expect(opened.servers).toEqual(['typescript']);
        expect(specs).toHaveLength(1);
        expect(specs[0]).toMatchObject({ command: 'tsgo', args: ['--lsp', '--stdio'], cwd: app });
        expect(specs[0]!.env.PATH).toBeUndefined();
        const [process] = spawner.processes;
        expect(process!.server.documents.has(pathToFileUri(join(app, 'src', 'a.ts')))).toBe(true);
        expect((process!.server.paramsOf('initialize')[0] as { rootUri: string }).rootUri).toBe(pathToFileUri(app));
    });

    it('reads the SQL of each file by its path inside, without the schema files of this machine', async () => {
        const consoles = join(root, 'consoles');
        const { host, spawner, ready } = insideRig({
            programs: ['sql-language-server'],
            sql: {
                sql: {
                    dialect: 'mysql',
                    schema: join(root, 'shop.json'),
                    overrides: [
                        { path: consoles, dialect: 'mysql' },
                        { path: join(app, 'q.sql'), dialect: 'sqlite', schema: join(root, 'q.json') }
                    ]
                },
                unbound: [join(app, 'none.sql')]
            }
        });
        await host.open('client-1', { projectId: 'p1', path: 'q.sql', languageId: 'sql', text: 'select 1;\n' });
        await ready('sql-native');
        const { server } = spawner.processes[0]!;
        const read = { dialect: 'mysql', overrides: [{ path: `${INSIDE}/q.sql`, dialect: 'sqlite' }] };

        expect(server.paramsOf('initialize')[0]).toMatchObject({ initializationOptions: { sqlLanguageServer: read } });
        await host.sqlChanged('p1');
        expect(JSON.stringify(server.paramsOf('workspace/didChangeConfiguration'))).not.toContain(root);
    });

    it('says what to install inside when the environment lacks a server, and starts nothing', async () => {
        const { host, specs } = insideRig({ programs: [] });

        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await settle();
        const typescript = statusOf(await host.status('p1'), 'typescript');

        expect(specs).toHaveLength(0);
        expect(typescript).toMatchObject({ state: 'not-installed', unavailable: true, version: '' });
        expect(typescript?.message).toContain('tsgo is not installed in Box');
        expect(typescript?.message).toContain('npm install -g @typescript/native-preview');
    });

    it('lists Vue as a server that does not run inside, and keeps scripts on TypeScript there', async () => {
        const { host } = insideRig();

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/App.vue', languageId: 'vue', text: '<template></template>\n' });
        const vue = statusOf(await host.status('p1'), 'vue');

        expect(opened.servers).toEqual([]);
        expect(vue).toMatchObject({ state: 'not-installed', unavailable: true });
    });

    it('refuses no kind that has nothing to run inside: its server stays not there, never started, with the reason', async () => {
        await writeFile(
            join(root, 'custom.json'),
            JSON.stringify({
                servers: [
                    { id: 'custom:1', name: 'Mine', command: 'mine', args: [], env: {}, languages: ['typescript'], patterns: [], approval: 'edited by hand' }
                ]
            })
        );
        const { host, specs } = insideRig({ programs: ['tsgo', 'mine'] });
        await host.load();
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        const project = (host as unknown as { projects: Map<string, unknown> }).projects.get('p1');
        const ensure = (kind: string) => (host as unknown as { ensureServer(project: unknown, kind: string): unknown }).ensureServer(project, kind);

        expect(() => ensure('vue')).not.toThrow();
        expect(() => ensure('custom:1')).not.toThrow();
        await settle();
        const statuses = await host.status('p1');

        expect(specs.some((spec) => spec.command === 'mine')).toBe(false);
        expect(statusOf(statuses, 'vue')).toMatchObject({ state: 'not-installed', unavailable: true });
        expect(statusOf(statuses, 'vue')?.message).toContain('not inside Box: it pairs with the TypeScript SDK');
        expect(statusOf(statuses, 'custom:1')).toMatchObject({ state: 'crashed' });
    });

    it('says why while the environment is not ready', async () => {
        const { host } = insideRig({ ready: false });

        const typescript = statusOf(await host.status('p1'), 'typescript');

        expect(typescript?.state).toBe('not-installed');
        expect(typescript?.message).toContain('Box is not ready: Box is stopped');
    });

    it("runs a server of a person's own inside by the command they saved, with its arguments, variables and options", async () => {
        const { host, spawner, specs, ready } = insideRig({ programs: ['tsgo', 'mine'] });
        const saved = await host.customSave({
            name: 'Mine',
            command: 'mine',
            args: ['--stdio'],
            env: { MINE_LOG: 'off' },
            languages: ['typescript'],
            patterns: [],
            initializationOptions: { strict: true }
        });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready(saved.id);

        expect(opened.servers).toEqual(['typescript', saved.id]);
        const spec = specs.find((candidate) => candidate.command === 'mine');
        expect(spec).toMatchObject({ args: ['--stdio'], cwd: app });
        expect(spec?.approvedEnv?.MINE_LOG).toBe('off');
        const options = spawner.processes.map(
            (candidate) => (candidate.server.paramsOf('initialize')[0] as { initializationOptions?: unknown }).initializationOptions
        );
        expect(options).toContainEqual({ strict: true });
        expect(statusOf(await host.status('p1'), saved.id)).toMatchObject({ name: 'Mine', state: 'ready' });
    });

    it("says what to install inside when the environment lacks the command of a person's own server, and starts it not", async () => {
        const { host, specs } = insideRig({ programs: ['tsgo'] });
        const saved = await host.customSave({ name: 'Mine', command: 'mine', args: [], languages: ['typescript'], patterns: [] });

        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await settle();
        const own = statusOf(await host.status('p1'), saved.id);

        expect(specs.some((spec) => spec.command === 'mine')).toBe(false);
        expect(own).toMatchObject({ name: 'Mine', state: 'not-installed', unavailable: true });
        expect(own?.message).toBe(
            'mine is not on the PATH of a login shell in Box. Install it there. Ruimte looks for it again each time the language servers of the project are shown'
        );
    });

    it('leaves the scripts of a project that uses Vue to TypeScript inside', async () => {
        const { host, fs } = insideRig();
        fs.seed({ [`${INSIDE}/package.json`]: JSON.stringify({ dependencies: { vue: '3' } }) });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });

        expect(opened.servers).toEqual(['typescript']);
    });

    it("says nothing of installing a server of a person's own that they removed", async () => {
        const { host, heard } = insideRig({ programs: ['tsgo'] });
        const saved = await host.customSave({ name: 'Mine', command: 'mine', args: [], languages: ['typescript'], patterns: [] });
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await settle();

        await host.customRemove(saved.id);

        const told = heard.filter((status) => status.server === saved.id);
        expect(told.at(-1)?.state).toBe('stopped');
    });

    it("starts no held server of a person's own inside either", async () => {
        await writeFile(
            join(root, 'custom.json'),
            JSON.stringify({
                servers: [
                    { id: 'custom:1', name: 'Mine', command: 'mine', args: [], env: {}, languages: ['typescript'], patterns: [], approval: 'edited by hand' }
                ]
            })
        );
        const { host, specs } = insideRig({ programs: ['tsgo', 'mine'] });
        await host.load();

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });

        expect(opened.servers).toEqual(['typescript']);
        expect(specs.some((spec) => spec.command === 'mine')).toBe(false);
        expect(statusOf(await host.status('p1'), 'custom:1')?.state).toBe('crashed');
    });

    it("gives work another machine sent no server of a person's own inside either", async () => {
        const asked: string[] = [];
        const { host } = insideRig({
            programs: ['tsgo', 'mine'],
            untrusted: (path) => {
                asked.push(path);
                return true;
            }
        });
        await host.customSave({ name: 'Mine', command: 'mine', args: [], languages: ['typescript'], patterns: [] });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });

        expect(opened.servers).toEqual(['typescript']);
        expect(asked[0]).toBe(app);
    });

    it('starts and goes on inside where nothing may start on the machine', async () => {
        const stop = provideInsideFolders({ folders: () => [app], worktreeFolders: () => [] });

        try {
            const { host, spawner, specs, ready } = insideRig();
            await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
            await ready();
            await host.stopRefused();

            expect(statusOf(await host.status('p1'), 'typescript')).toMatchObject({ state: 'ready' });
            expect(specs.map((spec) => spec.cwd)).toEqual([app]);
            expect(spawner.processes.map((process) => process.kills)).toEqual([[]]);
        } finally {
            stop();
        }
    });

    it('holds back a kind that builds code in a worktree of an agent inside', async () => {
        const { host } = insideRig({ programs: ['zls'], agentWorktrees: { main: app, paths: [join(app, '.worktrees', 'agent')] } });

        const opened = await host.open('client-1', { projectId: 'p1', path: '.worktrees/agent/main.zig', languageId: 'zig', text: 'const a = 1;\n' });

        expect(opened.servers).toEqual([]);
        expect(statusOf(await host.status('p1'), 'zig')?.buildHeld).toBe(true);
    });

    it('holds back a kind that builds code while the worktrees inside cannot be read, until the environment is back', async () => {
        const { host, turn, specs } = insideRig({ programs: ['zls'], ready: false });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'main.zig', languageId: 'zig', text: 'const a = 1;\n' });
        expect(opened.servers).toEqual([]);

        await turn(true);
        expect(specs.map((spec) => spec.command)).toEqual(['zls']);
        expect(statusOf(await host.status('p1'), 'zig')).toMatchObject({ state: 'ready' });
        expect(statusOf(await host.status('p1'), 'zig')?.buildHeld).toBeUndefined();
    });

    it('refuses a choice on build code while the environment is not ready, and one elsewhere does not wait on it', async () => {
        const { host, turn, ready } = insideRig();
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();
        await turn(false);

        await expect(host.setWorktreeBuild('p1', true)).rejects.toMatchObject({ code: 'language-unavailable', message: 'Box is stopped' });
        expect(await host.setWorktreeBuild('machine', true)).not.toBeEmpty();
    });

    it('says a server is gone with its environment, and starts it again with its documents when that is back, however short it ran', async () => {
        const { host, spawner, heard, turn, ready, execs } = insideRig();
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();
        await spawner.processes[0]!.crash(137);
        await settle();
        expect(heard.at(-1)).toMatchObject({ server: 'typescript', state: 'crashed' });

        await turn(false);
        expect(heard.at(-1)).toMatchObject({ server: 'typescript', state: 'not-installed', message: 'Box is not ready: Box is stopped' });
        expect(spawner.processes).toHaveLength(1);
        expect(execs).toBe(0);

        await turn(true);
        await ready('typescript', true);
        expect(spawner.processes).toHaveLength(2);
        expect(spawner.processes[1]!.server.documents.has(pathToFileUri(join(app, 'src', 'a.ts')))).toBe(true);
        expect(heard.at(-1)).toMatchObject({ server: 'typescript', state: 'ready' });
    });

    it('reports no exit of a server of the environment as a crash of Ruimte', async () => {
        const reported = spyOn(reporter, 'reportHelperExit').mockImplementation(() => undefined);

        try {
            const { host, spawner, heard, ready } = insideRig();
            await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
            await ready();
            await spawner.processes[0]!.crash(137);
            await settle();

            expect(heard.at(-1)).toMatchObject({ server: 'typescript', state: 'crashed' });
            expect(reported).not.toHaveBeenCalled();
        } finally {
            reported.mockRestore();
        }
    });

    it('tells a server that ran on what its SQL is read against now, once its environment is back', async () => {
        const sql: ProjectSqlSettings = { sql: { dialect: 'mysql', overrides: [] }, unbound: [] };
        const { host, spawner, ready, turn } = insideRig({ programs: ['sql-language-server'], sql });
        await host.open('client-1', { projectId: 'p1', path: 'q.sql', languageId: 'sql', text: 'select 1;\n' });
        await ready('sql-native');
        const { server } = spawner.processes[0]!;
        const told = () => server.paramsOf('workspace/didChangeConfiguration');
        const before = told().length;

        await turn(false);
        sql.sql = { dialect: 'sqlite', overrides: [] };
        await host.sqlChanged('p1');
        expect(told()).toHaveLength(before);
        await turn(true);

        expect(told()).toHaveLength(before + 1);
        expect(JSON.stringify(told().at(-1))).toContain('sqlite');
    });

    it('hears of no file outside the project that changed on this machine, which its environment does not have', async () => {
        const { host, spawner, ready } = insideRig({ programs: ['sql-language-server'] });
        await host.open('client-1', { projectId: 'p1', path: 'q.sql', languageId: 'sql', text: 'select 1;\n' });
        await ready('sql-native');
        const { server } = spawner.processes[0]!;
        await server.request('client/registerCapability', {
            registrations: [{ id: 'any', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '/snapshots/*.json' }] } }]
        });

        await host.outsideFilesChanged([{ path: '/snapshots/shop.json', type: 2 }]);
        await settle();

        expect(server.paramsOf('workspace/didChangeWatchedFiles')).toEqual([]);
    });

    it('says why a server that ran for a while does not come back, when its environment went before anyone was told', async () => {
        const { host, spawner, heard, cut, time, ready } = insideRig();
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();
        time.now += STABLE_AFTER_MS;
        cut();
        await spawner.processes[0]!.crash(137);
        await settle();

        expect(heard.at(-1)).toMatchObject({ server: 'typescript', state: 'not-installed', message: 'Box is not ready: Box is stopped' });
    });

    it('starts the servers of a file opened while the environment was not ready once it is, additions of the project included', async () => {
        await writeFile(join(app, 'eslint.config.js'), '');
        const { host, spawner, turn, ready } = insideRig({ programs: ['tsgo', 'vscode-eslint-language-server'], ready: false });
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await settle();
        expect(spawner.processes).toHaveLength(0);

        await turn(true);
        await ready();
        await ready('eslint');
        const statuses = await host.status('p1');
        expect(statusOf(statuses, 'typescript')).toMatchObject({ state: 'ready', documents: 1 });
        expect(statusOf(statuses, 'eslint')).toMatchObject({ state: 'ready', documents: 1 });
    });

    it('starts a server installed inside meanwhile once its statuses are asked for', async () => {
        const { host, spawner, programs, ready } = insideRig({ programs: [] });
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await settle();
        expect(statusOf(await host.status('p1'), 'typescript')?.state).toBe('not-installed');

        programs.add('tsgo');
        await host.status('p1');
        await ready();
        expect(spawner.processes[0]!.server.documents.has(pathToFileUri(join(app, 'src', 'a.ts')))).toBe(true);
    });

    it('tells an agent why a server is not inside, which no install on the machine changes', async () => {
        const { host } = insideRig({ programs: [] });
        const request = { path: join(app, 'src', 'a.ts'), languageId: 'typescript', disk: 'let a = 1;\n', owner: 'agent:1' };

        const servers = await host.forAgent('p1', request, async (document) => document.servers);

        expect(servers).toEqual([{ kind: 'typescript', state: 'not-installed', missingInside: expect.stringContaining('tsgo is not installed in Box') }]);
    });

    it('finds the config files and nested manifests in the folder here, and names them by their paths inside', async () => {
        await writeFile(join(app, 'eslint.config.js'), '');
        await mkdir(join(app, 'apps', 'bridge', 'member'), { recursive: true });
        await writeFile(join(app, 'apps', 'bridge', 'Cargo.toml'), '');
        await writeFile(join(app, 'apps', 'bridge', 'member', 'Cargo.toml'), '');
        const { host, spawner, ready } = insideRig({ programs: ['rust-analyzer', 'vscode-eslint-language-server', 'tsgo'] });

        const script = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: '' });
        const rust = await host.open('client-1', { projectId: 'p1', path: 'apps/bridge/main.rs', languageId: 'rust', text: '' });
        await ready('rust');

        expect(script.servers).toEqual(['typescript', 'eslint']);
        expect(rust.servers).toEqual(['rust']);
        const started = spawner.processes.find(({ spec }) => spec.command === 'rust-analyzer')!;
        expect(JSON.stringify(started.server.paramsOf('initialize')[0])).toContain(`["${INSIDE}/apps/bridge/Cargo.toml"]`);
    });

    it('says how a shell inside calls the SQL server for a file, and why it cannot while it is not there', async () => {
        const { host, programs, turn } = insideRig({ programs: ['sql-language-server'] });
        const call = () => host.shellCallOf('p1', 'sql-native', join(app, 'db', 'a.sql'));

        expect(await call()).toEqual({ program: 'sql-language-server', file: `${INSIDE}/db/a.sql`, seesMachine: false });
        programs.clear();
        expect(await call()).toMatchObject({ program: null, file: `${INSIDE}/db/a.sql`, missing: expect.stringContaining('not installed in Box') });
        await turn(false);
        expect(await call()).toMatchObject({ program: null, missing: expect.stringContaining('Box is stopped') });
        expect(await host.shellCallOf('machine', 'sql-native', join(root, 'a.sql'))).toEqual({ program: null, file: join(root, 'a.sql'), seesMachine: true });
    });

    it('keeps the servers of what is open while the package.json cannot be read, and judges it again once it can', async () => {
        const { host, fs, turn, ready } = insideRig({ programs: ['tsgo', 'tailwindcss-language-server'], ready: false });
        fs.seed({ [`${INSIDE}/package.json`]: JSON.stringify({ devDependencies: { tailwindcss: '4' } }) });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.tsx', languageId: 'typescriptreact', text: '' });
        expect(opened.servers).toEqual(['typescript']);

        await turn(true);
        await ready('tailwind');
        expect(statusOf(await host.status('p1'), 'tailwind')?.documents).toBe(1);
    });

    describe('an edit of a server inside', () => {
        const at = (path: string): string => pathToFileUri(join(app, path));
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
        const text = (uri: string) => ({ textDocument: { uri, version: null }, edits: [{ range, newText: 'x' }] });
        const ours = () => ({ changes: { [at('src/a.ts')]: [{ range, newText: 'x' }] } });
        // Each names a file of the project first, so what is refused is the whole.
        const beyond: [string, () => object][] = [
            ['a file elsewhere on this machine', () => ({ changes: { [at('src/a.ts')]: [], [pathToFileUri(join(root, 'other', 'b.ts'))]: [] } })],
            ['a file behind a link that leads out', () => ({ documentChanges: [text(at('src/a.ts')), text(at('led/b.ts'))] })],
            ['a file it makes there', () => ({ documentChanges: [text(at('src/a.ts')), { kind: 'create', uri: at('led/new.ts') }] })],
            ['a file it moves there', () => ({ documentChanges: [{ kind: 'rename', oldUri: at('src/a.ts'), newUri: at('led/a.ts') }] })],
            ['a file it takes from there', () => ({ documentChanges: [{ kind: 'rename', oldUri: at('led/b.ts'), newUri: at('src/b.ts') }] })],
            ['a file it deletes there', () => ({ documentChanges: [text(at('src/a.ts')), { kind: 'delete', uri: at('led/b.ts') }] })],
            ['what is no file', () => ({ changes: { [at('src/a.ts')]: [], 'untitled:one': [] } })]
        ];

        async function running() {
            const rig = insideRig({
                capabilities: {
                    tsgo: {
                        ...FULL_CAPABILITIES,
                        renameProvider: true,
                        codeActionProvider: { resolveProvider: true },
                        executeCommandProvider: { commands: ['fix'] }
                    }
                }
            });

            rig.fs.link(`${INSIDE}/led`, '/elsewhere').seed({ '/elsewhere/b.ts': 'theirs' });
            await rig.host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
            await rig.ready();

            const { server } = rig.spawner.processes[0]!;
            const ask = (method: string, params: object, server?: string) =>
                rig.host.request({ projectId: 'p1', path: 'src/a.ts', method, params, server } as never);

            return {
                ...rig,
                server,
                rename: () => ask('textDocument/rename', { position: range.start, newName: 'b' }),
                actions: () => ask('textDocument/codeAction', { range, context: { diagnostics: [] } }),
                resolve: () => ask('codeAction/resolve', { title: 'Fix' }, 'typescript'),
                command: () => rig.host.command('client-1', { projectId: 'p1', path: 'src/a.ts', command: 'fix' })
            };
        }

        it.each(beyond)('is left out whole on every way to a client when it names %s', async (_name, made) => {
            const edit = made();
            const { host, server, events, rename, actions, resolve, command } = await running();

            server.handle('textDocument/rename', () => edit);
            server.handle('textDocument/codeAction', () => [
                { title: 'Bad', kind: 'quickfix', edit, command: { title: 'Bad', command: 'fix' } },
                { title: 'Good', edit: ours() }
            ]);
            server.handle('codeAction/resolve', () => ({ title: 'Fix', edit }));
            server.handle('workspace/executeCommand', async () => await server.request('workspace/applyEdit', { edit }));

            await expect(rename()).rejects.toMatchObject({ code: LANGUAGE_ERROR_CODES.failed });
            await expect(resolve()).rejects.toMatchObject({ code: LANGUAGE_ERROR_CODES.failed });
            expect((await actions()).result).toEqual([
                { title: 'Bad', kind: 'quickfix', disabled: { reason: expect.any(String) } },
                { title: 'Good', edit: ours() }
            ]);
            expect((await command()).result).toMatchObject({ applied: false, failureReason: expect.any(String) });
            expect(events.filter((event) => event.event === 'language.edit')).toEqual([]);
            expect((await host.log('p1', 'typescript')).filter((line) => line.text.startsWith('Left out'))).toHaveLength(4);
        });

        it('goes to the client when every file is of the project, and says it cannot be judged while the environment is gone', async () => {
            const { server, events, host, rename, command, cut } = await running();

            server.handle('textDocument/rename', () => ours());
            server.handle('workspace/executeCommand', async () => await server.request('workspace/applyEdit', { edit: ours() }));

            expect((await rename()).result).toEqual(ours());
            const asked = command();
            await settle();
            const [sent] = events.flatMap((event) => (event.event === 'language.edit' ? [event.payload] : []));
            expect(sent?.edit).toEqual(ours());
            host.answerEdit('client-1', { projectId: 'p1', editId: sent!.editId, applied: true });
            expect((await asked).result).toEqual({ applied: true });

            cut();
            await expect(rename()).rejects.toMatchObject({ code: LANGUAGE_ERROR_CODES.unavailable });
            expect((await command()).result).toEqual({ applied: false, failureReason: 'Box is stopped' });
        });

        it('has a client show the file of the project a link leads to, and none outside it or that is not there', async () => {
            const { server, events, host, fs } = await running();
            let shown = '';
            server.handle('workspace/executeCommand', async () => await server.request('window/showDocument', { uri: at(shown) }));
            const show = async (path: string) => {
                shown = path;

                return (await host.command('client-1', { projectId: 'p1', path: 'src/a.ts', command: 'fix' })).result;
            };

            fs.link(`${INSIDE}/broken.ts`, '/nowhere/b.ts');
            expect(await show('src/a.ts')).toEqual({ success: true });
            expect(await show('broken.ts')).toEqual({ success: false });
            expect(await show('led/b.ts')).toEqual({ success: false });
            // On this machine the same link may lead to another file, so the client opens the end of the one inside.
            fs.link(`${INSIDE}/again.ts`, `${INSIDE}/src/a.ts`);
            expect(await show('again.ts')).toEqual({ success: true });
            expect(events.flatMap((event) => (event.event === 'language.show' ? [event.payload.path] : []))).toEqual(['src/a.ts', 'src/a.ts']);
        });
    });

    it('reads a file of the project for an agent, and none for a project it does not know', async () => {
        const { host } = insideRig();

        expect(await host.readProjectText('p1', join(app, 'src', 'a.ts'))).toBe('let a = 1;\n');
        expect(await host.readProjectText('gone', join(root, 'worktree-build.json'))).toBeNull();
    });
});
