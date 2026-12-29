import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { ServerFrame } from '@ruimte/contracts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { MachineHome } from '../disk/machine-home.ts';
import type { SpawnResult } from '../disk/project-fs.ts';
import { Dispatcher } from '../dispatcher.ts';
import { insideWorktreeRoot, LocationNotReady } from '../environments/location.ts';
import { handleFsFileRequest } from '../fs/file-route.ts';
import { InsideCopies } from '../fs/inside-copies.ts';
import { insidePlaces } from '../fs/inside-place.ts';
import { InsideWatcher } from '../fs/inside-watch.ts';
import { readServedFile } from '../fs/read.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs, type FakeSpawn } from '../testing/fake-project-fs.ts';
import { realTimers } from '../timers.ts';
import type { SessionEvent } from '../wire.ts';
import { bytesArea } from './bytes.ts';
import { fsArea, type FsDeps } from './fs.ts';
import { askOnce, byteSourcesWith, NO_LANGUAGE_SERVERS } from './test-helpers.ts';

const FOLDER = '/workspaces/app';
const LOCATION = { environment: 'ext/box', instance: 'one' };
const encoder = new TextEncoder();

function ran(stdout: string, code = 0): SpawnResult {
    return { code, stdout: encoder.encode(stdout), stderr: '' };
}

/* Git lists the files of the folder; ripgrep, when the test has it, names the ones that hold the query. */
function tools(guest: () => FakeProjectFs, ripgrep: boolean): FakeSpawn {
    return async (argv, options) => {
        const files = (await guest().list(options.cwd, { depth: 12 })).entries.filter((entry) => entry.kind === 'file' && !entry.path.includes('/.ruimte/'));
        const relative = files.map((entry) => entry.path.slice(options.cwd.length + 1));

        if (argv[0] === 'git' && argv[1] === 'ls-files') {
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

let guest: FakeProjectFs;
let dispatcher: Dispatcher;
let events: SessionEvent[];
let holders: string[];
let machineWatcher: FolderWatcher;
let machineFolder: string;

function setUp(ripgrep = true, language: FsDeps['language'] = NO_LANGUAGE_SERVERS): void {
    guest = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }), spawn: tools(() => guest, ripgrep) }).seed({
        [`${FOLDER}/README.md`]: '# App\nhello inside\n',
        [`${FOLDER}/src/main.ts`]: 'export const greeting = "hello";\n',
        [`${FOLDER}/logo.png`]: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
        [`${FOLDER}/.ruimte/project.json`]: '{}',
        '/etc/secret': 'not the project'
    });
    holders = ['client'];
    events = [];

    const inside = insidePlaces({
        locationOf: (projectId) => (projectId === 'inside' ? LOCATION : null),
        fsAt: () => guest,
        worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
        folderOf: async (projectId) => (projectId === 'inside' ? FOLDER : projectId === 'machine' ? machineFolder : null),
        holdersOf: () => holders
    });
    const insideWatcher = new InsideWatcher();
    const machineHome = new MachineHome(join(machineFolder, 'home'));

    insideWatcher.subscribe('client', (event) => events.push(event));
    machineWatcher = new FolderWatcher('linux', new FakeWatch(), 0);
    dispatcher = new Dispatcher();
    fsArea({
        watcher: machineWatcher,
        inside,
        insideWatcher,
        boundaryOf: async () => ({ folders: [machineFolder], worktreesOf: async () => [], worktreesRoot: join(machineFolder, 'worktrees') }),
        machineHome,
        language,
        copies: new InsideCopies({ temp: machineFolder }),
        timers: realTimers
    }).handlers?.(dispatcher);
    bytesArea({ sources: byteSourcesWith({ file: readServedFile }), machineHome, inside }).handlers?.(dispatcher);
}

function ask(type: string, payload: Record<string, unknown>): Promise<ServerFrame> {
    return askOnce(dispatcher, { id: 'client' }, type, { projectId: 'inside', ...payload });
}

beforeEach(async () => {
    machineFolder = await mkdtemp(join(tmpdir(), 'ruimte-fs-inside-'));
    setUp();
});

afterEach(async () => {
    await rm(machineFolder, { recursive: true, force: true });
});

describe('a project inside an environment', () => {
    test('lists its folder through the guest', async () => {
        const listed = await ask('fs.list', { path: FOLDER, depth: 2 });

        expect(listed).toMatchObject({ ok: true, result: { path: FOLDER, truncated: false } });
        const names = (listed as { result: { entries: { path: string }[] } }).result.entries.map((entry) => entry.path);
        expect(names).toEqual([`${FOLDER}/src`, `${FOLDER}/src/main.ts`, `${FOLDER}/logo.png`, `${FOLDER}/README.md`]);
    });

    test('reads text, and an image by its mime', async () => {
        expect(await ask('fs.read', { path: `${FOLDER}/README.md` })).toMatchObject({
            ok: true,
            result: { kind: 'text', text: '# App\nhello inside\n', language: 'markdown' }
        });
        expect(await ask('fs.read', { path: `${FOLDER}/logo.png` })).toMatchObject({ ok: true, result: { kind: 'binary', mime: 'image/png' } });
    });

    test('refuses a path outside the project, even one the guest could reach', async () => {
        expect(await ask('fs.read', { path: '/etc/secret' })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.list', { path: '/etc' })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('indexes the lines of a file inside, piece by piece', async () => {
        const asked = { path: `${FOLDER}/README.md`, offset: 0, mark: 0, stride: 1024 };
        const indexed = (await ask('fs.lineIndex', asked)) as { ok: boolean; result: { check: string } };

        expect(indexed).toMatchObject({ ok: true, result: { size: 19, next: 19, breaks: 2, offsets: [] } });
        expect(await ask('fs.lineIndex', { ...asked, offset: 19, check: indexed.result.check })).toMatchObject({ ok: true, result: { next: 19, breaks: 0 } });
        expect(await ask('fs.lineIndex', { ...asked, offset: 19, check: 'other' })).toMatchObject({ ok: false, error: { code: 'changed' } });
        expect(await ask('fs.lineIndex', { ...asked, path: '/etc/secret' })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('reads the bytes of a file inside in pieces of one version, within the folder the request names', async () => {
        const read = (path: string, extra: object = {}) => ask('fs.readBytes', { path, within: FOLDER, offset: 0, length: 4, ...extra });
        const first = (await read(`${FOLDER}/logo.png`)) as { ok: boolean; result: { data: string; version: string } };

        expect(first).toMatchObject({ ok: true, result: { mime: 'image/png', size: 12, offset: 0 } });
        expect([...Buffer.from(first.result.data, 'base64')]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(await read(`${FOLDER}/logo.png`, { offset: 4, version: first.result.version })).toMatchObject({ ok: true });
        expect(await read(`${FOLDER}/logo.png`, { version: 'other' })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(await read(`${FOLDER}/logo.png`, { offset: 13 })).toMatchObject({ ok: false, error: { code: 'bad-offset' } });
        expect(await read(`${FOLDER}/logo.png`, { within: `${FOLDER}/src` })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await read(`${FOLDER}/.ruimte/project.json`)).toMatchObject({ ok: false, error: { code: 'ruimte-state' } });
        expect(await read(`${FOLDER}/missing.png`)).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(await read('/etc/secret')).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('refuses what only works on the machine, and never does it to the same path there', async () => {
        const file = join(machineFolder, 'same.txt');
        await writeFile(file, 'the machine');

        expect(await ask('fs.findInFile', { path: file, query: 'machine', offset: 0, limit: 10 })).toMatchObject({ ok: false, error: { code: 'not-inside' } });
        expect(await ask('fs.writeBytesStart', { path: file, within: machineFolder, size: 1, replace: true })).toMatchObject({
            ok: false,
            error: { code: 'not-inside' }
        });
        expect(await readFile(file, 'utf8')).toBe('the machine');
    });

    test('refuses a client that does not hold the project', async () => {
        holders = [];
        expect(await ask('fs.read', { path: `${FOLDER}/README.md` })).toMatchObject({ ok: false, error: { code: 'not-held' } });
    });

    test('saves over text at the mtime it was read, and refuses a stale save', async () => {
        const read = (await ask('fs.read', { path: `${FOLDER}/README.md` })) as { result: { mtime: number } };

        expect(await ask('fs.write', { path: `${FOLDER}/README.md`, text: 'new', expectedMtime: read.result.mtime })).toMatchObject({ ok: true });
        expect(guest.text(`${FOLDER}/README.md`)).toBe('new');
        expect(await ask('fs.write', { path: `${FOLDER}/README.md`, text: 'again', expectedMtime: read.result.mtime })).toMatchObject({
            ok: false,
            error: { code: 'stale' }
        });
    });

    test("never writes Ruimte's own state", async () => {
        expect(await ask('fs.write', { path: `${FOLDER}/.ruimte/project.json`, text: '{"x":1}', expectedMtime: 0 })).toMatchObject({
            ok: false,
            error: { code: 'ruimte-state' }
        });
    });

    test('saves in pieces through the guest', async () => {
        const read = (await ask('fs.read', { path: `${FOLDER}/README.md` })) as { result: { mtime: number } };
        const text = 'piece by piece';
        const started = (await ask('fs.writeStart', { path: `${FOLDER}/README.md`, size: text.length, expectedMtime: read.result.mtime })) as {
            result: { uploadId: string };
        };
        const { uploadId } = started.result;

        expect(await askOnce(dispatcher, { id: 'client' }, 'fs.writePiece', { uploadId, offset: 0, data: Buffer.from(text).toString('base64') })).toMatchObject(
            {
                ok: true
            }
        );
        expect(await askOnce(dispatcher, { id: 'client' }, 'fs.writeCommit', { uploadId })).toMatchObject({ ok: true });
        expect(guest.text(`${FOLDER}/README.md`)).toBe(text);
    });

    test('creates, renames and deletes into its own trash inside', async () => {
        expect(await ask('fs.create', { path: `${FOLDER}/docs/new.md`, kind: 'file', text: 'made' })).toMatchObject({ ok: true, result: { size: 4 } });
        expect(guest.text(`${FOLDER}/docs/new.md`)).toBe('made');
        expect(await ask('fs.create', { path: `${FOLDER}/docs/new.md`, kind: 'file', text: 'again' })).toMatchObject({ ok: false, error: { code: 'exists' } });

        expect(await ask('fs.rename', { path: `${FOLDER}/docs/new.md`, to: `${FOLDER}/docs/moved.md` })).toMatchObject({ ok: true });
        expect(guest.exists(`${FOLDER}/docs/new.md`)).toBe(false);
        expect(guest.text(`${FOLDER}/docs/moved.md`)).toBe('made');
        expect(await ask('fs.rename', { path: `${FOLDER}/docs/moved.md`, to: `${FOLDER}/README.md` })).toMatchObject({ ok: false, error: { code: 'exists' } });

        expect(await ask('fs.delete', { path: `${FOLDER}/docs/moved.md` })).toMatchObject({ ok: true });
        expect(guest.exists(`${FOLDER}/docs/moved.md`)).toBe(false);
        const trashed = (await guest.list(`${FOLDER}/.ruimte/private/trash`, { depth: 2 })).entries.filter((entry) => entry.kind === 'file');
        expect(trashed.map((entry) => entry.name)).toEqual(['moved.md']);
        expect(guest.text(trashed[0]!.path)).toBe('made');
    });

    test('tells its language servers of a save, a create, a move and a delete by the project, their edits made inside', async () => {
        const heard: unknown[][] = [];
        setUp(true, {
            saved: async (path, text, projectId) => void heard.push(['saved', path, text, projectId]),
            createFiles: async (_client, projectId, path, directory, _edits, file) => {
                heard.push(['create', projectId, path, directory]);
                await file.move();
                return [];
            },
            renameFiles: async (_client, projectId, from, to, _edits, file) => {
                heard.push(['rename', projectId, from, to]);
                // A server's edit of an import, made in the guest before the move.
                await file.write(`${FOLDER}/src/main.ts`, 'import "./moved";\n');
                await file.move();
                return [`${FOLDER}/src/main.ts`];
            },
            deleteFiles: async (_client, projectId, path, _edits, file) => {
                heard.push(['delete', projectId, path]);
                await file.move();
                return [];
            }
        });
        const read = (await ask('fs.read', { path: `${FOLDER}/README.md` })) as { result: { mtime: number } };

        await ask('fs.write', { path: `${FOLDER}/README.md`, text: 'saved', expectedMtime: read.result.mtime });
        await ask('fs.create', { path: `${FOLDER}/docs/new.md`, kind: 'file', text: 'made' });
        expect(await ask('fs.rename', { path: `${FOLDER}/docs/new.md`, to: `${FOLDER}/docs/moved.md` })).toMatchObject({
            ok: true,
            result: { edited: [`${FOLDER}/src/main.ts`] }
        });
        await ask('fs.delete', { path: `${FOLDER}/docs/moved.md` });

        expect(heard).toEqual([
            ['saved', `${FOLDER}/README.md`, 'saved', 'inside'],
            ['create', 'inside', `${FOLDER}/docs/new.md`, false],
            ['rename', 'inside', `${FOLDER}/docs/new.md`, `${FOLDER}/docs/moved.md`],
            ['delete', 'inside', `${FOLDER}/docs/moved.md`]
        ]);
        expect(guest.text(`${FOLDER}/src/main.ts`)).toBe('import "./moved";\n');
        expect(guest.exists(`${FOLDER}/docs/moved.md`)).toBe(false);
    });

    test('asks no language server about a create, a move or a delete it refuses, so none edits a file first', async () => {
        const asked: string[] = [];
        const never = (what: string) => async (): Promise<string[]> => {
            asked.push(what);
            return [];
        };
        setUp(true, { saved: async () => undefined, createFiles: never('create'), renameFiles: never('rename'), deleteFiles: never('delete') });

        expect(await ask('fs.create', { path: `${FOLDER}/README.md`, kind: 'file', text: 'x' })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await ask('fs.create', { path: '/etc/new', kind: 'file', text: 'x' })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await ask('fs.rename', { path: `${FOLDER}/src/main.ts`, to: `${FOLDER}/README.md` })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await ask('fs.rename', { path: `${FOLDER}/gone.ts`, to: `${FOLDER}/new.ts` })).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(await ask('fs.delete', { path: `${FOLDER}/gone.ts` })).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(await ask('fs.delete', { path: FOLDER })).toMatchObject({ ok: false, error: { code: 'project-root' } });
        expect(asked).toEqual([]);
    });

    test('keeps what is deleted or replaced in a worktree root in the trash of that root', async () => {
        const worktree = `${insideWorktreeRoot(FOLDER)}/fix`;
        const trash = `${insideWorktreeRoot(FOLDER)}/.ruimte/private/trash`;
        guest.seed({ [`${worktree}/gone.txt`]: 'gone', [`${worktree}/old.txt`]: 'old', [`${worktree}/new.txt`]: 'new' });

        expect(await ask('fs.delete', { path: `${worktree}/gone.txt` })).toMatchObject({ ok: true });
        expect(await ask('fs.rename', { path: `${worktree}/new.txt`, to: `${worktree}/old.txt`, overwrite: true })).toMatchObject({ ok: true });

        const trashed = (await guest.list(trash, { depth: 2 })).entries.filter((entry) => entry.kind === 'file');
        expect(trashed.map((entry) => guest.text(entry.path)).sort()).toEqual(['gone', 'old']);
        expect(guest.exists(`${FOLDER}/.ruimte/private/trash`)).toBe(false);
    });

    test('keeps a list, a read, a save and a new file to the folder the request names', async () => {
        const within = `${FOLDER}/src`;
        const read = (await ask('fs.read', { path: `${FOLDER}/README.md` })) as { result: { mtime: number } };
        const refused = { ok: false, error: { code: 'outside-project' } };

        expect(await ask('fs.list', { path: FOLDER, within })).toMatchObject(refused);
        expect(await ask('fs.read', { path: `${FOLDER}/README.md`, within })).toMatchObject(refused);
        expect(await ask('fs.write', { path: `${FOLDER}/README.md`, text: 'x', expectedMtime: read.result.mtime, within })).toMatchObject(refused);
        expect(await ask('fs.create', { path: `${FOLDER}/new.md`, kind: 'file', within })).toMatchObject(refused);
        expect(await ask('fs.read', { path: '/etc/secret', within: '/etc' })).toMatchObject(refused);
        expect(await ask('fs.list', { path: within, within })).toMatchObject({ ok: true });
        expect(await ask('fs.read', { path: `${within}/main.ts`, within })).toMatchObject({ ok: true });
    });

    test('refuses a project this machine does not know, also for a path that is there on the machine', async () => {
        const file = join(machineFolder, 'notes.md');
        await writeFile(file, 'on the machine');

        expect(await ask('fs.read', { path: file, projectId: 'forgotten' })).toMatchObject({ ok: false, error: { code: 'project-not-found' } });
    });

    test('says that the guest failed, never that a file is binary or not there', async () => {
        const path = `${FOLDER}/README.md`;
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
            if (asked === path) {
                throw new ProjectFsError('ended', 'the file guest ended');
            }
            return looking(asked);
        };
        expect(await ask('fs.write', { path, text: 'new', expectedMtime: 0 })).toMatchObject(ended);
    });

    test('leaves no half file behind when a new file cannot be written whole', async () => {
        const writing = guest.write.bind(guest);
        guest.write = async (path, bytes, options) => {
            await writing(path, bytes.subarray(0, 1), options);
            throw new ProjectFsError('failed', 'the disk is full');
        };

        expect(await ask('fs.create', { path: `${FOLDER}/docs/new.md`, kind: 'file', text: 'made' })).toMatchObject({ ok: false, error: { code: 'failed' } });
        expect(await guest.names(`${FOLDER}/docs`)).toEqual([]);
    });

    test('never deletes the project folder itself', async () => {
        expect(await ask('fs.delete', { path: FOLDER })).toMatchObject({ ok: false, error: { code: 'project-root' } });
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

    test('locates a path an agent wrote, relative to its folder', async () => {
        expect(await ask('fs.locate', { cwd: FOLDER, path: 'src/main.ts' })).toMatchObject({ ok: true, result: { matches: [`${FOLDER}/src/main.ts`] } });
        expect(await ask('fs.locate', { cwd: FOLDER, path: 'main.ts' })).toMatchObject({ ok: true, result: { matches: [`${FOLDER}/src/main.ts`] } });
    });

    test('watches through the guest and names the project in each change', async () => {
        expect(await ask('fs.watch', { path: FOLDER })).toMatchObject({ ok: true });
        guest.touch(`${FOLDER}/src/main.ts`);

        expect(events).toEqual([
            { event: 'fs.changed', payload: { root: FOLDER, paths: [`${FOLDER}/src`], changedPaths: [`${FOLDER}/src/main.ts`], projectId: 'inside' } }
        ]);

        expect(await ask('fs.unwatch', { path: FOLDER })).toMatchObject({ ok: true });
        guest.touch(`${FOLDER}/README.md`);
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
        guest.touch(`${FOLDER}/src/main.ts`);

        expect(events).toHaveLength(1);
        expect(stopped).toEqual(['first']);
    });

    test('letting go of a watch inside never ends the one on the same path of the machine', async () => {
        const released = spyOn(machineWatcher, 'unwatch');

        // Nothing inside is watched, as after a restart of the instance.
        expect(await ask('fs.unwatch', { path: FOLDER })).toMatchObject({ ok: true });
        expect(await ask('fs.unwatch', { path: FOLDER, projectId: 'forgotten' })).toMatchObject({ ok: true });
        expect(released).not.toHaveBeenCalled();
        expect(await ask('fs.unwatch', { path: machineFolder, projectId: 'machine' })).toMatchObject({ ok: true });
        expect(released).toHaveBeenCalledTimes(1);
    });

    test('serves the bytes of a file through bytes.read', async () => {
        const piece = await askOnce(dispatcher, { id: 'client' }, 'bytes.read', {
            resource: { kind: 'file', path: `${FOLDER}/logo.png`, projectId: 'inside' },
            offset: 0,
            length: 4
        });

        expect(piece).toMatchObject({
            ok: true,
            result: { mime: 'image/png', size: 12, offset: 0, data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }
        });
    });

    test('serves a range of a file over GET /fs/file, and nothing outside the project', async () => {
        const inside = insidePlaces({
            locationOf: () => LOCATION,
            fsAt: () => guest,
            worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
            folderOf: async () => FOLDER,
            holdersOf: () => []
        });
        const options = { localSecret: 'secret', tickets: { ticketAccess: async () => null } };
        const get = (path: string, headers: Record<string, string> = {}): Promise<Response> => {
            const url = new URL(`http://127.0.0.1:4210/fs/file?projectId=inside&path=${encodeURIComponent(path)}`);

            return handleFsFileRequest(
                new Request(url, { headers: { authorization: 'Bearer secret', ...headers } }),
                url,
                '127.0.0.1',
                options,
                new MachineHome(join(machineFolder, 'home')),
                inside
            );
        };
        const ranged = await get(`${FOLDER}/logo.png`, { range: 'bytes=1-3' });

        expect(ranged.status).toBe(206);
        expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
        const whole = await get(`${FOLDER}/logo.png`);
        expect(whole.headers.get('content-type')).toBe('image/png');
        expect((await whole.arrayBuffer()).byteLength).toBe(12);
        expect((await get('/etc/secret')).status).toBe(403);
    });

    test('copies a file out to the machine for what reads only its disk, and a folder only when asked for a copy', async () => {
        const copied = await ask('fs.reveal', { path: `${FOLDER}/README.md`, copyOnly: true });
        const copy = (copied as { result: { copy: string } }).result.copy;

        expect(copy.startsWith(machineFolder)).toBe(true);
        expect(copy.endsWith('/README.md')).toBe(true);
        expect(await readFile(copy, 'utf8')).toBe('# App\nhello inside\n');
        expect(await ask('fs.reveal', { path: `${FOLDER}/README.md`, copyOnly: true })).toMatchObject({ ok: true, result: { copy } });

        const folder = await ask('fs.reveal', { path: `${FOLDER}/src`, copyOnly: true });
        expect(await readFile(join((folder as { result: { copy: string } }).result.copy, 'main.ts'), 'utf8')).toBe('export const greeting = "hello";\n');
        expect(await ask('fs.reveal', { path: `${FOLDER}/src` })).toMatchObject({ ok: false, error: { code: 'reveal-inside-folder' } });
    });

    test('copies out nothing outside the project or for a client that does not hold it', async () => {
        expect(await ask('fs.reveal', { path: '/etc/secret', copyOnly: true })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        holders = [];
        expect(await ask('fs.reveal', { path: `${FOLDER}/README.md`, copyOnly: true })).toMatchObject({ ok: false, error: { code: 'not-held' } });
    });

    test('completes a folder path among its folders inside, relative to the project, and nothing outside it', async () => {
        guest.seed({ [`${FOLDER}/packages/web/.ruimte/project.json`]: '{}', [`${FOLDER}/packages/api/index.ts`]: '' });

        expect(await ask('fs.browse', { partialPath: './packages/', cwd: FOLDER })).toMatchObject({
            ok: true,
            result: {
                parentPath: `${FOLDER}/packages`,
                exists: true,
                entries: [
                    { name: 'api', fullPath: `${FOLDER}/packages/api`, hasCanvas: false },
                    { name: 'web', fullPath: `${FOLDER}/packages/web`, hasCanvas: true }
                ]
            }
        });
        expect(await ask('fs.browse', { partialPath: `${FOLDER}/pa`, cwd: FOLDER })).toMatchObject({ ok: true, result: { entries: [{ name: 'packages' }] } });
        expect(await ask('fs.browse', { partialPath: '/etc/', cwd: FOLDER })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('a guest that is not ready refuses with the reason, and nothing reads the machine instead', async () => {
        const inside = insidePlaces({
            locationOf: () => LOCATION,
            worktreeRootOf: (_place, path) => insideWorktreeRoot(path),
            fsAt: () => {
                throw new LocationNotReady('the box is stopped');
            },
            folderOf: async () => FOLDER,
            holdersOf: () => ['client']
        });

        await expect(inside.placeOf('inside')).rejects.toMatchObject({ code: 'environment-not-ready', message: 'the box is stopped' });
    });
});

describe('a project on the machine', () => {
    test('keeps the machine path for a project that names no environment', async () => {
        await writeFile(join(machineFolder, 'notes.md'), 'on the machine');

        expect(await askOnce(dispatcher, { id: 'client' }, 'fs.read', { path: join(machineFolder, 'notes.md'), projectId: 'machine' })).toMatchObject({
            ok: true,
            result: { kind: 'text', text: 'on the machine' }
        });
        expect(guest.ran).toEqual([]);
    });
});
