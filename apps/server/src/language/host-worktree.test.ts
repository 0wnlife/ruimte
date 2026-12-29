import { beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { FakeWatch } from '@adecore/agents/testing';
import type { RequestHandler } from '@adecore/lsp';
import type { LanguageDiagnosticsEvent, LanguageServerStatus } from '@ruimte/contracts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { MAX_WATCH_PATHS, READ_CHUNK, type ProjectFs } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import { Worktrees } from '../git/worktrees.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import { CustomLanguageServers } from './custom.ts';
import { LanguageHost } from './host.ts';
import { mappedTransport } from './inside-paths.ts';
import type { LanguageInside } from './inside.ts';
import { fakeSpawner, FULL_CAPABILITIES, settle, type FakeProcess } from './test-fakes.ts';

/* A worktree on the disk of the container alone, beside where it shows the project's folder. Both projects here have one at this path. */
const WORKTREE = '/workspaces/app.worktrees/fix';
const TEXT = 'let a = 1;\n';
const newHome = tempHomes('ruimte-language-worktree-');
let root = '';

beforeEach(async () => {
    root = await newHome();
    await mkdir(join(root, 'p1'));
    await mkdir(join(root, 'p2'));
});

/* A file of the worktree of a project, as this machine writes its path. */
function inWorktree(projectId: string, ...names: string[]): string {
    return insideOnlyFrom(projectKey(projectId), [...WORKTREE.split('/').filter(Boolean), ...names]);
}

function worktreeRig(
    options: {
        linked?: boolean;
        handlers?: Record<string, RequestHandler>;
        agentWorktrees?: LanguageInside['agentWorktrees'];
        untrusted?: (path: string) => boolean;
        refuse?: (path: string) => Promise<void>;
    } = {}
) {
    const filters = [{ pattern: { glob: '**/*' } }];
    const spawner = fakeSpawner(
        {
            tsgo: {
                ...FULL_CAPABILITIES,
                textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
                workspace: { fileOperations: { willRename: { filters }, didRename: { filters } } }
            }
        },
        [],
        options.handlers === undefined ? {} : { tsgo: options.handlers }
    );
    const watch = new FakeWatch();
    const readHere: string[] = [];
    const diagnostics: LanguageDiagnosticsEvent[] = [];
    const listeners = new Set<(key: PlaceKey) => void>();
    const started = new Map<string, FakeProcess>();
    const files = new Map<string, FakeProjectFs>();
    const mounted = new Map<string, ProjectFs>();
    let isReady = true;

    for (const projectId of ['p1', 'p2']) {
        const fs = new FakeProjectFs({ roots: ['/workspaces'] }).seed({ [`${WORKTREE}/a.ts`]: TEXT, [`${WORKTREE}/old/b.ts`]: `// ${projectId}\n` });

        files.set(projectId, fs);
        mounted.set(
            projectId,
            new MountedFs(fs, {
                life: 1,
                paths: new PathMap(projectKey(projectId), [{ host: join(root, projectId), inside: '/workspaces/app' }]),
                title: 'Box'
            })
        );
    }

    const fsOf = (projectId: string): ProjectFs => {
        if (!isReady) {
            throw new Error('Box is stopped');
        }

        return mounted.get(projectId)!;
    };
    const host = new LanguageHost({
        root: join(root, 'servers'),
        folderOf: (projectId) => join(root, projectId),
        holders: () => ['client-1'],
        machineHome: { refuse: options.refuse ?? (async () => undefined) },
        readText: async (path) => {
            readHere.push(path);

            return existsSync(path) ? readFileSync(path, 'utf8') : null;
        },
        exists: async (path) => {
            readHere.push(path);

            return false;
        },
        // A Mac watches a tree in one call, which no folder in a container is part of.
        watch: { seams: watch, platform: 'darwin' },
        untrusted: options.untrusted,
        custom: new CustomLanguageServers({ path: join(root, 'custom.json'), resolve: (command) => `/bin/${command}` }),
        findProgram: () => [],
        spawn: () => {
            throw new Error('started on this machine');
        },
        inside: {
            homeOf: (projectId) => (options.linked === false ? null : { key: projectKey(projectId), environment: 'ext/box', title: 'Box' }),
            fsOf,
            changeRefusal: async () => null,
            agentWorktrees: async (projectId, folder) => {
                fsOf(projectId);

                return (await options.agentWorktrees?.(projectId, folder)) ?? { main: folder, paths: [] };
            },
            exec: async (projectId) => {
                const fs = fsOf(projectId);

                return {
                    title: 'Box',
                    find: async (wanted) => new Set(wanted.filter(({ program }) => ['tsgo', 'zls', 'mine'].includes(program)).map(({ server }) => server)),
                    spawn: (spec) => {
                        const child = spawner.spawn(spec);

                        started.set(`${projectId} ${spec.command}`, spawner.processes.at(-1)!);

                        return { ...child, transport: mappedTransport(child.transport, fs, () => undefined) };
                    }
                };
            },
            onChange: (listener) => {
                listeners.add(listener);

                return () => listeners.delete(listener);
            }
        }
    });
    host.subscribe('client-1', (event) => {
        if (event.event === 'language.diagnostics') {
            diagnostics.push(event.payload);
        }
    });

    return {
        host,
        watch,
        readHere,
        diagnostics,
        files: (projectId: string) => files.get(projectId)!,
        server: (projectId: string) => started.get(`${projectId} tsgo`)!.server,
        servers: () => spawner.processes.length,
        /* The file guest is gone and with it every watch, or a new one is there with these files. */
        lose: async () => {
            files.get('p1')!.endWatches();
            isReady = false;
            for (const listener of listeners) {
                listener(projectKey('p1'));
            }
            await settle();
        },
        turn: async (ready: boolean) => {
            isReady = ready;
            for (const listener of listeners) {
                listener(projectKey('p1'));
            }
            await settle();
        },
        open: async (projectId: string, path = inWorktree(projectId, 'a.ts'), languageId = 'typescript') => {
            const { servers } = await host.open('client-1', { projectId, path, languageId, text: TEXT });
            await settle();

            return servers;
        },
        status: async (server: string): Promise<LanguageServerStatus | undefined> => (await host.status('p1')).find((status) => status.server === server)
    };
}

describe('the language servers of a worktree that exists only inside an environment', () => {
    it('hear of a file by its path there, and of nothing at the same path in another container', async () => {
        const { host, open, server, diagnostics } = worktreeRig();
        await open('p1');
        await open('p2');

        await host.saved(inWorktree('p1', 'a.ts'), TEXT);
        server('p1').notify('textDocument/publishDiagnostics', { uri: `file://${WORKTREE}/a.ts`, diagnostics: [] });
        await settle();

        expect([...server('p1').documents.keys()]).toEqual([`file://${WORKTREE}/a.ts`]);
        expect(server('p1').paramsOf('textDocument/didSave')).toEqual([{ textDocument: { uri: `file://${WORKTREE}/a.ts` }, text: TEXT }]);
        expect(server('p2').paramsOf('textDocument/didSave')).toEqual([]);
        expect(diagnostics.map(({ projectId, path }) => [projectId, path])).toEqual([['p1', inWorktree('p1', 'a.ts')]]);
        await host.close();
    });

    it('read its files there, never at that path on this machine and never those of another project', async () => {
        const { host, open, readHere } = worktreeRig();

        expect(await host.readProjectText('p1', inWorktree('p1', 'old', 'b.ts'))).toBe('// p1\n');
        expect(await host.readProjectText('p2', inWorktree('p2', 'old', 'b.ts'))).toBe('// p2\n');
        expect(await host.readProjectText('p1', inWorktree('p2', 'old', 'b.ts'))).toBeNull();
        expect(await open('p1', inWorktree('p2', 'a.ts'))).toEqual([]);
        expect(readHere.filter((path) => path.includes('worktrees'))).toEqual([]);
        await host.close();
    });

    it('get no server for a project that runs on this machine', async () => {
        const { host, open, servers } = worktreeRig({ linked: false });

        expect(await open('p1')).toEqual([]);
        expect(servers()).toBe(0);
        await host.close();
    });

    it('hear what changes in the folder of an open file, watched there', async () => {
        const { host, open, server, files, watch } = worktreeRig();
        await open('p1');
        // As TypeScript asks for it: a plain absolute path with a wildcard.
        await server('p1').request('client/registerCapability', {
            registrations: [{ id: 'ts', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: `${WORKTREE}/**/*` }] } }]
        });
        await settle();
        const told = async (): Promise<unknown> => {
            await watch.settle();
            await settle();

            return server('p1').paramsOf('workspace/didChangeWatchedFiles').at(-1);
        };
        const changes = (type: 1 | 2 | 3, ...names: string[]) => ({ changes: names.map((name) => ({ uri: `file://${WORKTREE}/${name}`, type })) });
        const fs = files('p1');

        await fs.write(`${WORKTREE}/c.ts`, new TextEncoder().encode(TEXT), { atomic: false });
        expect(await told()).toEqual(changes(1, 'c.ts'));
        await fs.delete(`${WORKTREE}/c.ts`);
        expect(await told()).toEqual(changes(3, 'c.ts'));

        // A burst too large to name its files, as a checkout there makes.
        fs.touch(...Array.from({ length: MAX_WATCH_PATHS + 1 }, (_, index) => `${WORKTREE}/${index}.txt`));
        await settle();
        expect(await told()).toEqual(changes(2, 'a.ts'));

        // One that cannot be asked about now is not gone.
        fs.refuse(`${WORKTREE}/a.ts`, 'timeout');
        fs.touch(`${WORKTREE}/a.ts`);
        await watch.settle();
        await settle();
        expect(server('p1').paramsOf('workspace/didChangeWatchedFiles')).toHaveLength(3);
        expect(watch.watchers.map(({ path }) => path)).toEqual([join(root, 'p1')]);
        await host.close();
    });

    it('hear what came, changed and went while nobody could see it', async () => {
        const { host, open, server, files, watch, lose, turn } = worktreeRig();
        const fs = files('p1').seed({ [`${WORKTREE}/gone.ts`]: TEXT, [`${WORKTREE}/later.ts`]: TEXT });
        await open('p1');
        const running = server('p1');
        await running.request('client/registerCapability', {
            registrations: [{ id: 'ts', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: `${WORKTREE}/**/*` }] } }]
        });
        await settle();
        const told = async (): Promise<unknown> => {
            await watch.settle();
            await settle();

            return running.paramsOf('workspace/didChangeWatchedFiles').at(-1);
        };
        const change = (name: string, type: 1 | 2 | 3) => ({ uri: `file://${WORKTREE}/${name}`, type });

        await lose();
        await fs.delete(`${WORKTREE}/gone.ts`);
        fs.seed({ [`${WORKTREE}/new.ts`]: TEXT });
        await turn(true);
        expect(await told()).toEqual({ changes: [change('a.ts', 2), change('gone.ts', 3), change('later.ts', 2), change('new.ts', 1)] });

        // Gone in a burst that names no file, whose listing fails once.
        await lose();
        fs.refuse(WORKTREE, 'timeout');
        await turn(true);
        fs.refuse(WORKTREE, null);
        await fs.delete(`${WORKTREE}/later.ts`);
        fs.touch(...Array.from({ length: MAX_WATCH_PATHS + 1 }, (_, index) => `${WORKTREE}/${index}.txt`));
        await settle();
        expect(await told()).toEqual({ changes: [change('a.ts', 2), change('later.ts', 3), change('new.ts', 2)] });
        await host.close();
    });

    it('tell an agent the text of no file a link leads out to, nor of a state of this machine', async () => {
        const { host, files, turn, readHere } = worktreeRig({
            refuse: async (path) => {
                if (path.includes('own-state')) {
                    throw new CodedError('machine-state', 'not handed out');
                }
            }
        });
        await writeFile(join(root, 'p1', 'out.ts'), 'what this machine has under that name');
        files('p1')
            .seed({ '/workspaces/app/in.ts': TEXT, '/workspaces/app/own-state': 'key', [`${WORKTREE}/own-state`]: 'key', '/etc/secret': 'key' })
            .link('/workspaces/app/out.ts', '/etc/secret')
            .link('/workspaces/app/again.ts', '/workspaces/app/in.ts')
            .link(`${WORKTREE}/state.ts`, '/workspaces/app/own-state');

        expect(await host.readProjectText('p1', join(root, 'p1', 'in.ts'))).toBe(TEXT);
        expect(await host.readProjectText('p1', join(root, 'p1', 'again.ts'))).toBe(TEXT);
        expect(await host.readProjectText('p1', join(root, 'p1', 'out.ts'))).toBeNull();
        expect(await host.readProjectText('p1', inWorktree('p1', 'state.ts'))).toBeNull();
        expect(await host.readProjectText('p1', join(root, 'p1', 'own-state'))).toBeNull();
        expect(await host.readProjectText('p1', inWorktree('p1', 'own-state'))).toBeNull();
        await turn(false);
        await expect(host.readProjectText('p1', join(root, 'p1', 'in.ts'))).rejects.toThrow('Box is stopped');
        expect(readHere.filter((path) => path.endsWith('.ts'))).toEqual([]);
        await host.close();
    });

    it('tell an agent nothing through a link that is swapped in once its place was judged, and why when the environment ends there', async () => {
        const { host, files } = worktreeRig();
        const fs = files('p1').seed({ '/workspaces/app/in.ts': TEXT, '/etc/secret': 'key' });
        const realpath = fs.realpath.bind(fs);
        let then = async (): Promise<void> => undefined;
        fs.realpath = async (path) => {
            const real = await realpath(path);
            await then();

            return real;
        };
        const read = (): Promise<string | null> => host.readProjectText('p1', join(root, 'p1', 'in.ts'));

        expect(await read()).toBe(TEXT);
        then = async () => fs.refuse('/workspaces/app/in.ts', 'ended');
        await expect(read()).rejects.toMatchObject({ code: 'language-unavailable' });
        fs.refuse('/workspaces/app/in.ts', null);
        then = async () => {
            await fs.delete('/workspaces/app/in.ts');
            fs.link('/workspaces/app/in.ts', '/etc/secret');
        };
        expect(await read()).toBeNull();
        await host.close();
    });

    it('read no more of a file than a text can be, and nothing of what is no file', async () => {
        const { host, files } = worktreeRig();
        const fs = files('p1').seed({ '/workspaces/app/src/a.ts': TEXT, '/workspaces/app/endless.ts': '' });
        const read = fs.read.bind(fs);
        let asked = 0;
        const chunk = new Uint8Array(READ_CHUNK);
        fs.read = async (path, options) => {
            if (!path.endsWith('endless.ts')) {
                return await read(path, options);
            }
            if (++asked > 100) {
                throw new Error('read on');
            }

            return chunk;
        };

        expect(await host.readProjectText('p1', join(root, 'p1', 'endless.ts'))).toBeNull();
        expect(asked).toBeLessThan(100);
        expect(await host.readProjectText('p1', join(root, 'p1', 'src'))).toBeNull();
        await host.close();
    });

    it('keep one document for a file of this machine, however its path inside is spelled', async () => {
        const { host, open } = worktreeRig();
        const path = insideOnlyFrom(projectKey('p1'), ['workspaces', 'app', 'a.ts']);
        await open('p1', path);

        expect(await host.change({ projectId: 'p1', path: 'a.ts', baseVersion: 1, changes: [{ text: '' }] })).toEqual({ version: 2 });
        expect(await host.change({ projectId: 'p1', path, baseVersion: 2, changes: [{ text: TEXT }] })).toEqual({ version: 3 });
        await host.close();
    });

    it('have an edit that comes with a move worked out on the files there', async () => {
        const range = { start: { line: 0, character: 3 }, end: { line: 0, character: 5 } };
        const { host, open, server } = worktreeRig({
            handlers: { 'workspace/willRenameFiles': () => ({ changes: { [`file://${WORKTREE}/old/b.ts`]: [{ range, newText: 'moved' }] } }) }
        });
        await open('p1');
        const written: string[][] = [];
        const refuse = async (): Promise<void> => {
            throw new Error('not asked for');
        };

        const edited = await host.renameFiles('client-1', 'p1', inWorktree('p1', 'a.ts'), inWorktree('p1', 'c.ts'), true, {
            move: async () => undefined,
            refusal: async () => null,
            write: async (path, text) => {
                written.push([path, text]);
            },
            create: refuse,
            rename: refuse,
            delete: refuse
        });

        expect(edited).toEqual([inWorktree('p1', 'old', 'b.ts')]);
        expect(written).toEqual([[inWorktree('p1', 'old', 'b.ts'), '// moved\n']]);
        expect(server('p1').paramsOf('workspace/didRenameFiles')).toEqual([
            { files: [{ oldUri: `file://${WORKTREE}/a.ts`, newUri: `file://${WORKTREE}/c.ts` }] }
        ]);
        await host.close();
    });

    it('start nowhere while the environment is not ready, with the reason, and there once it is', async () => {
        const { host, open, turn, status, servers, server, readHere } = worktreeRig();
        await turn(false);

        await open('p1');
        expect(await status('typescript')).toMatchObject({ state: 'not-installed', message: 'Box is not ready: Box is stopped' });
        await expect(host.readProjectText('p1', inWorktree('p1', 'a.ts'))).rejects.toThrow('Box is stopped');
        expect(servers()).toBe(0);

        await turn(true);
        expect([...server('p1').documents.keys()]).toEqual([`file://${WORKTREE}/a.ts`]);
        expect(readHere.filter((path) => path.includes('worktrees'))).toEqual([]);
        await host.close();
    });

    it('build no code there while it is the worktree of an agent', async () => {
        const app = join(root, 'p1');
        const inside = new FakeProjectFs({
            spawn: scriptedGit({
                'worktree list --porcelain': answer('worktree /workspaces/app\nHEAD abc\nbranch refs/heads/main\n\n'),
                'rev-parse --show-toplevel': answer('/workspaces/app\n'),
                'rev-parse --verify --quiet --end-of-options refs/heads/fix': answer('', 1),
                'for-each-ref --format=%(refname:lstrip=2) refs/heads': answer('main\n'),
                'rev-parse --abbrev-ref HEAD': answer('main\n'),
                'rev-parse HEAD': answer('abc\n'),
                'config --get checkout.workers': answer('1\n'),
                'worktree add': answer()
            })
        }).seed({ '/workspaces/app/a.ts': TEXT });
        const git = gitExecutorOn(
            new MountedFs(inside, { life: 1, paths: new PathMap(projectKey('p1'), [{ host: app, inside: '/workspaces/app' }]), title: 'Box' })
        );
        const worktrees = new Worktrees(join(root, 'home'), { in: () => [], stop: async () => undefined });
        worktrees.provideInside({
            rootsOf: (key) => [{ repository: app, root: insideOnlyFrom(key, ['workspaces', 'app.worktrees']) }],
            listed: async () => [],
            gone: async () => [],
            taken: async () => false,
            remembered: async () => null,
            sharesEnvironment: () => false,
            writesTo: () => true
        });
        const rig = (): ReturnType<typeof worktreeRig> =>
            worktreeRig({ agentWorktrees: (_projectId, folder) => onGit(git, () => worktrees.agentWorktrees(folder)) });

        const { worktree } = await onGit(git, () => worktrees.add(app, 'fix', { madeBy: 'verb', projectId: 'p1' }));
        expect(worktree.path).toBe(inWorktree('p1'));
        // No agent works in it yet.
        const before = rig();
        expect(await before.open('p1', inWorktree('p1', 'main.zig'), 'zig')).toEqual(['zig']);
        await before.host.close();

        await onGit(git, () => worktrees.claim(app, worktree.path, 'chat-1'));
        const agents = rig();
        expect(await agents.open('p1', inWorktree('p1', 'main.zig'), 'zig')).toEqual([]);
        expect(await agents.status('zig')).toMatchObject({ buildHeld: true });
        await agents.host.close();
    });

    it("run no server of a person's own on another machine's work, by where a link there leads", async () => {
        const sent = inWorktree('p1', 'sent');
        const { host, open, files } = worktreeRig({ untrusted: (path) => path === sent || path.startsWith(`${sent}/`) });
        const own = await host.customSave({ name: 'Mine', command: 'mine', args: [], languages: ['typescript'], patterns: [] });
        const fs = files('p1');
        const realpath = fs.realpath.bind(fs);
        fs.realpath = async (path) => await realpath(path.replace(`${WORKTREE}/link`, `${WORKTREE}/sent`));
        fs.seed({ [`${WORKTREE}/sent/s.ts`]: TEXT });

        expect(await open('p1')).toEqual(['typescript', own.id]);
        expect(await open('p1', inWorktree('p1', 'link', 's.ts'))).toEqual(['typescript']);

        // What cannot be judged counts as such.
        fs.refuse(`${WORKTREE}/c.ts`, 'timeout');
        expect(await open('p1', inWorktree('p1', 'c.ts'))).toEqual(['typescript']);
        await host.close();
    });
});
