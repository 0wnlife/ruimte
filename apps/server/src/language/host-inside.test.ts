import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { pathToFileUri } from '@adecore/lsp';
import type { LanguageServerStatus } from '@ruimte/contracts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { CustomLanguageServers } from './custom.ts';
import { LanguageHost } from './host.ts';
import type { InsideExec, LanguageInside } from './inside.ts';
import { nativeProgramFile, nativeStubsOf } from './native.ts';
import type { LanguageProcessSpec } from './runtime.ts';
import { fakeStubScripts, FULL_CAPABILITIES, fakeSpawner, settle, type FakeSpawner } from './test-fakes.ts';
import { WorktreeBuildChoices } from './worktree-build.ts';

const FOLDER = '/workspaces/app';
const newHome = tempHomes('ruimte-language-inside-');
let root = '';

beforeEach(async () => {
    root = await newHome();
});

interface InsideRig {
    host: LanguageHost;
    spawner: FakeSpawner;
    fs: FakeProjectFs;
    watch: FakeWatch;
    execs: number;
    /* The specs the exec was asked to start, as the server built them. */
    specs: LanguageProcessSpec[];
    machineRefused: string[];
    /* Settles once the project's server of a kind says it is ready, or fails once it says it crashed. */
    ready: (server?: string) => Promise<void>;
}

function insideRig(
    options: {
        programs?: string[];
        ready?: boolean;
        agentWorktrees?: { main: string; paths: string[] };
        capabilities?: Parameters<typeof fakeSpawner>[0];
        machinePath?: typeof win32;
        /* The home inside, for the short programs that copy PHP's stubs there. */
        home?: string;
        untrusted?: (path: string, place?: string) => boolean;
    } = {}
): InsideRig {
    const spawner = fakeSpawner(options.capabilities);
    const fs: FakeProjectFs = new FakeProjectFs({
        key: 'ext/box/c1',
        ...(options.home === undefined ? {} : { spawn: fakeStubScripts(() => fs, options.home) })
    }).seed({ [`${FOLDER}/package.json`]: '{}', [`${FOLDER}/src/a.ts`]: 'let a = 1;\n' });
    const watch = new FakeWatch();
    const specs: LanguageProcessSpec[] = [];
    const machineRefused: string[] = [];
    const programs = new Set(options.programs ?? ['tsgo']);
    const heard = new Set<(status: LanguageServerStatus) => void>();
    const rig: InsideRig = {
        host: undefined as unknown as LanguageHost,
        spawner,
        fs,
        watch,
        execs: 0,
        specs,
        machineRefused,
        ready: (server = 'typescript') => waitReady(rig.host, heard, server)
    };
    const exec: InsideExec = {
        title: 'Box',
        find: async (wanted) => new Set(wanted.filter((program) => programs.has(program))),
        spawn: (spec) => {
            specs.push(spec);
            return spawner.spawn(spec);
        }
    };
    const inside: LanguageInside = {
        locationOf: (projectId) => (projectId === 'p1' ? { key: 'ext/box/c1', title: 'Box' } : null),
        fsOf: () => {
            if (options.ready === false) {
                throw new Error('Box is stopped');
            }
            return fs;
        },
        agentWorktrees: async () => options.agentWorktrees ?? null,
        exec: async () => {
            if (options.ready === false) {
                throw new Error('Box is stopped');
            }
            rig.execs++;
            return exec;
        }
    };
    rig.host = new LanguageHost({
        root,
        folderOf: (projectId) => (projectId === 'p1' ? FOLDER : null),
        holders: () => ['client-1'],
        machineHome: {
            refuse: async (path) => {
                machineRefused.push(path);
            }
        },
        // A server of the machine would start here; none may for a project inside.
        spawn: () => {
            throw new Error('started on the machine');
        },
        exists: async () => {
            throw new Error('read the machine');
        },
        readText: async () => {
            throw new Error('read the machine');
        },
        watch: { seams: watch, platform: 'linux' },
        worktreeBuild: new WorktreeBuildChoices({ path: join(root, 'worktree-build.json') }),
        custom: new CustomLanguageServers({ path: join(root, 'custom.json'), resolve: (command) => `/bin/${command}` }),
        inside,
        // `load` looks for the machine's toolchains; a runner that has one on its PATH would start its `--version` here.
        findProgram: () => [],
        run: async (spec) => {
            throw new Error(`ran ${spec.command} on the machine`);
        },
        ...(options.untrusted === undefined ? {} : { untrusted: options.untrusted }),
        ...(options.machinePath === undefined ? {} : { machinePath: options.machinePath })
    });
    rig.host.subscribe('client-1', (event) => {
        if (event.event !== 'language.status' || event.payload.projectId !== 'p1') {
            return;
        }
        for (const listener of heard) {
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
async function waitReady(host: LanguageHost, heard: Set<(status: LanguageServerStatus) => void>, server: string): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const judge = (status: LanguageServerStatus | undefined): void => {
        if (status?.server !== server) {
            return;
        }
        if (status.state === 'ready') {
            resolve();
        } else if (status.state === 'crashed') {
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

describe('a project that lives inside an environment', () => {
    it("gives the PHP server inside the machine's stubs, copied there, and its storage there, so it fetches nothing", async () => {
        await phpOnTheMachine();
        const { host, spawner, fs, specs, ready } = insideRig({ programs: ['php-language-server'], home: '/home/dev' });
        await host.load();

        await host.open('client-1', { projectId: 'p1', path: 'index.php', languageId: 'php', text: '<?php\n' });
        // The stubs are read from the disk of the machine first.
        await ready('php-native');

        expect(specs[0]).toMatchObject({ command: 'php-language-server', args: ['--stdio'], cwd: FOLDER });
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

    it('runs its server inside by its name, with paths inside and no PATH of the machine', async () => {
        const { host, spawner, specs, machineRefused, ready } = insideRig();

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();

        expect(opened.servers).toEqual(['typescript']);
        expect(specs).toHaveLength(1);
        expect(specs[0]).toMatchObject({ command: 'tsgo', args: ['--lsp', '--stdio'], cwd: FOLDER });
        expect(specs[0]!.env.PATH).toBeUndefined();
        const [process] = spawner.processes;
        expect(process!.server.documents.has(pathToFileUri(`${FOLDER}/src/a.ts`))).toBe(true);
        expect((process!.server.paramsOf('initialize')[0] as { rootUri: string }).rootUri).toBe(pathToFileUri(FOLDER));
        // The machine's own line is for paths on the machine.
        expect(machineRefused).toEqual([]);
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
        expect(spec).toMatchObject({ args: ['--stdio'], cwd: FOLDER });
        expect(spec?.env.MINE_LOG).toBe('off');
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
        expect(own?.message).toBe('mine is not on the PATH of a login shell in Box. Install it there, then restart it here');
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

    it("gives work another machine sent inside no server of a person's own, judged under the instance's key", async () => {
        const asked: Array<[string, string | undefined]> = [];
        const { host } = insideRig({
            programs: ['tsgo', 'mine'],
            untrusted: (path, place) => {
                asked.push([path, place]);
                return place === 'ext/box/c1';
            }
        });
        await host.customSave({ name: 'Mine', command: 'mine', args: [], languages: ['typescript'], patterns: [] });

        const opened = await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });

        expect(opened.servers).toEqual(['typescript']);
        expect(asked[0]).toEqual([FOLDER, 'ext/box/c1']);
    });

    it('watches the files inside through the project file system for a server that asked', async () => {
        const { host, spawner, fs, watch, ready } = insideRig({ programs: ['pyright-langserver'] });
        await host.open('client-1', { projectId: 'p1', path: 'main.py', languageId: 'python', text: 'import x\n' });
        await ready('python');
        const [python] = spawner.processes;

        await python!.server.request('client/registerCapability', {
            registrations: [{ id: 'py', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*.py' }] } }]
        });
        await settle();
        await fs.write(`${FOLDER}/gen.py`, new TextEncoder().encode('x = 1\n'), { atomic: false });
        await watch.settle();
        await settle();

        expect(python!.server.paramsOf('workspace/didChangeWatchedFiles')).toEqual([{ changes: [{ uri: pathToFileUri(`${FOLDER}/gen.py`), type: 2 }] }]);
    });

    it('holds back a kind that builds code in a worktree of an agent inside', async () => {
        const worktree = '/workspaces/worktree/app/agent';
        const { host, fs } = insideRig({ programs: ['zls'], agentWorktrees: { main: '/workspaces/app', paths: [worktree] } });
        fs.seed({ [`${worktree}/main.zig`]: 'const a = 1;\n' });

        const opened = await host.open('client-1', { projectId: 'p1', path: '../worktree/app/agent/main.zig', languageId: 'zig', text: 'const a = 1;\n' });

        expect(opened.servers).toEqual([]);
        expect(statusOf(await host.status('p1'), 'zig')?.buildHeld).toBe(true);
    });

    it('reads a file for an agent through the project file system', async () => {
        const { host } = insideRig();

        expect(await host.readProjectText('p1', `${FOLDER}/src/a.ts`)).toBe('let a = 1;\n');
    });

    // A Windows machine reads `/workspaces/app` as a folder on its current drive; inside, every path stays POSIX.
    const filters = [{ pattern: { glob: '**/*' } }];
    const moving = {
        ...FULL_CAPABILITIES,
        textDocumentSync: { change: 2, save: { includeText: true } },
        workspace: { fileOperations: { didRename: { filters }, didCreate: { filters }, didDelete: { filters } } }
    } as const;

    it('hears a save and a move by the project, with paths and URIs inside, on a Windows machine too', async () => {
        const { host, spawner, fs, ready } = insideRig({ capabilities: { tsgo: moving }, machinePath: win32 });
        await host.open('client-1', { projectId: 'p1', path: 'src/a.ts', languageId: 'typescript', text: 'let a = 1;\n' });
        await ready();
        const [server] = spawner.processes;
        fs.seed({ [`${FOLDER}/src/old/b.ts`]: '' });

        // A save here is never the same path inside.
        await host.saved(`${FOLDER}/src/a.ts`, 'let a = 1;\n');
        await host.saved(`${FOLDER}/src/a.ts`, 'let a = 1;\n', 'p1');
        const file = {
            move: async () => undefined,
            write: async () => undefined,
            create: async () => undefined,
            rename: async () => undefined,
            delete: async () => undefined
        };
        await host.renameFiles('client-1', 'p1', `${FOLDER}/src/old`, `${FOLDER}/src/new`, true, file);
        await host.createFiles('client-1', 'p1', `${FOLDER}/src/c.ts`, false, true, file);
        await host.deleteFiles('client-1', 'p1', `${FOLDER}/src/c.ts`, true, file);
        await settle();

        expect(server!.server.paramsOf('textDocument/didSave')).toEqual([{ textDocument: { uri: 'file:///workspaces/app/src/a.ts' }, text: 'let a = 1;\n' }]);
        expect(server!.server.paramsOf('workspace/didRenameFiles')).toEqual([
            { files: [{ oldUri: 'file:///workspaces/app/src/old', newUri: 'file:///workspaces/app/src/new' }] }
        ]);
        expect(server!.server.paramsOf('workspace/didCreateFiles')).toEqual([{ files: [{ uri: 'file:///workspaces/app/src/c.ts' }] }]);
        expect(server!.server.paramsOf('workspace/didDeleteFiles')).toEqual([{ files: [{ uri: 'file:///workspaces/app/src/c.ts' }] }]);
    });
});
