import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileUri } from '@adecore/lsp';
import type { LanguageDiagnosticsEvent, LanguageServerStatus } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { BOOT_SCRIPT } from '../environments/boot.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import type { Placement } from '../environments/placement.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { CustomLanguageServers } from './custom.ts';
import { LanguageHost } from './host.ts';
import { environmentLanguage, FIND_PROGRAMS_SCRIPT } from './inside-exec.ts';
import { fakeSpawner, FULL_CAPABILITIES, ManualClock, settle, type FakeProcess, type FakeSpawner } from './test-fakes.ts';

/* Where the environment shows the folder of the project. */
const INSIDE = '/workspace';
const KEY = projectKey('p1');
const TEXT = 'let a = 1;\n';
const newHome = tempHomes('ruimte-language-linked-');
let root = '';
let app = '';

beforeEach(async () => {
    root = await newHome();
    app = join(root, 'app');
    await mkdir(app);
});

interface LinkedRig {
    host: LanguageHost;
    /* What is inside, by the paths there. */
    fs: FakeProjectFs;
    /* The servers started inside, and those started on this machine. */
    inside: FakeSpawner;
    machine: FakeSpawner;
    clock: ManualClock;
    diagnostics: LanguageDiagnosticsEvent[];
    /* Links the project to an environment, or unlinks it with null, as a person does. */
    link(environment: string | null): Promise<void>;
    /* The environment becomes ready, or stops being so. */
    turn(ready: boolean): Promise<void>;
    /* The status of the one server of these tests. */
    status(): Promise<LanguageServerStatus | undefined>;
    open(client?: string, path?: string): Promise<readonly string[]>;
    /* Settles once that server is ready where the project runs now, or fails once it crashed. */
    ready(): Promise<void>;
}

/* A project whose folder on this machine is linked to an environment, with a server of a person's own both places can run. */
async function linkedRig({
    link = 'ext/box' as string | null,
    ready = true,
    agentWorktree = false,
    untrusted = false,
    readText = async (): Promise<string | null> => null
} = {}): Promise<LinkedRig> {
    // Every program inside starts through the exec prefix, whose first word names it to the fake.
    const inside = fakeSpawner({ box: { ...FULL_CAPABILITIES, textDocumentSync: { openClose: true, change: 2, save: { includeText: true } } } });
    const machine = fakeSpawner();
    const fs = new FakeProjectFs({
        spawn: (argv) => {
            const programs = argv.slice(5);
            const there =
                argv[2] === FIND_PROGRAMS_SCRIPT
                    ? programs.flatMap((program, at) => (['mine', 'zls', 'rust-analyzer'].includes(program) ? [`${at}\n`] : []))
                    : [];

            return { code: 0, stdout: new TextEncoder().encode(there.join('')), stderr: '' };
        }
    }).seed({ [`${INSIDE}/src/a.ts`]: TEXT });
    const paths = new PathMap(KEY, [{ host: app, inside: INSIDE }]);
    const mounted = new MountedFs(fs, { life: 1, paths, title: 'Box' });
    const placement: Placement = {
        container: null,
        environment: 'ext/box',
        title: 'Box',
        tty: ['box', '-it'],
        pipe: ['box', '-i'],
        joinsArguments: false,
        paths,
        path: '/usr/bin',
        clis: new Set(),
        sharesSignIn: true,
        holdRelay: () => () => undefined
    };
    const worktrees = { main: app, paths: agentWorktree ? [app] : [] };
    const clock = new ManualClock();
    const listeners = new Set<(key: PlaceKey) => void>();
    const diagnostics: LanguageDiagnosticsEvent[] = [];
    const heard = new Set<(status: LanguageServerStatus) => void>();
    let linked = link;
    let isReady = ready;
    const moved = async (): Promise<void> => {
        for (const listener of listeners) {
            listener(KEY);
        }
        await settle();
    };
    const custom = new CustomLanguageServers({ path: join(root, 'custom.json'), resolve: (command) => `/bin/${command}` });
    const host = new LanguageHost({
        root,
        folderOf: (projectId) => (projectId === 'p1' ? app : null),
        holders: () => ['client-1', 'client-2'],
        machineHome: { refuse: async () => undefined },
        exists: async () => false,
        readText,
        clock,
        agentWorktrees: async () => worktrees,
        untrusted: (path) => untrusted && path === app,
        spawn: machine.spawn,
        findProgram: () => [],
        custom,
        inside: environmentLanguage({
            changeRefusal: async () => null,
            place: async ({ cwd }) => {
                if (linked === null) {
                    return { kind: 'machine' };
                }

                return isReady ? { kind: 'inside', placement, cwd: cwd.replace(app, INSIDE) } : { kind: 'blocked', reason: 'Box is stopped' };
            },
            processIn: () => ({ pidFile: '/tmp/lsp.pid', signal: () => undefined, stop: async () => 'gone', ended: async () => 'gone' }),
            homeOf: (projectId) => (projectId === 'p1' && linked !== null ? { key: KEY, environment: linked, title: 'Box' } : null),
            fsOf: () => {
                if (linked === null) {
                    return hostFs;
                }
                if (!isReady) {
                    throw new Error('Box is stopped');
                }

                return mounted;
            },
            settled: async () => undefined,
            agentWorktrees: async () => worktrees,
            spawn: inside.spawn,
            onChange: (listener) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            }
        })
    });
    const { id } = await host.customSave({ name: 'Mine', command: 'mine', args: ['--stdio'], languages: ['typescript'], patterns: [] });
    for (const client of ['client-1', 'client-2']) {
        host.subscribe(client, (event) => {
            if (client === 'client-1' && event.event === 'language.diagnostics') {
                diagnostics.push(event.payload);
            }
            if (client === 'client-1' && event.event === 'language.status') {
                for (const listener of heard) {
                    listener(event.payload.status);
                }
            }
        });
    }

    const status = async (): Promise<LanguageServerStatus | undefined> => (await host.status('p1')).find(({ server }) => server === id);

    return {
        host,
        fs,
        inside,
        machine,
        clock,
        diagnostics,
        link: async (environment) => {
            linked = environment;
            await moved();
        },
        turn: async (next) => {
            isReady = next;
            await moved();
        },
        status,
        // On what the server itself says, since a start reads the disk, which no count of turns waits out.
        ready: async () => {
            const { promise, resolve, reject } = Promise.withResolvers<void>();
            const judge = (now: LanguageServerStatus | undefined): void => {
                if (now?.server === id && now.state === 'ready') {
                    resolve();
                } else if (now?.server === id && now.state === 'crashed') {
                    reject(new Error(now.message));
                }
            };
            heard.add(judge);
            judge(await status());
            await promise;
            heard.delete(judge);
            // The documents it opens follow on promises of the fakes alone.
            await settle();
        },
        open: async (client = 'client-1', path = 'src/a.ts') => {
            const { servers } = await host.open(client, { projectId: 'p1', path, languageId: 'typescript', text: TEXT });
            await settle();

            return servers;
        }
    };
}

/* What a server was asked to open, by the URI it was given. */
function opened({ server }: FakeProcess): string[] {
    return [...server.documents.keys()];
}

describe('the language servers of a project linked to an environment', () => {
    it('run inside with the paths there, and answer with the paths here', async () => {
        const { host, inside, machine, open, status, diagnostics, ready } = await linkedRig();

        await open();
        await ready();
        const [server] = inside.processes;
        const initialize = server!.server.paramsOf('initialize')[0] as { rootUri: string; workspaceFolders: unknown };
        server!.server.notify('textDocument/publishDiagnostics', { uri: `file://${INSIDE}/src/a.ts`, diagnostics: [] });
        await settle();

        expect(server!.spec.args.slice(0, 4)).toEqual(['-i', 'sh', '-c', BOOT_SCRIPT]);
        expect(server!.spec.args.slice(-3)).toEqual([INSIDE, 'mine', '--stdio']);
        expect(initialize.rootUri).toBe(`file://${INSIDE}`);
        expect(opened(server!)).toEqual([`file://${INSIDE}/src/a.ts`]);
        expect(diagnostics.at(-1)).toMatchObject({ projectId: 'p1', path: 'src/a.ts' });
        expect(await status()).toMatchObject({ state: 'ready' });
        expect(machine.processes).toEqual([]);
        await host.close();
    });

    it('hear a save of the file here, which names no project', async () => {
        const { host, inside, open, ready } = await linkedRig();
        await open();
        await ready();

        await host.saved(join(app, 'src', 'a.ts'), TEXT);
        await settle();

        expect(inside.processes[0]!.server.paramsOf('textDocument/didSave')).toEqual([{ textDocument: { uri: `file://${INSIDE}/src/a.ts` }, text: TEXT }]);
        await host.close();
    });

    it('start nowhere while the environment is not ready, with the reason, and inside once it is', async () => {
        const { host, inside, machine, open, status, turn, ready } = await linkedRig({ ready: false });

        await open();
        expect(await status()).toMatchObject({ state: 'not-installed', unavailable: true, message: 'Box is not ready: Box is stopped' });
        expect([...inside.processes, ...machine.processes]).toEqual([]);

        await turn(true);
        await ready();
        expect(await status()).toMatchObject({ state: 'ready', documents: 1 });
        expect(inside.processes.map(opened)).toEqual([[`file://${INSIDE}/src/a.ts`]]);
        expect(machine.processes).toEqual([]);
        await host.close();
    });

    it('end inside when the project is unlinked, and only then start on this machine for the files that are open', async () => {
        const { host, inside, machine, open, link, diagnostics, status, ready } = await linkedRig();
        await open();
        await ready();
        const before = diagnostics.length;

        await link(null);
        await ready();

        expect(inside.processes.map(({ kills }) => kills)).toEqual([['SIGTERM']]);
        expect(machine.processes.map(({ spec }) => [spec.command, spec.cwd])).toEqual([['mine', app]]);
        expect(machine.processes.map(opened)).toEqual([[pathToFileUri(join(app, 'src', 'a.ts'))]]);
        expect(diagnostics.slice(before)).toContainEqual(expect.objectContaining({ path: 'src/a.ts', diagnostics: [] }));
        expect(await status()).toMatchObject({ state: 'ready', documents: 1 });
        await host.close();
    });

    it('end on this machine when the project is linked, and start inside, or nowhere while that is not ready', async () => {
        const { host, inside, machine, open, link, turn, status, ready } = await linkedRig({ link: null, ready: false });
        await open();
        await ready();
        expect(machine.processes).toHaveLength(1);

        await link('ext/box');
        expect(machine.processes.map(({ kills }) => kills)).toEqual([['SIGTERM']]);
        expect(inside.processes).toEqual([]);
        expect((await status())?.message).toBe('Box is not ready: Box is stopped');

        await turn(true);
        await ready();
        expect(inside.processes.map(opened)).toEqual([[`file://${INSIDE}/src/a.ts`]]);
        expect(machine.processes).toHaveLength(1);
        await host.close();
    });

    it('end when the project is linked to another environment, and start in that one', async () => {
        const { host, inside, machine, open, link, ready } = await linkedRig();
        await open();
        await ready();

        await link('ext/other');
        await ready();

        expect(inside.processes.map(({ kills }) => kills)).toEqual([['SIGTERM'], []]);
        expect(machine.processes).toEqual([]);
        await host.close();
    });

    it('go on when their environment only says again that it is ready', async () => {
        const { host, inside, open, turn, ready } = await linkedRig();
        await open();
        await ready();

        await turn(true);
        await ready();

        expect(inside.processes.map(({ kills }) => kills)).toEqual([[]]);
        await host.close();
    });

    it('are one per project, whichever canvas a file is opened from', async () => {
        const { host, inside, open, ready } = await linkedRig();

        await open('client-1');
        await open('client-2');
        await open('client-2', 'src/b.ts');
        await ready();

        expect(inside.processes.map(opened)).toEqual([[`file://${INSIDE}/src/a.ts`, `file://${INSIDE}/src/b.ts`]]);
        await host.close();
    });

    it('serve no file the environment does not show, also one opened before it was ready', async () => {
        const { host, inside, open, turn } = await linkedRig({ ready: false });
        const beside = join(root, 'beside.ts');
        await open('client-1', beside);

        await turn(true);

        expect(inside.processes).toEqual([]);
        expect(await open('client-2', beside)).toEqual([]);
        await host.close();
    });

    it('get what a file needs where the project runs now, when it was linked while the file opened', async () => {
        const gate = Promise.withResolvers<string | null>();
        const { host, machine, open, link } = await linkedRig({ link: null, readText: () => gate.promise });
        const opening = open('client-1', join(root, 'beside.ts'));
        await settle();

        await link('ext/box');
        gate.resolve(null);

        expect(await opening).toEqual([]);
        expect(machine.processes).toEqual([]);
        await host.close();
    });

    it('are asked about where the project runs now, also while the servers still move', async () => {
        const { host, fs, open, ready, turn, link } = await linkedRig();
        await open();
        await ready();
        const { promise, resolve } = Promise.withResolvers<void>();
        const read = fs.read.bind(fs);
        fs.read = async (path) => {
            await promise;

            return await read(path);
        };
        await turn(true);

        await link(null);
        const asked = host.status('p1');
        await settle();
        resolve();

        expect((await asked).find(({ server }) => server === 'markdown')?.message).toBeUndefined();
        await host.close();
    });

    it('leave an agent nothing of what the servers of the place it left had found', async () => {
        const { host, inside, open, link, ready, clock } = await linkedRig();
        await open();
        await ready();
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
        inside.processes[0]!.server.notify('textDocument/publishDiagnostics', {
            uri: `file://${INSIDE}/src/a.ts`,
            diagnostics: [{ range, message: 'Only inside' }]
        });
        await settle();
        await link(null);
        await ready();

        const request = { path: 'src/a.ts', languageId: 'typescript', disk: TEXT, owner: 'agent:1' };
        const found = host.forAgent('p1', request, (document) => document.diagnostics());
        await settle();
        clock.fire();
        await settle();
        clock.fire();

        expect(await found).toEqual([]);
        await host.close();
    });

    it('hear of the crates of the project by their paths inside', async () => {
        await writeFile(join(app, 'Cargo.toml'), '');
        const { host, inside } = await linkedRig();
        const started = Promise.withResolvers<void>();
        host.subscribe('client-2', (event) => {
            if (event.event === 'language.status' && event.payload.status.server === 'rust' && event.payload.status.state === 'ready') {
                started.resolve();
            }
        });

        await host.open('client-2', { projectId: 'p1', path: 'src/main.rs', languageId: 'rust', text: '' });
        await started.promise;

        expect(inside.processes[0]!.server.paramsOf('initialize')[0]).toMatchObject({
            initializationOptions: { linkedProjects: [`${INSIDE}/Cargo.toml`] }
        });
        await host.close();
    });

    it('run no server of a person in a folder another machine sent, as on this machine', async () => {
        const { host, open } = await linkedRig({ untrusted: true });

        expect(await open()).toEqual(['typescript']);
        await host.close();
    });

    it('build no code of an agent inside until that is allowed, which holds only where it was said', async () => {
        const { host, link } = await linkedRig({ link: null, agentWorktree: true });
        const zig = async () => (await host.status('p1')).find(({ server }) => server === 'zig');
        await host.setWorktreeBuild('p1', true);

        await link('ext/box');
        expect(await zig()).toMatchObject({ buildHeld: true });

        await host.setWorktreeBuild('p1', true);
        expect(await zig()).toMatchObject({ buildAllowed: true });
        await host.close();
    });
});
