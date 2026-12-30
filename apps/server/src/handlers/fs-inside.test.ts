import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { ServerFrame } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom, insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { projectKey } from '../disk/place-key.ts';
import type { ProjectFs, SpawnResult } from '../disk/project-fs.ts';
import { Dispatcher } from '../dispatcher.ts';
import type { Mount } from '../environments/boot.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { handleFsFileRequest } from '../fs/file-route.ts';
import { InsideCopies } from '../fs/inside-copies.ts';
import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
import { InsideWatcher } from '../fs/inside-watch.ts';
import { readServedFile } from '../fs/read.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { realTimers } from '../timers.ts';
import type { SessionEvent } from '../wire.ts';
import { bytesArea } from './bytes.ts';
import { fsArea, type FsDeps } from './fs.ts';
import { askOnce, byteSourcesWith, NO_LANGUAGE_SERVERS } from './test-helpers.ts';

const PROJECTS = ['app', 'twin'] as const;
// A worktree both projects have at the same path, each in an environment of its own.
const INSIDE = '/workspaces/app.worktrees/fix';
const FOLDER = insideOnlyFrom(projectKey('app'), INSIDE.slice(1).split('/'));
const TWIN = insideOnlyFrom(projectKey('twin'), INSIDE.slice(1).split('/'));
const OUTSIDE = insideOnlyFrom(projectKey('app'), ['etc', 'secret']);
const encoder = new TextEncoder();

function ran(stdout: string, code = 0): SpawnResult {
    return { code, stdout: encoder.encode(stdout), stderr: '' };
}

/* Git lists the files of the folder; ripgrep, when the test has it, names the ones that hold the query. */
function tools(guest: () => FakeProjectFs, ripgrep: boolean): FakeSpawn {
    return async (argv, options) => {
        const files = (await guest().list(options.cwd, { depth: 12 })).entries.filter((entry) => entry.kind === 'file' && !entry.path.includes('/.ruimte/'));
        const relative = files.map((entry) => entry.path.slice(options.cwd.length + 1));

        if (argv[0] === 'git' && argv.includes('ls-files')) {
            return ran(relative.map((path) => `${path}\0`).join(''));
        }
        if (argv[0] === 'rg' && ripgrep) {
            const query = argv[argv.indexOf('--') + 1]!.toLowerCase();
            const hits = relative.filter((path) => guest().text(`${options.cwd}/${path}`)?.toLowerCase().includes(query));

            return hits.length === 0 ? ran('', 1) : ran(hits.map((path) => `./${path}\0`).join(''));
        }

        return ran('', 127);
    };
}

/* A path in the worktree of `app`, as it goes by on the machine. */
function at(path: string): string {
    return join(FOLDER, path);
}

let guest: FakeProjectFs;
let twin: FakeProjectFs;
let refusal: string | null;
let inside: InsidePlaces;
let dispatcher: Dispatcher;
let events: SessionEvent[];
let holders: string[];
/* The worktrees of the project git lists on the machine. */
let worktrees: string[];
let machineFolder: string;
// A folder of the machine shown deeper in the worktree, which then holds the home of the machine; null for none.
let sharedFolder: string | null;
// What else of the machine is shown inside.
let otherMounts: Mount[];

function makeGuest(ripgrep: boolean, roots?: readonly string[]): FakeProjectFs {
    const made: FakeProjectFs = new FakeProjectFs({ spawn: tools(() => made, ripgrep), roots });

    return made;
}

/* The file system inside when it is the real one of this machine, which tells real times. */
let disk: ProjectFs | null = null;

/* What the environment shows of the machine, when it is not the folder of the project alone. */
let mounts: { host: string; inside: string }[] | null = null;

function setUpMount(shown: { host: string; inside: string }[]): void {
    mounts = shown;
}

function mounted(projectId: string): MountedFs {
    return new MountedFs(disk ?? (projectId === 'app' ? guest : twin), {
        life: 1,
        paths: new PathMap(
            projectKey(projectId),
            mounts ?? [
                { host: machineFolder, inside: '/workspaces/app' },
                ...(sharedFolder === null ? [] : [{ host: sharedFolder, inside: `${INSIDE}/pkg/shared` }]),
                ...otherMounts
            ]
        ),
        title: 'Box'
    });
}

function setUp(
    ripgrep = true,
    language: FsDeps['language'] = NO_LANGUAGE_SERVERS,
    folders: readonly string[] = [machineFolder],
    roots?: readonly string[]
): void {
    guest = makeGuest(ripgrep, roots).seed({
        [`${INSIDE}/README.md`]: '# App\nhello inside\n',
        [`${INSIDE}/src/main.ts`]: 'export const greeting = "hello";\n',
        [`${INSIDE}/logo.png`]: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
        [`${INSIDE}/.ruimte/project.json`]: '{}',
        '/workspaces/app/notes.md': 'of the project itself',
        '/etc/secret': 'not the project'
    });
    twin = makeGuest(ripgrep).seed({ [`${INSIDE}/README.md`]: 'of the other project' });
    holders = ['client'];
    worktrees = [];
    events = [];
    refusal = null;
    mounts = null;
    disk = null;

    const machineHome = new MachineHome(join(sharedFolder ?? machineFolder, 'home'));

    inside = insidePlaces({
        work: {
            ownerOf: (path) => PROJECTS.find((projectId) => readInsideOnly(path)?.owner === insideOwnerOf(projectKey(projectId))) ?? null,
            of: async (projectId) => (refusal === null ? { kind: 'ready', fs: mounted(projectId) } : { kind: 'not-ready', reason: refusal }),
            now: (projectId) => (refusal === null ? { kind: 'ready', fs: mounted(projectId) } : { kind: 'not-ready', reason: refusal }),
            worktreeFoldersOf: (projectId) => [insideOnlyFrom(projectKey(projectId), ['workspaces', 'app.worktrees'])]
        },
        folderOf: () => machineFolder,
        projectOfFolder: (folder) => (folder === machineFolder ? 'app' : null),
        holdersOf: () => holders,
        worktreesOf: async () => worktrees,
        home: machineHome
    });

    const insideWatcher = new InsideWatcher({ places: inside, work: { onMove: () => () => undefined } });

    insideWatcher.subscribe('client', (event) => events.push(event));
    dispatcher = new Dispatcher();
    fsArea({
        watcher: new FolderWatcher('linux', new FakeWatch(), 0),
        inside: { places: inside, watcher: insideWatcher, copies: new InsideCopies({ home: '/ruimte-home', temp: machineFolder }) },
        boundaryOf: async () => ({ folders: [...folders], worktreesOf: async () => [], worktreesRoot: join(machineFolder, 'worktrees') }),
        machineHome,
        language,
        timers: realTimers
    }).handlers?.(dispatcher);
    bytesArea({ sources: byteSourcesWith({ file: readServedFile }), machineHome, inside }).handlers?.(dispatcher);
}

function ask(type: string, payload: Record<string, unknown>): Promise<ServerFrame> {
    return askOnce(dispatcher, { id: 'client' }, type, payload);
}

/* A file over `GET /fs/file`, asked with the local secret. */
function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    const url = new URL(`http://127.0.0.1:4210/fs/file?path=${encodeURIComponent(path)}`);

    return handleFsFileRequest(
        new Request(url, { headers: { authorization: 'Bearer secret', ...headers } }),
        url,
        '127.0.0.1',
        { localSecret: 'secret', tickets: { ticketAccess: async () => null } },
        new MachineHome(join(machineFolder, 'home')),
        inside
    );
}

beforeEach(async () => {
    machineFolder = await mkdtemp(join(tmpdir(), 'ruimte-fs-inside-'));
    sharedFolder = null;
    otherMounts = [];
    setUp();
});

afterEach(async () => {
    await rm(machineFolder, { recursive: true, force: true });
});

describe('a folder of the machine that an environment shows', () => {
    const inApp = (path: string): string => insideOnlyFrom(projectKey('app'), ['workspaces', 'app', ...path.split('/')]);

    beforeEach(async () => {
        await mkdir(join(machineFolder, 'home'));
        await writeFile(join(machineFolder, 'home', 'local.key'), 'the secret of the machine\n');
        await writeFile(join(machineFolder, 'notes.md'), 'of the project itself');
        guest.seed({ '/workspaces/app/home/local.key': 'the secret of the machine\n' }).link(`${INSIDE}/link`, '/workspaces/app');
    });

    test.each(['its path inside', 'a link inside'])("never hands out the machine's own state through %s", async (way) => {
        const folder = way === 'a link inside' ? at('link') : inApp('.');
        const path = join(folder, 'home', 'local.key');
        const refused = { ok: false, error: { code: 'machine-state' } };

        expect(await ask('fs.read', { path })).toMatchObject(refused);
        expect(await ask('fs.list', { path: dirname(path) })).toMatchObject(refused);
        expect(await ask('fs.search', { cwd: dirname(path), query: '' })).toMatchObject(refused);
        expect(await ask('fs.grep', { cwd: dirname(path), query: 'secret' })).toMatchObject(refused);
        expect(await ask('fs.lineIndex', { path, offset: 0, mark: 0, stride: 1024 })).toMatchObject(refused);
        expect(await ask('fs.browse', { partialPath: `${dirname(path)}${sep}` })).toMatchObject(refused);
        expect(await ask('fs.reveal', { path, copyOnly: true })).toMatchObject(refused);
        expect(await ask('bytes.read', { resource: { kind: 'file', path }, offset: 0, length: 4 })).toMatchObject(refused);
        expect((await get(path)).status).toBe(403);
        for (const [type, payload] of [
            ['fs.readBytes', { path, within: folder, offset: 0, length: 4 }],
            ['fs.write', { path, text: 'mine', expectedMtime: 0 }],
            ['fs.create', { path: join(dirname(path), 'new.key'), kind: 'file' }],
            ['fs.delete', { path }],
            ['fs.rename', { path, to: join(folder, 'taken.key') }],
            ['fs.watch', { path: dirname(path) }]
        ] as const) {
            expect(await ask(type, payload)).toMatchObject({ ok: false });
        }
        expect(guest.text('/workspaces/app/home/local.key')).toBe('the secret of the machine\n');
    });

    test('lists and searches it without the names of that state, through a link too', async () => {
        const link = at('link');
        const listed = (await ask('fs.list', { path: link, depth: 3 })) as { result: { entries: { name: string }[] } };

        expect(listed.result.entries.map((entry) => entry.name)).toEqual(['notes.md']);
        expect(await ask('fs.search', { cwd: link, query: '' })).toMatchObject({ ok: true, result: { files: ['notes.md'] } });
        expect(await ask('fs.grep', { cwd: link, query: 'the' })).toMatchObject({ ok: true, result: { matches: [{ path: 'notes.md' }] } });
    });

    test('is never copied out when it holds that state: a link to it answers where it is on the machine', async () => {
        const before = (await readdir(machineFolder)).sort();

        expect(await ask('fs.reveal', { path: at('link'), copyOnly: true })).toMatchObject({ ok: true, result: { copy: machineFolder } });
        expect(await ask('fs.reveal', { path: join(at('link'), 'notes.md'), copyOnly: true })).toMatchObject({
            ok: true,
            result: { copy: join(machineFolder, 'notes.md') }
        });
        expect((await readdir(machineFolder)).sort()).toEqual(before);
    });

    test('stays where it is when a link to it is moved or deleted', async () => {
        expect(await ask('fs.rename', { path: at('link'), to: at('moved') })).toMatchObject({ ok: true });
        expect(await ask('fs.delete', { path: at('moved') })).toMatchObject({ ok: true });
        expect(guest.text('/workspaces/app/home/local.key')).toBe('the secret of the machine\n');
        expect(guest.text('/workspaces/app/notes.md')).toBe('of the project itself');
    });

    test('goes by its path on the machine, whichever way it is named', async () => {
        expect(await ask('fs.list', { path: inApp('.') })).toMatchObject({ ok: true, result: { path: machineFolder } });
        expect(await ask('fs.read', { path: inApp('notes.md') })).toMatchObject({ ok: true, result: { kind: 'text', text: 'of the project itself' } });
        expect(await ask('fs.watch', { path: inApp('.') })).toMatchObject({ ok: false, error: { code: 'bad-path' } });
    });
});

describe('a folder inside that holds a folder of the machine with its state', () => {
    const KEY = `${INSIDE}/pkg/shared/home/local.key`;

    beforeEach(async () => {
        sharedFolder = await mkdtemp(join(tmpdir(), 'ruimte-fs-shared-'));
        setUp();
        guest.seed({ [KEY]: 'the secret of the machine\n', [`${INSIDE}/pkg/main.ts`]: 'the package' }).link(`${INSIDE}/link`, `${INSIDE}/pkg/shared`);
    });

    afterEach(async () => {
        await rm(sharedFolder!, { recursive: true, force: true });
    });

    test('is listed and searched without that state', async () => {
        const listed = (await ask('fs.list', { path: at('pkg'), depth: 3 })) as { result: { entries: { name: string }[] } };

        expect(listed.result.entries.map((entry) => entry.name).sort()).toEqual(['main.ts', 'shared']);
        expect(await ask('fs.search', { cwd: at('pkg'), query: '' })).toMatchObject({ ok: true, result: { files: ['main.ts'] } });
        expect(await ask('fs.grep', { cwd: at('pkg'), query: 'the' })).toMatchObject({ ok: true, result: { matches: [{ path: 'main.ts' }] } });
    });

    test('is not copied out, moved or deleted with it', async () => {
        const before = (await readdir(machineFolder)).sort();

        expect(await ask('fs.reveal', { path: at('pkg'), copyOnly: true })).toMatchObject({ ok: false, error: { code: 'copy-refused' } });
        expect(await ask('fs.rename', { path: at('pkg'), to: at('moved') })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.delete', { path: at('pkg') })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect((await readdir(machineFolder)).sort()).toEqual(before);
        expect(guest.text(KEY)).toBe('the secret of the machine\n');
    });

    test('is watched without that state', async () => {
        expect(await ask('fs.watch', { path: at('pkg') })).toMatchObject({ ok: true });
        guest.touch(KEY);
        expect(events).toEqual([]);

        guest.touch(KEY, `${INSIDE}/pkg/main.ts`, `${INSIDE}/pkg/shared/notes.md`);
        expect(events).toEqual([
            {
                event: 'fs.changed',
                payload: { root: at('pkg'), paths: [at('pkg'), at('pkg/shared')], changedPaths: [at('pkg/main.ts'), at('pkg/shared/notes.md')] }
            }
        ] as never);
    });

    test('is not reached through a link to that folder either', async () => {
        const refused = { ok: false, error: { code: 'outside-project' } };

        expect(await ask('fs.reveal', { path: at('link'), copyOnly: true })).toMatchObject(refused);
        expect(await ask('fs.list', { path: at('link') })).toMatchObject(refused);
        expect(await ask('fs.search', { cwd: at('link'), query: '' })).toMatchObject(refused);
        expect(await ask('fs.read', { path: join(at('link'), 'home', 'local.key') })).toMatchObject(refused);
    });
});

describe.each([
    ['the home, which is shown elsewhere as well', 'home', [{ host: '', inside: '/srv/a-longer-place' }]],
    ['a part of the home', 'home/chats', []]
] as const)('a folder inside that holds a mount of %s', (_what, part, others) => {
    const THREAD = `${INSIDE}/pkg/state/${part === 'home' ? 'chats/' : ''}c1.jsonl`;

    beforeEach(() => {
        otherMounts = [
            { host: join(machineFolder, part), inside: `${INSIDE}/pkg/state` },
            ...others.map(({ inside: path }) => ({ host: join(machineFolder, 'home'), inside: path }))
        ];
        // The one shown first is the one a path of the home maps to.
        otherMounts.reverse();
        guest.seed({ [THREAD]: 'the thread', [`${INSIDE}/pkg/main.ts`]: 'the package' });
    });

    test('is listed, searched and watched without the names of its state', async () => {
        const listed = (await ask('fs.list', { path: at('pkg'), depth: 3 })) as { result: { entries: { name: string }[] } };

        expect(listed.result.entries.map((entry) => entry.name)).toEqual(['main.ts']);
        expect(await ask('fs.search', { cwd: at('pkg'), query: '' })).toMatchObject({ ok: true, result: { files: ['main.ts'] } });
        await ask('fs.watch', { path: at('pkg') });
        guest.touch(THREAD);
        expect(events).toEqual([]);
    });

    test('is not moved or deleted with it', async () => {
        expect(await ask('fs.rename', { path: at('pkg'), to: at('moved') })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.delete', { path: at('pkg') })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(guest.text(THREAD)).toBe('the thread');
    });
});

test('a folder inside that holds any folder of the machine is not moved, deleted or written over, and lists all of it', async () => {
    const NOTES = `${INSIDE}/pkg/data/notes.md`;

    otherMounts = [{ host: join(machineFolder, 'data'), inside: `${INSIDE}/pkg/data` }];
    guest.seed({ [NOTES]: 'of the machine', [`${INSIDE}/pkg/main.ts`]: 'the package' });

    for (const [type, payload] of [
        ['fs.rename', { path: at('pkg'), to: at('moved') }],
        ['fs.rename', { path: at('src'), to: at('pkg') }],
        ['fs.delete', { path: at('pkg') }]
    ] as const) {
        const answer = await ask(type, payload);

        expect(answer).toMatchObject({ ok: false, error: { code: 'outside-project', message: expect.stringContaining('a folder of this machine at data') } });
    }
    expect(guest.text(NOTES)).toBe('of the machine');
    expect(await ask('fs.search', { cwd: at('pkg'), query: 'notes' })).toMatchObject({ ok: true, result: { files: ['data/notes.md'] } });
    expect(await ask('fs.rename', { path: at('pkg/main.ts'), to: at('pkg/index.ts') })).toMatchObject({ ok: true });
});

describe('a folder that exists only inside an environment', () => {
    test('lists its folder through the guest', async () => {
        const listed = await ask('fs.list', { path: FOLDER, depth: 2 });

        expect(listed).toMatchObject({ ok: true, result: { path: FOLDER, truncated: false } });
        const names = (listed as { result: { entries: { path: string }[] } }).result.entries.map((entry) => entry.path);
        expect(names).toEqual([at('src'), at('src/main.ts'), at('logo.png'), at('README.md')]);
    });

    test('reads text, and an image by its mime', async () => {
        expect(await ask('fs.read', { path: at('README.md') })).toMatchObject({
            ok: true,
            result: { kind: 'text', text: '# App\nhello inside\n', language: 'markdown' }
        });
        expect(await ask('fs.read', { path: at('logo.png') })).toMatchObject({ ok: true, result: { kind: 'binary', mime: 'image/png' } });
    });

    test('refuses a path outside the project, even one the guest could reach', async () => {
        expect(await ask('fs.read', { path: OUTSIDE })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.list', { path: dirname(OUTSIDE) })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('indexes the lines of a file inside, piece by piece', async () => {
        const asked = { path: at('README.md'), offset: 0, mark: 0, stride: 1024 };
        const indexed = (await ask('fs.lineIndex', asked)) as { ok: boolean; result: { check: string } };

        expect(indexed).toMatchObject({ ok: true, result: { size: 19, next: 19, breaks: 2, offsets: [] } });
        expect(await ask('fs.lineIndex', { ...asked, offset: 19, check: indexed.result.check })).toMatchObject({ ok: true, result: { next: 19, breaks: 0 } });
        expect(await ask('fs.lineIndex', { ...asked, offset: 19, check: 'other' })).toMatchObject({ ok: false, error: { code: 'changed' } });
        expect(await ask('fs.lineIndex', { ...asked, path: OUTSIDE })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('reads the bytes of a file inside in pieces of one version, within the folder the request names', async () => {
        const read = (path: string, extra: object = {}) => ask('fs.readBytes', { path, within: FOLDER, offset: 0, length: 4, ...extra });
        const first = (await read(at('logo.png'))) as { ok: boolean; result: { data: string; version: string } };

        expect(first).toMatchObject({ ok: true, result: { mime: 'image/png', size: 12, offset: 0 } });
        expect([...Buffer.from(first.result.data, 'base64')]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(await read(at('logo.png'), { offset: 4, version: first.result.version })).toMatchObject({ ok: true });
        expect(await read(at('logo.png'), { version: 'other' })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(await read(at('logo.png'), { offset: 13 })).toMatchObject({ ok: false, error: { code: 'bad-offset' } });
        expect(await read(at('logo.png'), { within: at('src') })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await read(at('.ruimte/project.json'))).toMatchObject({ ok: false, error: { code: 'ruimte-state' } });
        expect(await read(at('missing.png'))).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(await read(OUTSIDE)).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('refuses what only works on the machine, and says so', async () => {
        const path = at('README.md');
        const refused = { ok: false, error: { code: 'not-inside' } };

        expect(await ask('fs.findInFile', { path, query: 'hello', offset: 0, limit: 10 })).toMatchObject(refused);
        expect(await ask('fs.writeBytesStart', { path, within: FOLDER, size: 1, replace: true })).toMatchObject(refused);
        expect(await ask('bytes.read', { resource: { kind: 'file', path, entry: 'a.md' }, offset: 0, length: 4 })).toMatchObject({
            ok: false,
            error: { code: 'only-inside', message: `${INSIDE}/README.md exists only inside an environment, where this does not work yet` }
        });
        expect(guest.text(`${INSIDE}/README.md`)).toBe('# App\nhello inside\n');
    });

    test('never moves a file between the machine and a folder only an environment has, nor between two projects', async () => {
        const file = join(machineFolder, 'mine.md');
        const refused = { ok: false, error: { code: 'not-inside' } };

        await writeFile(file, 'on the machine');
        expect(await ask('fs.rename', { path: at('README.md'), to: join(machineFolder, 'README.md') })).toMatchObject(refused);
        expect(await ask('fs.rename', { path: file, to: at('mine.md') })).toMatchObject(refused);
        expect(await ask('fs.rename', { path: at('README.md'), to: join(TWIN, 'moved.md') })).toMatchObject(refused);
        expect(guest.exists(`${INSIDE}/README.md`)).toBe(true);
        expect(await readFile(file, 'utf8')).toBe('on the machine');
    });

    test('keeps two projects with the same path inside apart', async () => {
        const read = async (path: string) => ((await ask('fs.read', { path })) as { result: { text: string; mtime: number } }).result;
        const theirs = await read(join(TWIN, 'README.md'));

        expect(theirs.text).toBe('of the other project');
        expect((await read(at('README.md'))).text).toBe('# App\nhello inside\n');

        expect(await ask('fs.search', { cwd: FOLDER, query: 'main' })).toMatchObject({ ok: true, result: { files: ['src/main.ts'] } });
        expect(await ask('fs.search', { cwd: TWIN, query: '' })).toMatchObject({ ok: true, result: { files: ['README.md'] } });

        await ask('fs.watch', { path: FOLDER });
        await ask('fs.watch', { path: TWIN });
        await ask('fs.write', { path: join(TWIN, 'README.md'), text: 'changed there', expectedMtime: theirs.mtime });
        expect(guest.text(`${INSIDE}/README.md`)).toBe('# App\nhello inside\n');
        expect(events.map((event) => (event.payload as { root: string }).root)).toEqual([TWIN]);

        await ask('fs.unwatch', { path: TWIN });
        guest.touch(`${INSIDE}/README.md`);
        expect(events.map((event) => (event.payload as { root: string }).root)).toEqual([TWIN, FOLDER]);
    });

    test('is refused with the reason while the environment is not ready, and for a project that runs in none', async () => {
        refusal = 'the box is stopped';
        expect(await ask('fs.read', { path: at('README.md') })).toMatchObject({
            ok: false,
            error: { code: 'environment-not-ready', message: 'the box is stopped' }
        });
        expect(await ask('fs.watch', { path: FOLDER })).toMatchObject({ ok: false, error: { code: 'environment-not-ready' } });
        refusal = null;

        const gone = insideOnlyFrom(projectKey('gone'), ['workspaces', 'app.worktrees', 'fix']);
        expect(await ask('fs.list', { path: gone })).toMatchObject({ ok: false, error: { code: 'project-not-found' } });
    });

    test('refuses a client that does not hold the project', async () => {
        holders = [];
        expect(await ask('fs.read', { path: at('README.md') })).toMatchObject({ ok: false, error: { code: 'not-held' } });
    });

    test('saves over text at the mtime it was read, and refuses a stale save', async () => {
        const read = (await ask('fs.read', { path: at('README.md') })) as { result: { mtime: number } };

        expect(await ask('fs.write', { path: at('README.md'), text: 'new', expectedMtime: read.result.mtime })).toMatchObject({ ok: true });
        expect(guest.text(`${INSIDE}/README.md`)).toBe('new');
        expect(await ask('fs.write', { path: at('README.md'), text: 'again', expectedMtime: read.result.mtime })).toMatchObject({
            ok: false,
            error: { code: 'stale' }
        });
    });

    test("never writes Ruimte's own state", async () => {
        expect(await ask('fs.write', { path: at('.ruimte/project.json'), text: '{"x":1}', expectedMtime: 0 })).toMatchObject({
            ok: false,
            error: { code: 'ruimte-state' }
        });
    });

    test('saves in pieces through the guest', async () => {
        const read = (await ask('fs.read', { path: at('README.md') })) as { result: { mtime: number } };
        const text = 'piece by piece';
        const started = (await ask('fs.writeStart', { path: at('README.md'), size: text.length, expectedMtime: read.result.mtime })) as {
            result: { uploadId: string };
        };
        const { uploadId } = started.result;

        expect(await askOnce(dispatcher, { id: 'client' }, 'fs.writePiece', { uploadId, offset: 0, data: Buffer.from(text).toString('base64') })).toMatchObject(
            {
                ok: true
            }
        );
        expect(await askOnce(dispatcher, { id: 'client' }, 'fs.writeCommit', { uploadId })).toMatchObject({ ok: true });
        expect(guest.text(`${INSIDE}/README.md`)).toBe(text);
    });

    test('creates, renames and deletes into the trash beside the worktrees', async () => {
        const trash = '/workspaces/app.worktrees/.ruimte/private/trash';

        expect(await ask('fs.create', { path: at('docs/new.md'), kind: 'file', text: 'made' })).toMatchObject({ ok: true, result: { size: 4 } });
        expect(guest.text(`${INSIDE}/docs/new.md`)).toBe('made');
        expect(await ask('fs.create', { path: at('docs/new.md'), kind: 'file', text: 'again' })).toMatchObject({ ok: false, error: { code: 'exists' } });

        expect(await ask('fs.rename', { path: at('docs/new.md'), to: at('docs/moved.md') })).toMatchObject({ ok: true });
        expect(guest.exists(`${INSIDE}/docs/new.md`)).toBe(false);
        expect(guest.text(`${INSIDE}/docs/moved.md`)).toBe('made');
        expect(await ask('fs.rename', { path: at('docs/moved.md'), to: at('README.md') })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await ask('fs.rename', { path: at('docs/moved.md'), to: at('README.md'), overwrite: true })).toMatchObject({ ok: true });

        expect(await ask('fs.delete', { path: at('src/main.ts') })).toMatchObject({ ok: true });
        expect(guest.exists(`${INSIDE}/src/main.ts`)).toBe(false);
        const trashed = (await guest.list(trash, { depth: 2 })).entries.filter((entry) => entry.kind === 'file');
        expect(trashed.map((entry) => entry.name).sort()).toEqual(['.gitignore', 'README.md', 'main.ts']);
    });

    test('keeps a list, a read, a save and a new file to the folder the request names', async () => {
        const within = at('src');
        const read = (await ask('fs.read', { path: at('README.md') })) as { result: { mtime: number } };
        const refused = { ok: false, error: { code: 'outside-project' } };

        expect(await ask('fs.list', { path: FOLDER, within })).toMatchObject(refused);
        expect(await ask('fs.read', { path: at('README.md'), within })).toMatchObject(refused);
        expect(await ask('fs.write', { path: at('README.md'), text: 'x', expectedMtime: read.result.mtime, within })).toMatchObject(refused);
        expect(await ask('fs.create', { path: at('new.md'), kind: 'file', within })).toMatchObject(refused);
        expect(await ask('fs.read', { path: OUTSIDE, within: dirname(OUTSIDE) })).toMatchObject(refused);
        expect(await ask('fs.list', { path: within, within })).toMatchObject({ ok: true });
        expect(await ask('fs.read', { path: join(within, 'main.ts'), within })).toMatchObject({ ok: true });
    });

    test('says that the guest failed, never that a file is binary or not there', async () => {
        const path = at('README.md');
        const there = `${INSIDE}/README.md`;
        const ended = { ok: false, error: { code: 'ended' } };
        const reading = guest.read.bind(guest);

        // The head of the file is read, and the guest ends before the rest.
        let reads = 0;
        guest.read = async (asked, options) => {
            if (++reads > 1) {
                throw new ProjectFsError('ended', 'the file guest ended');
            }
            return reading(asked, options);
        };
        expect(await ask('fs.read', { path })).toMatchObject(ended);

        const looking = guest.lstat.bind(guest);
        guest.read = reading;
        guest.lstat = async (asked) => {
            if (asked === there) {
                throw new ProjectFsError('ended', 'the file guest ended');
            }
            return looking(asked);
        };
        expect(await ask('fs.write', { path, text: 'new', expectedMtime: 0 })).toMatchObject(ended);
    });

    test('says that the guest failed, never that a folder is empty or not there', async () => {
        const ended = { ok: false, error: { code: 'ended' } };

        for (const path of [INSIDE, `${INSIDE}/src`]) {
            guest.refuse(path, 'ended');
            expect(await ask('fs.list', { path: FOLDER, depth: 2 })).toMatchObject(ended);
            guest.refuse(path, null);
        }
        guest.names = async () => {
            throw new ProjectFsError('ended', 'the file guest ended');
        };
        guest.refuse(`${INSIDE}/README.md`, 'ended');
        expect(await ask('fs.locate', { cwd: FOLDER, path: 'README.md' })).toMatchObject(ended);
    });

    test('lists what it can read around a folder that is closed to it, and says that something is missing', async () => {
        guest.refuse(`${INSIDE}/src`, 'denied');

        const listed = (await ask('fs.list', { path: FOLDER, depth: 2 })) as { result: { entries: { path: string }[]; truncated: boolean } };

        expect(listed.result.truncated).toBe(true);
        expect(listed.result.entries.map((entry) => entry.path)).toEqual([at('src'), at('logo.png'), at('README.md')]);
    });

    test('leaves no half file behind when a new file cannot be written whole', async () => {
        const writing = guest.write.bind(guest);
        guest.write = async (path, bytes, options) => {
            await writing(path, bytes.subarray(0, 1), options);
            throw new ProjectFsError('failed', 'the disk is full');
        };

        expect(await ask('fs.create', { path: at('docs/new.md'), kind: 'file', text: 'made' })).toMatchObject({ ok: false, error: { code: 'failed' } });
        expect(await guest.names(`${INSIDE}/docs`)).toEqual([]);
    });

    test('never deletes or moves a whole worktree, nor a folder that holds one', async () => {
        const trees = dirname(INSIDE);
        const refused = { ok: false, error: { code: 'project-root' } };

        guest.seed({
            [`${INSIDE}/.git`]: 'gitdir: /workspaces/app/.git/worktrees/fix',
            [`${INSIDE}/vendor/lib/.git/HEAD`]: 'a repository of its own',
            [`${trees}/feature/x/.git`]: 'gitdir: /workspaces/app/.git/worktrees/x',
            [`${trees}/notes/a.md`]: 'beside the worktrees'
        });
        for (const path of [FOLDER, join(dirname(FOLDER), 'feature'), join(dirname(FOLDER), 'feature', 'x')]) {
            expect(await ask('fs.delete', { path })).toMatchObject(refused);
            expect(await ask('fs.rename', { path, to: join(dirname(FOLDER), 'moved') })).toMatchObject(refused);
        }
        expect(guest.exists(`${INSIDE}/README.md`)).toBe(true);
        expect(await ask('fs.delete', { path: at('vendor/lib') })).toMatchObject({ ok: true });
        expect(await ask('fs.delete', { path: join(dirname(FOLDER), 'notes') })).toMatchObject({ ok: true });
    });

    test('puts a file back that a failed move was to replace', async () => {
        const renaming = guest.rename.bind(guest);

        guest.rename = async (from, to, options) => {
            if (from === `${INSIDE}/src/main.ts`) {
                throw new ProjectFsError('denied', 'not allowed');
            }
            await renaming(from, to, options);
        };
        expect(await ask('fs.rename', { path: at('src/main.ts'), to: at('README.md'), overwrite: true })).toMatchObject({
            ok: false,
            error: { code: 'denied' }
        });
        expect(guest.text(`${INSIDE}/README.md`)).toBe('# App\nhello inside\n');
        expect((await guest.names(INSIDE)).filter(({ name }) => name.startsWith('.ruimte-'))).toEqual([]);
    });

    test('never deletes the folder all worktrees are in', async () => {
        expect(await ask('fs.delete', { path: dirname(FOLDER) })).toMatchObject({ ok: false, error: { code: 'project-root' } });
    });

    test('searches the files git lists inside', async () => {
        expect(await ask('fs.search', { cwd: FOLDER, query: 'main' })).toMatchObject({ ok: true, result: { files: ['src/main.ts'] } });
    });

    test('greps with ripgrep inside, reading every line itself', async () => {
        const found = await ask('fs.grep', { cwd: FOLDER, query: 'hello' });

        expect(found).toMatchObject({ ok: true, result: { files: 2, truncated: false } });
        expect((found as { result: { matches: { path: string; line: number }[] } }).result.matches.map((match) => `${match.path}:${match.line}`)).toEqual([
            'README.md:2',
            'src/main.ts:1'
        ]);
        expect(guest.ran.some((run) => run.argv[0] === 'rg')).toBe(true);
    });

    test('greps text without ripgrep by walking through the guest, a regular expression too', async () => {
        setUp(false);

        expect(await ask('fs.grep', { cwd: FOLDER, query: 'greeting' })).toMatchObject({
            ok: true,
            result: { files: 1, matches: [{ path: 'src/main.ts', line: 1 }] }
        });
        expect(await ask('fs.grep', { cwd: FOLDER, query: 'gree.ing', regex: true })).toMatchObject({
            ok: true,
            result: { files: 1, matches: [{ path: 'src/main.ts', line: 1 }] }
        });
    });

    test('locates a path an agent wrote, relative to its folder or as it sees it inside', async () => {
        expect(await ask('fs.locate', { cwd: FOLDER, path: `${INSIDE}/src/main.ts` })).toMatchObject({
            ok: true,
            result: { matches: [at('src/main.ts')] }
        });
        expect(await ask('fs.locate', { cwd: FOLDER, path: '/workspaces/app/notes.md' })).toMatchObject({
            ok: true,
            result: { matches: [join(machineFolder, 'notes.md')] }
        });
        expect(await ask('fs.locate', { cwd: FOLDER, path: '/etc/secret' })).toMatchObject({ ok: true, result: { matches: [] } });
        expect(await ask('fs.locate', { cwd: FOLDER, path: 'src/main.ts' })).toMatchObject({ ok: true, result: { matches: [at('src/main.ts')] } });
        expect(await ask('fs.locate', { cwd: FOLDER, path: 'main.ts' })).toMatchObject({ ok: true, result: { matches: [at('src/main.ts')] } });
    });

    test('locates it too for an agent that works in the project folder, which hears its paths inside', async () => {
        await writeFile(join(machineFolder, 'notes.md'), 'of the project itself');

        const located = (path: string) => ask('fs.locate', { cwd: machineFolder, folder: machineFolder, path });

        expect(await located(`${INSIDE}/src/main.ts`)).toMatchObject({ ok: true, result: { matches: [at('src/main.ts')] } });
        expect(await located('/workspaces/app/notes.md')).toMatchObject({ ok: true, result: { matches: [join(machineFolder, 'notes.md')] } });
        expect(await located('/workspaces/app/gone.md')).toMatchObject({ ok: true, result: { matches: [] } });
    });

    test('never answers with the file this machine has outside the project under a path of the environment', async () => {
        const elsewhere = await mkdtemp(join(tmpdir(), 'ruimte-fs-elsewhere-'));
        const located = (path: string) => ask('fs.locate', { cwd: machineFolder, folder: machineFolder, path });

        try {
            await writeFile(join(elsewhere, 'notes.md'), 'of the machine');
            await writeFile(join(machineFolder, 'notes.md'), 'of the project itself');

            expect(await located(join(elsewhere, 'notes.md'))).toMatchObject({ ok: true, result: { matches: [] } });
            expect(await located(join(machineFolder, 'notes.md'))).toMatchObject({ ok: true, result: { matches: [join(machineFolder, 'notes.md')] } });

            refusal = 'the box is stopped';

            expect(await located(join(elsewhere, 'notes.md'))).toMatchObject({
                ok: false,
                error: { code: 'environment-not-ready', message: 'the box is stopped' }
            });
            expect(await located(join(machineFolder, 'notes.md'))).toMatchObject({ ok: true, result: { matches: [join(machineFolder, 'notes.md')] } });
        } finally {
            await rm(elsewhere, { recursive: true, force: true });
        }
    });

    test('takes a relative path that leaves the folder it is written from as one of the environment', async () => {
        const name = `${basename(machineFolder)}.md`;
        const beside = `../${name}`;

        await writeFile(join(machineFolder, '..', name), 'of the machine');

        try {
            expect(await ask('fs.locate', { cwd: machineFolder, folder: machineFolder, path: beside })).toMatchObject({
                ok: true,
                result: { matches: [] }
            });
            expect(await ask('fs.locate', { cwd: machineFolder, folder: machineFolder, path: '../app.worktrees/fix/src/main.ts' })).toMatchObject({
                ok: true,
                result: { matches: [at('src/main.ts')] }
            });
        } finally {
            await rm(join(machineFolder, '..', name), { force: true });
        }
    });

    test('watches through the guest', async () => {
        expect(await ask('fs.watch', { path: FOLDER })).toMatchObject({ ok: true });
        guest.touch(`${INSIDE}/src/main.ts`);

        expect(events).toEqual([{ event: 'fs.changed', payload: { root: FOLDER, paths: [at('src')], changedPaths: [at('src/main.ts')] } }]);

        expect(await ask('fs.unwatch', { path: FOLDER })).toMatchObject({ ok: true });
        guest.touch(`${INSIDE}/README.md`);
        expect(events).toHaveLength(1);
    });

    test('watching again hears a guest that took over from one that ended', async () => {
        const watching = guest.watch.bind(guest);
        const stopped: string[] = [];
        // The first guest ended: its watch hears nothing any more.
        guest.watch = () => () => stopped.push('first');
        await ask('fs.watch', { path: FOLDER });
        guest.watch = watching;
        expect(await ask('fs.watch', { path: FOLDER })).toMatchObject({ ok: true });
        guest.touch(`${INSIDE}/src/main.ts`);

        expect(events).toHaveLength(1);
        expect(stopped).toEqual(['first']);
    });

    test('serves the bytes of a file through bytes.read', async () => {
        const piece = await askOnce(dispatcher, { id: 'client' }, 'bytes.read', {
            resource: { kind: 'file', path: at('logo.png') },
            offset: 0,
            length: 4
        });

        expect(piece).toMatchObject({
            ok: true,
            result: { mime: 'image/png', size: 12, offset: 0, data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }
        });
    });

    test('serves a range of a file over GET /fs/file, and nothing outside the project', async () => {
        const ranged = await get(at('logo.png'), { range: 'bytes=1-3' });

        expect(ranged.status).toBe(206);
        expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
        const whole = await get(at('logo.png'));
        expect(whole.headers.get('content-type')).toBe('image/png');
        expect((await whole.arrayBuffer()).byteLength).toBe(12);
        expect((await get(OUTSIDE)).status).toBe(403);
        refusal = 'the box is stopped';
        expect((await get(at('logo.png'))).status).toBe(503);
    });

    test('copies a file out to the machine for what reads only its disk, and a folder only when asked for a copy', async () => {
        const copied = await ask('fs.reveal', { path: at('README.md'), copyOnly: true });
        const copy = (copied as { result: { copy: string } }).result.copy;

        expect(copy.startsWith(machineFolder)).toBe(true);
        expect(basename(copy)).toBe('README.md');
        expect(await readFile(copy, 'utf8')).toBe('# App\nhello inside\n');
        expect(await ask('fs.reveal', { path: at('README.md'), copyOnly: true })).toMatchObject({ ok: true, result: { copy } });

        const folder = await ask('fs.reveal', { path: at('src'), copyOnly: true });
        expect(await readFile(join((folder as { result: { copy: string } }).result.copy, 'main.ts'), 'utf8')).toBe('export const greeting = "hello";\n');
        expect(await ask('fs.reveal', { path: at('src') })).toMatchObject({ ok: false, error: { code: 'reveal-inside-folder' } });
    });

    test('copies out nothing outside the project or for a client that does not hold it', async () => {
        expect(await ask('fs.reveal', { path: OUTSIDE, copyOnly: true })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        holders = [];
        expect(await ask('fs.reveal', { path: at('README.md'), copyOnly: true })).toMatchObject({ ok: false, error: { code: 'not-held' } });
    });

    test('completes a folder path among its folders inside, relative to the project, and nothing outside it', async () => {
        guest.seed({ [`${INSIDE}/packages/web/.ruimte/project.json`]: '{}', [`${INSIDE}/packages/api/index.ts`]: '' });

        expect(await ask('fs.browse', { partialPath: './packages/', cwd: FOLDER })).toMatchObject({
            ok: true,
            result: {
                parentPath: at('packages'),
                exists: true,
                entries: [
                    { name: 'api', fullPath: at('packages/api'), hasCanvas: false },
                    { name: 'web', fullPath: at('packages/web'), hasCanvas: true }
                ]
            }
        });
        expect(await ask('fs.browse', { partialPath: at('pa'), cwd: FOLDER })).toMatchObject({ ok: true, result: { entries: [{ name: 'packages' }] } });
        expect(await ask('fs.browse', { partialPath: `${dirname(OUTSIDE)}${sep}`, cwd: FOLDER })).toMatchObject({
            ok: false,
            error: { code: 'outside-project' }
        });
    });

    test('tells the language servers of its project of a save, a create, a move and a delete, their edits made where each file is', async () => {
        const note = join(machineFolder, 'note.md');
        const heard: unknown[][] = [];
        setUp(true, {
            saved: async (path, text) => void heard.push(['saved', path, text]),
            createFiles: async (_client, projectId, path, directory, _edits, file) => {
                heard.push(['create', projectId, path, directory]);
                await file.move();

                return [];
            },
            renameFiles: async (_client, projectId, from, to, _edits, file) => {
                heard.push(['rename', projectId, from, to]);
                // The edit of an import beside it, a file of the project's folder on the machine and one more made there.
                await file.write(at('src/main.ts'), 'import "./moved";\n');
                await file.write(note, 'see moved');
                await file.create(at('src/index.ts'), 'made');
                await file.rename(at('src/index.ts'), at('src/all.ts'), false);
                await file.delete(at('logo.png'));
                await file.move();

                return [at('src/main.ts')];
            },
            deleteFiles: async (_client, projectId, path, _edits, file) => {
                heard.push(['delete', projectId, path]);
                await file.move();

                return [];
            }
        });
        guest.seed({ '/workspaces/app/note.md': 'see new' });
        const projectId = 'app';
        const read = (await ask('fs.read', { path: at('README.md') })) as { result: { mtime: number } };

        await ask('fs.write', { path: at('README.md'), text: 'saved', expectedMtime: read.result.mtime });
        await ask('fs.create', { path: at('docs/new.md'), kind: 'file', text: 'made', projectId });
        expect(await ask('fs.rename', { path: at('docs/new.md'), to: at('docs/moved.md'), projectId })).toMatchObject({
            ok: true,
            result: { edited: [at('src/main.ts')] }
        });
        // The path names its project itself, whatever the request says.
        await ask('fs.delete', { path: at('docs/moved.md'), projectId: 'twin' });
        // Without a project no server is asked, as on the machine.
        expect(await ask('fs.create', { path: at('docs/quiet.md'), kind: 'file', text: '' })).toMatchObject({ ok: true });

        expect(heard).toEqual([
            ['saved', at('README.md'), 'saved'],
            ['create', 'app', at('docs/new.md'), false],
            ['rename', 'app', at('docs/new.md'), at('docs/moved.md')],
            ['delete', 'app', at('docs/moved.md')]
        ]);
        expect(guest.text(`${INSIDE}/src/main.ts`)).toBe('import "./moved";\n');
        expect(guest.text(`${INSIDE}/src/all.ts`)).toBe('made');
        expect(guest.exists(`${INSIDE}/logo.png`)).toBe(false);
        expect(guest.exists(`${INSIDE}/docs/moved.md`)).toBe(false);
        expect(guest.text('/workspaces/app/note.md')).toBe('see moved');
        expect(twin.text(`${INSIDE}/README.md`)).toBe('of the other project');
    });

    test('makes the edit of a file there that comes with a move in the folder on the machine', async () => {
        const from = join(machineFolder, 'old.ts');
        const to = join(machineFolder, 'new.ts');
        await writeFile(from, 'here');
        let crossing: unknown;
        setUp(true, {
            ...NO_LANGUAGE_SERVERS,
            renameFiles: async (_client, _projectId, _from, _to, _edits, file) => {
                await file.write(at('src/main.ts'), 'import "./new";\n');
                crossing = await file.rename(at('README.md'), join(machineFolder, 'README.md'), false).catch((error: unknown) => error);
                await file.move();

                return [];
            }
        });

        expect(await ask('fs.rename', { path: from, to, projectId: 'app' })).toMatchObject({ ok: true });
        expect(guest.text(`${INSIDE}/src/main.ts`)).toBe('import "./new";\n');
        expect(crossing).toMatchObject({ code: 'not-inside' });
        expect(await readFile(to, 'utf8')).toBe('here');
    });

    describe('an edit of a server inside', () => {
        // Another project the same client has open, which the environment of this one does not show.
        let other: string;
        const shown = '/workspaces/app';

        beforeEach(async () => {
            other = join(machineFolder, '..', `${basename(machineFolder)}-other`);
            await mkdir(join(other, 'src'), { recursive: true });
            await writeFile(join(other, 'src', 'a.ts'), 'theirs');
        });

        afterEach(async () => {
            await rm(other, { recursive: true, force: true });
        });

        /* Makes a folder of the project, or a link under that name that leads out to the other one, on both sides. */
        async function lead(name: string, out: boolean): Promise<void> {
            await rm(join(machineFolder, name), { recursive: true, force: true });
            if (out) {
                await symlink(join(other, 'src'), join(machineFolder, name), 'junction');
                if (guest.exists(`${shown}/${name}`)) {
                    await guest.deleteTree(`${shown}/${name}`);
                }
                guest.link(`${shown}/${name}`, '/elsewhere/src');
            } else {
                await mkdir(join(machineFolder, name));
                await writeFile(join(machineFolder, name, 'a.ts'), 'ours');
                guest.seed({ [`${shown}/${name}/a.ts`]: 'ours' });
            }
        }

        /* Has a rename ask the edits of a server, and answers with them while it runs. */
        async function editing(work: (file: Parameters<FsDeps['language']['renameFiles']>[5]) => Promise<void>, projectId = 'app'): Promise<void> {
            setUp(
                true,
                {
                    ...NO_LANGUAGE_SERVERS,
                    renameFiles: async (_client, _projectId, _from, _to, _edits, file) => {
                        await work(file);

                        return [];
                    }
                },
                [machineFolder, other],
                [shown, dirname(INSIDE)]
            );
            await writeFile(join(machineFolder, 'old.ts'), 'here');
            await ask('fs.rename', { path: join(machineFolder, 'old.ts'), to: join(machineFolder, 'new.ts'), projectId });
        }

        const steps = (name: string) => {
            const path = (file: string): string => join(machineFolder, name, file);

            return [
                ['write', (file) => file.write(path('a.ts'), 'mine')],
                ['create', (file) => file.create(path('new.ts'), 'mine')],
                ['rename into it', (file) => file.rename(join(machineFolder, 'plain', 'a.ts'), path('b.ts'), false)],
                ['rename out of it', (file) => file.rename(path('a.ts'), join(machineFolder, 'plain', 'b.ts'), false)],
                ['delete', (file) => file.delete(path('a.ts'))]
            ] as [string, (file: Parameters<FsDeps['language']['renameFiles']>[5]) => Promise<void>][];
        };

        test.each(['before it was judged', 'after it was judged'])('never reaches another project through a link made %s', async (when) => {
            const refusals: (string | null)[] = [];
            const failed: string[] = [];

            await editing(async (file) => {
                await lead('plain', false);
                await lead('linked', when === 'before it was judged');
                refusals.push(await file.refusal([join(machineFolder, 'plain', 'a.ts'), join(machineFolder, 'linked', 'a.ts')]));
                await lead('linked', true);
                for (const [name, step] of steps('linked')) {
                    await step(file).catch(() => failed.push(name));
                }
            });

            expect(refusals).toEqual([when === 'before it was judged' ? expect.stringContaining('outside') : null]);
            expect(failed).toEqual(steps('linked').map(([name]) => name));
            expect(await readFile(join(other, 'src', 'a.ts'), 'utf8')).toBe('theirs');
            expect(await Bun.file(join(other, 'src', 'new.ts')).exists()).toBe(false);
            expect(await Bun.file(join(other, 'src', 'b.ts')).exists()).toBe(false);
            expect(guest.text(`${shown}/plain/a.ts`)).toBe('ours');
        });

        test('goes where a link leads inside the project, in the folder this machine has', async () => {
            const refusals: (string | null)[] = [];

            await editing(async (file) => {
                await lead('plain', false);
                guest.link(`${shown}/again`, `${shown}/plain`);
                refusals.push(await file.refusal([join(machineFolder, 'again', 'a.ts')]));
                for (const [name, step] of steps('again')) {
                    if (name === 'write' || name === 'create') {
                        await step(file);
                    }
                }
            });

            expect(refusals).toEqual([null]);
            expect(guest.text(`${shown}/plain/a.ts`)).toBe('mine');
            expect(guest.text(`${shown}/plain/new.ts`)).toBe('mine');
        });

        test('is of a project the client has open, and says why while its environment cannot be asked', async () => {
            const heard: unknown[] = [];
            const ofPlain = (file: Parameters<FsDeps['language']['renameFiles']>[5]): Promise<void> =>
                file.refusal([join(machineFolder, 'plain', 'a.ts')]).then(
                    (refusal) => void heard.push(refusal),
                    (error: unknown) => void heard.push(error)
                );

            await editing(async (file) => {
                refusal = 'the box is stopped';
                await ofPlain(file);
            });
            await editing(async (file) => {
                guest.seed({ [`${shown}/plain/a.ts`]: 'ours' }).refuse(`${shown}/plain/a.ts`, 'ended');
                await ofPlain(file);
            });
            await editing(async (file) => {
                holders = [];
                await ofPlain(file);
            });

            expect(heard).toMatchObject([{ code: 'environment-not-ready' }, { code: 'ended' }, { code: 'not-held' }]);
        });
    });

    describe('a request that carries out an edit of a server inside', () => {
        // Another project the same client has open, on the machine alone.
        let other: string;
        const shown = '/workspaces/app';
        const here = (path: string): string => join(machineFolder, path);

        beforeEach(async () => {
            other = `${machineFolder}-other`;
            await mkdir(other);
            await writeFile(join(other, 'a.ts'), 'theirs');
            setUp(true, NO_LANGUAGE_SERVERS, [machineFolder, other], [shown, dirname(INSIDE)]);
            guest.seed({ [`${shown}/src/a.ts`]: 'ours', [`${shown}/src/b.ts`]: 'b' });
            await mkdir(here('src'));
            await writeFile(here('src/a.ts'), 'ours');
            // A process inside put a link in the project, which the machine would follow to the other one.
            await symlink(other, here('led'), 'junction');
            guest.link(`${shown}/led`, '/elsewhere');
        });

        afterEach(async () => {
            await rm(other, { recursive: true, force: true });
        });

        const mtimeOf = async (path: string): Promise<number> => Math.round((await stat(path)).mtimeMs);
        const save = async (path: string, text: string, edit: { editOf?: string }, meanwhile = async (): Promise<void> => {}): Promise<ServerFrame> => {
            const expectedMtime = await mtimeOf(path);
            const started = (await ask('fs.writeStart', { path, size: text.length, expectedMtime, ...edit })) as { ok: boolean; result: { uploadId: string } };

            if (!started.ok) {
                return started as unknown as ServerFrame;
            }
            const { uploadId } = started.result;

            await ask('fs.writePiece', { uploadId, offset: 0, data: Buffer.from(text).toString('base64') });
            await meanwhile();

            return await ask('fs.writeCommit', { uploadId });
        };

        test('never reaches another project through a link, also one that comes between the start of an upload and its end', async () => {
            const path = here('led/a.ts');
            const expectedMtime = await mtimeOf(path);
            const edit = { projectId: 'app', edits: false, editOf: 'app' };
            const refused = [
                await ask('fs.read', { path, editOf: 'app' }),
                await ask('fs.write', { path, text: 'mine', expectedMtime, editOf: 'app' }),
                await save(path, 'mine', { editOf: 'app' }),
                await ask('bytes.read', { resource: { kind: 'file', path, editOf: 'app' }, offset: 0, length: 4 }),
                await ask('fs.create', { path: here('led/new.ts'), kind: 'file', text: 'mine', ...edit }),
                await ask('fs.create', { path, kind: 'file', text: 'mine', overwrite: true, ...edit }),
                await ask('fs.rename', { path: here('src/a.ts'), to: here('led/b.ts'), ...edit }),
                await ask('fs.rename', { path, to: here('src/c.ts'), ...edit }),
                await ask('fs.delete', { path, ...edit }),
                await save(here('src/a.ts'), 'mine', { editOf: 'app' }, async () => {
                    await rm(here('src'), { recursive: true });
                    await symlink(other, here('src'), 'junction');
                    await guest.deleteTree(`${shown}/src`);
                    guest.link(`${shown}/src`, '/elsewhere');
                })
            ];

            // Never `stale`, which would say the other file was looked at.
            expect(refused.map((frame) => (frame as { error?: { code: string } }).error?.code)).toEqual(refused.map(() => 'outside-project'));
            expect(await readdir(other)).toEqual(['a.ts']);
            expect(await readFile(join(other, 'a.ts'), 'utf8')).toBe('theirs');
            // The person's own save goes by the path, as it does for every file of a folder this machine has.
            expect(await ask('fs.write', { path, text: 'typed', expectedMtime })).toMatchObject({ ok: true });
            expect(await readFile(join(other, 'a.ts'), 'utf8')).toBe('typed');
        });

        test("goes through the project's files inside, and is refused while the environment is stopped, which no own save is", async () => {
            const path = here('src/a.ts');
            const read = (await ask('fs.read', { path, editOf: 'app' })) as { result: { text: string; mtime: number } };

            expect(read.result.text).toBe('ours');
            expect(await ask('fs.write', { path, text: 'mine', expectedMtime: read.result.mtime, editOf: 'app' })).toMatchObject({ ok: true });
            const edit = { projectId: 'app', edits: false, editOf: 'app' };

            expect(await ask('bytes.read', { resource: { kind: 'file', path, editOf: 'app' }, offset: 0, length: 4 })).toMatchObject({
                ok: true,
                result: { data: Buffer.from('mine').toString('base64') }
            });
            expect(await ask('fs.create', { path: here('src/new.ts'), kind: 'file', text: 'n', ...edit })).toMatchObject({ ok: true });
            expect(await ask('fs.rename', { path: here('src/b.ts'), to: here('src/c.ts'), ...edit })).toMatchObject({ ok: true });
            expect([guest.text(`${shown}/src/a.ts`), guest.text(`${shown}/src/new.ts`), guest.text(`${shown}/src/c.ts`)]).toEqual(['mine', 'n', 'b']);

            refusal = 'the box is stopped';
            const stopped = { ok: false, error: { code: 'environment-not-ready' } };
            const expectedMtime = await mtimeOf(path);

            expect(await ask('fs.write', { path, text: 'again', expectedMtime, editOf: 'app' })).toMatchObject(stopped);
            expect(await save(path, 'again', { editOf: 'app' })).toMatchObject(stopped);
            expect(await ask('fs.delete', { path, ...edit })).toMatchObject(stopped);
            expect(await ask('fs.rename', { path, to: here('src/moved.ts'), ...edit })).toMatchObject(stopped);
            // A person's own move that brings no edits, as a console that goes to another connection.
            expect(await ask('fs.rename', { path, to: here('src/moved.ts'), projectId: 'app', edits: false })).toMatchObject({ ok: true });
            expect(await ask('fs.rename', { path: here('src/moved.ts'), to: path, projectId: 'app', edits: false })).toMatchObject({ ok: true });
            expect(await ask('fs.write', { path, text: 'typed', expectedMtime })).toMatchObject({ ok: true });
            expect(await save(path, 'typed in pieces', {})).toMatchObject({ ok: true });
            expect(await readFile(path, 'utf8')).toBe('typed in pieces');
        });

        test.skipIf(process.platform === 'win32').each([0.3, 0.7])(
            'saves a file at the time the other side read it at, also %s ms into a millisecond',
            async (fraction) => {
                const folder = await realpath(machineFolder);
                const path = join(folder, 'timed.ts');
                const age = async (): Promise<void> => await utimes(path, 1_000, (1_000_000 + fraction) / 1_000);
                const readAt = async (edit: { editOf?: string }): Promise<number> =>
                    ((await ask('fs.read', { path, ...edit })) as { result: { mtime: number } }).result.mtime;

                setUp(true, NO_LANGUAGE_SERVERS, [folder]);
                setUpMount([{ host: folder, inside: folder }]);
                disk = Object.create(hostFs, { place: { value: { kind: 'environment', id: 'box', life: 1 } } }) as ProjectFs;
                await writeFile(path, 'read here');
                await age();
                expect((await stat(path)).mtimeMs % 1).toBeCloseTo(fraction, 3);

                const here = await readAt({});

                expect(await ask('fs.write', { path, text: 'an edit', expectedMtime: here, editOf: 'app' })).toMatchObject({ ok: true });
                await age();

                const there = await readAt({ editOf: 'app' });

                expect(there).toBe(here);
                expect(await ask('fs.write', { path, text: 'typed', expectedMtime: there })).toMatchObject({ ok: true });
                expect(await readFile(path, 'utf8')).toBe('typed');
            }
        );

        test('needs the project of the edit to be open in the client', async () => {
            holders = [];

            expect(await ask('fs.read', { path: here('src/a.ts'), editOf: 'app' })).toMatchObject({ ok: false, error: { code: 'not-held' } });
        });

        test("reaches the project's worktrees on this machine that the environment shows, and no other folder beside them", async () => {
            const tree = here('trees/mine');
            const edit = { projectId: 'app', edits: false, editOf: 'app' };

            guest = makeGuest(true).seed({
                [`${shown}/trees/mine/a.ts`]: 'a',
                [`${shown}/trees/other/a.ts`]: 'a',
                [`${shown}/src/a.ts`]: 'ours',
                '/elsewhere/a.ts': 'of another project'
            });
            guest.link(`${shown}/trees/swapped`, '/elsewhere');
            setUpMount([
                { host: join(other, 'shown'), inside: `${shown}/trees` },
                { host: here('src'), inside: `${shown}/src` }
            ]);
            const theirs = (name: string): string => join(other, 'shown', name);

            expect(tree).not.toBe(theirs('mine'));
            expect(await ask('fs.create', { path: join(theirs('mine'), 'b.ts'), kind: 'file', ...edit })).toMatchObject({ ok: false });
            worktrees = [theirs('mine'), theirs('other'), theirs('swapped'), join(other, 'not-shown')];
            expect(await ask('fs.create', { path: join(theirs('mine'), 'b.ts'), kind: 'file', within: theirs('mine'), ...edit })).toMatchObject({ ok: true });
            expect(await ask('fs.create', { path: join(theirs('swapped'), 'b.ts'), kind: 'file', ...edit })).toMatchObject({ ok: false });
            expect(await ask('fs.create', { path: join(theirs('beside'), 'b.ts'), kind: 'file', ...edit })).toMatchObject({ ok: false });
            expect(await ask('fs.delete', { path: theirs('mine'), ...edit })).toMatchObject({ ok: false });
            expect(await ask('fs.rename', { path: theirs('mine'), to: join(theirs('other'), 'moved'), ...edit })).toMatchObject({ ok: false });
            expect(guest.exists(`${shown}/trees/mine/b.ts`)).toBe(true);
            expect(guest.exists('/elsewhere/b.ts')).toBe(false);
        });
    });

    test('asks no language server about a create, a move or a delete it refuses, so none edits a file first', async () => {
        const asked: string[] = [];
        const never = (what: string) => async (): Promise<string[]> => {
            asked.push(what);

            return [];
        };
        setUp(true, { saved: async () => undefined, createFiles: never('create'), renameFiles: never('rename'), deleteFiles: never('delete') });
        const projectId = 'app';

        expect(await ask('fs.create', { path: at('README.md'), kind: 'file', text: 'x', projectId })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await ask('fs.create', { path: OUTSIDE, kind: 'file', text: 'x', projectId })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.rename', { path: at('src/main.ts'), to: at('README.md'), projectId })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await ask('fs.rename', { path: at('gone.ts'), to: at('new.ts'), projectId })).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(await ask('fs.delete', { path: at('gone.ts'), projectId })).toMatchObject({ ok: false, error: { code: 'not-found' } });
        refusal = 'the box is stopped';
        expect(await ask('fs.delete', { path: at('README.md'), projectId })).toMatchObject({ ok: false, error: { code: 'environment-not-ready' } });
        expect(asked).toEqual([]);
    });
});
