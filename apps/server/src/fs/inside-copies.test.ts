import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ANSWER_TIMEOUT_MS } from '@ruimte/contracts';
import { devicePrefixOf } from '../disk/copy-out.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { INSIDE_COPY_KEEP_MS, INSIDE_COPY_MAX_BYTES, INSIDE_COPY_SAFE_MS, InsideCopies } from './inside-copies.ts';

const FOLDER = '/workspaces/app';
const HOME = '/ruimte-home';
const DEVICE_PREFIX = devicePrefixOf(HOME);
const NOW = Date.UTC(2026, 11, 1, 12);

let temp: string;
let now: number;

beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ruimte-inside-copies-'));
    now = NOW;
});

afterEach(async () => {
    jest.useRealTimers();
    await rm(temp, { recursive: true, force: true });
});

function copies(maxTotalBytes?: number): InsideCopies {
    return new InsideCopies({ home: HOME, temp, now: () => now, maxTotalBytes });
}

function folderOf(copy: string): string {
    return basename(dirname(copy));
}

/* The folders of the finished copies on the disk, and of no other. */
async function finished(): Promise<string[]> {
    return (await readdir(temp)).sort();
}

function inside(project: string, files: Record<string, string>): FakeProjectFs {
    return new FakeProjectFs({ place: { kind: 'environment', id: projectKey(project), life: 1 } }).seed(files);
}

/* Holds back every read until `open` is called, and counts the files that were read. */
function held(fs: FakeProjectFs): { open(): void; reads: string[] } {
    const read = fs.read.bind(fs);
    const gate = Promise.withResolvers<void>();
    const reads: string[] = [];

    fs.read = async (path, range) => {
        reads.push(path);
        await gate.promise;

        return await read(path, range);
    };

    return { open: gate.resolve, reads };
}

async function leftBehind(name: string, age: number, content = 'left'): Promise<void> {
    const folder = join(temp, name);
    const at = new Date(NOW - age);

    await mkdir(folder);
    await writeFile(join(folder, 'a.md'), content);
    await utimes(folder, at, at);
}

describe('copies of files inside an environment on the machine', () => {
    test('a file is copied once while it is unchanged, and again once it changed', async () => {
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({ [`${FOLDER}/notes.md`]: 'first' });
        const kept = copies();

        const first = await kept.copy(fs, `${FOLDER}/notes.md`);
        expect(await kept.copy(fs, `${FOLDER}/notes.md`)).toBe(first);
        expect(await readFile(first, 'utf8')).toBe('first');

        await fs.write(`${FOLDER}/notes.md`, new TextEncoder().encode('second'), { atomic: false });
        const second = await kept.copy(fs, `${FOLDER}/notes.md`);

        expect(second).not.toBe(first);
        expect(await readFile(second, 'utf8')).toBe('second');
        // The first may be on the clipboard, so it stays until it is old.
        expect(await readFile(first, 'utf8')).toBe('first');
    });

    test('a copy outlives the many made after it, and a day from when it was last handed out', async () => {
        const files = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`${FOLDER}/${i}.md`, `${i}`]));
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed(files);
        const kept = copies();
        const clipboard = await kept.copy(fs, `${FOLDER}/0.md`);

        now += INSIDE_COPY_KEEP_MS - 1000;
        expect(await kept.copy(fs, `${FOLDER}/0.md`)).toBe(clipboard);
        now += 2000;
        for (const path of Object.keys(files).slice(1)) {
            await kept.copy(fs, path);
        }

        expect(await readFile(clipboard, 'utf8')).toBe('0');
    });

    test('a name that would leave the copy is refused and nothing is written outside it', async () => {
        for (const hostile of ['../../escaped.sh', '..', '.', '', 'a/b', 'a\0b']) {
            const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({ [`${FOLDER}/docs/a.md`]: 'a' });

            fs.names = async () => [{ name: hostile, kind: 'file' }];
            await expect(copies().copy(fs, `${FOLDER}/docs`)).rejects.toMatchObject({ code: 'copy-refused' });
            expect(await readdir(temp)).toEqual([]);
        }
    });

    test('a file that hands over more than its size is refused', async () => {
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({ [`${FOLDER}/a.md`]: 'a' });

        fs.read = async () => new Uint8Array(1024);
        await expect(copies().copy(fs, `${FOLDER}/a.md`)).rejects.toMatchObject({ code: 'copy-refused' });
    });

    test('a folder that a list would cut short is copied whole', async () => {
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({ [`${FOLDER}/docs/a.md`]: 'a' });

        fs.list = async () => ({ entries: [], truncated: true });
        const copied = await copies().copy(fs, `${FOLDER}/docs`);

        expect(await readdir(copied)).toEqual(['a.md']);
    });

    test('the same path in another environment is another file', async () => {
        const one = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({ [`${FOLDER}/notes.md`]: 'one' });
        const two = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('two'), life: 1 } }).seed({ [`${FOLDER}/notes.md`]: 'two' });
        const kept = copies();

        expect(await readFile(await kept.copy(one, `${FOLDER}/notes.md`), 'utf8')).toBe('one');
        expect(await readFile(await kept.copy(two, `${FOLDER}/notes.md`), 'utf8')).toBe('two');
    });

    test('a copy past a day goes at the next copy, also one an earlier run left, and a recent one stays', async () => {
        const fs = new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }).seed({
            [`${FOLDER}/a.md`]: 'a',
            [`${FOLDER}/b.md`]: 'b'
        });
        const left = join(temp, 'ruimte-inside-copy-left');
        const stranger = join(temp, 'someone-else');
        await mkdir(left);
        await mkdir(stranger);
        const old = (NOW - INSIDE_COPY_KEEP_MS - 1000) / 1000;
        await utimes(left, old, old);
        await utimes(stranger, old, old);
        const kept = copies();

        const a = await kept.copy(fs, `${FOLDER}/a.md`);
        expect((await readdir(temp)).sort()).toEqual([dirname(a).slice(temp.length + 1), 'someone-else'].sort());

        now += INSIDE_COPY_KEEP_MS + 1;
        const b = await kept.copy(fs, `${FOLDER}/b.md`);
        expect((await readdir(temp)).sort()).toEqual([dirname(b).slice(temp.length + 1), 'someone-else'].sort());
    });

    test('all copies together stay under a limit: the ones longest out of use make room for a new one', async () => {
        await leftBehind('ruimte-inside-copy-earlier-run', INSIDE_COPY_SAFE_MS + 1000, '12345');
        const fs = inside('one', { [`${FOLDER}/a.md`]: '12345', [`${FOLDER}/b.md`]: '12345', [`${FOLDER}/large.md`]: '123456789012' });
        const kept = copies(12);

        const a = await kept.copy(fs, `${FOLDER}/a.md`);
        expect(await readdir(temp)).toHaveLength(2);

        now += 1000;
        const b = await kept.copy(fs, `${FOLDER}/b.md`);
        expect(await finished()).toEqual([a, b].map(folderOf).sort());

        now += INSIDE_COPY_SAFE_MS + 1000;
        const large = await kept.copy(fs, `${FOLDER}/large.md`);
        expect(await finished()).toEqual([folderOf(large)]);
    });

    test('a copy handed out a moment ago never makes room: the new one is refused with a reason', async () => {
        const fs = inside('one', { [`${FOLDER}/a.md`]: '12345', [`${FOLDER}/b.md`]: '12345', [`${FOLDER}/c.md`]: '12345' });
        const kept = copies(12);
        const a = await kept.copy(fs, `${FOLDER}/a.md`);
        const b = await kept.copy(fs, `${FOLDER}/b.md`);

        await expect(kept.copy(fs, `${FOLDER}/c.md`)).rejects.toMatchObject({ code: 'copy-refused', message: expect.stringContaining('no room for another') });
        expect(await kept.copy(fs, `${FOLDER}/a.md`)).toBe(a);
        expect(await kept.copy(fs, `${FOLDER}/b.md`)).toBe(b);

        // Asked for again just now, so only the other one goes.
        now += INSIDE_COPY_SAFE_MS;
        await kept.copy(fs, `${FOLDER}/a.md`);
        const c = await kept.copy(fs, `${FOLDER}/c.md`);
        expect(await finished()).toEqual([a, c].map(folderOf).sort());
    });

    test('copies made side by side share the limit while they are made, files and folders alike', async () => {
        const names = ['a', 'b', 'c', 'd', 'e'];
        const fs = inside(
            'one',
            Object.fromEntries(
                names.flatMap((name) => [
                    [`${FOLDER}/${name}.md`, '12345'],
                    [`${FOLDER}/${name}/x.md`, '12345']
                ])
            )
        );
        const reading = held(fs);
        const kept = copies(12);

        for (const paths of [names.map((name) => `${FOLDER}/${name}.md`), names.map((name) => `${FOLDER}/${name}`)]) {
            const all = Promise.allSettled(paths.map((path) => kept.copy(fs, path)));

            reading.open();
            const settled = await all;

            expect(settled.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
            expect(reading.reads).toHaveLength(2);
            expect(await finished()).toHaveLength(2);
            reading.reads.length = 0;
            now += INSIDE_COPY_SAFE_MS + 1;
        }
    });

    test('what a failed copy claimed is free again', async () => {
        const fs = inside('one', { [`${FOLDER}/a.md`]: '1234567890', [`${FOLDER}/b.md`]: '1234567890' });
        const read = fs.read.bind(fs);
        const kept = copies(12);

        fs.read = async () => new Uint8Array();
        await expect(kept.copy(fs, `${FOLDER}/a.md`)).rejects.toMatchObject({ code: 'copy-refused' });
        fs.read = read;

        expect(await readFile(await kept.copy(fs, `${FOLDER}/b.md`), 'utf8')).toBe('1234567890');
    });

    test('a client only ever lowers what one copy may weigh', async () => {
        const fs = inside('one', { [`${FOLDER}/a.md`]: 'a' });
        const reading = held(fs);
        const stat = fs.stat.bind(fs);

        fs.stat = async (path) => ({ ...(await stat(path)), size: INSIDE_COPY_MAX_BYTES + 1 });
        await expect(copies().copy(fs, `${FOLDER}/a.md`, { maxBytes: 1e12 })).rejects.toMatchObject({ code: 'copy-refused' });
        expect(reading.reads).toEqual([]);
    });

    test('a sweep takes what is past its day, also a copy left unfinished and one of a file an agent handed a tool or a device', async () => {
        const old = INSIDE_COPY_KEEP_MS + 1000;
        await leftBehind('ruimte-inside-copy-old', old);
        await leftBehind('ruimte-inside-copying-old', old);
        await leftBehind('ruimte-agent-file-old', old);
        await leftBehind(`${DEVICE_PREFIX}old`, old);
        // Another daemon on this machine may have a device that still reads it.
        await leftBehind(`${devicePrefixOf('/other-home')}shown`, old);
        await leftBehind('ruimte-agent-file-open', 1000);
        await leftBehind('ruimte-inside-copy-recent', 1000);
        await leftBehind('someone-else', old);

        expect(await copies().sweep()).toEqual({ files: 4, bytes: 16 });
        expect((await readdir(temp)).sort()).toEqual([
            'ruimte-agent-file-open',
            `${devicePrefixOf('/other-home')}shown`,
            'ruimte-inside-copy-recent',
            'someone-else'
        ]);
    });

    test('a sweep leaves a copy a device still reads, however old, until it is let go', async () => {
        await leftBehind(`${DEVICE_PREFIX}shown`, INSIDE_COPY_KEEP_MS);
        const kept = copies();
        const letGo = kept.hold(join(temp, `${DEVICE_PREFIX}shown`));

        expect((await kept.sweep()).files).toBe(0);
        letGo();
        expect((await kept.sweep()).files).toBe(1);
    });

    test('the copies of a project go once it left its environment, those of another stay', async () => {
        const kept = copies();
        await kept.copy(inside('one', { [`${FOLDER}/a.md`]: 'one' }), `${FOLDER}/a.md`);
        const other = await kept.copy(inside('two', { [`${FOLDER}/a.md`]: 'two' }), `${FOLDER}/a.md`);

        // As a daemon started since would, from the names of the folders alone.
        await copies().forget(projectKey('one'));

        expect(await readdir(temp)).toEqual([dirname(other).slice(temp.length + 1)]);
    });

    test('it hears itself which project left its environment', async () => {
        const kept = copies();
        const heard: ((key: PlaceKey) => void)[] = [];
        const forgotten: PlaceKey[] = [];
        kept.forget = async (key) => void forgotten.push(key);
        kept.follow({ holds: (key) => key === projectKey('one'), onMove: (listener) => (heard.push(listener), () => undefined) });

        heard.forEach((listener) => {
            listener(projectKey('one'));
            listener(projectKey('two'));
        });

        expect(forgotten).toEqual([projectKey('two')]);
    });

    test('two requests for one file share a copy', async () => {
        const fs = inside('one', { [`${FOLDER}/a.md`]: 'a' });
        const reading = held(fs);
        const kept = copies();
        const both = Promise.all([kept.copy(fs, `${FOLDER}/a.md`), kept.copy(fs, `${FOLDER}/a.md`)]);

        reading.open();
        const [first, second] = await both;

        expect(second).toBe(first);
        expect(reading.reads).toHaveLength(1);
    });

    test('a copy that takes longer than a client waits says so, goes on, and is there for the next request, of a folder too', async () => {
        const fs = inside('one', { [`${FOLDER}/docs/a.md`]: 'a' });
        const reading = held(fs);
        const kept = copies();
        const reading1 = Promise.withResolvers<void>();
        const read = fs.read;

        fs.read = async (path, range) => {
            reading1.resolve();

            return await read(path, range);
        };
        jest.useFakeTimers();
        const late = kept.copy(fs, `${FOLDER}/docs`);
        const refused = expect(late).rejects.toMatchObject({ code: 'copy-running' });
        await reading1.promise;
        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS);
        await refused;
        jest.useRealTimers();

        const again = kept.copy(fs, `${FOLDER}/docs`);
        reading.open();
        const copy = await again;

        expect(await readdir(copy)).toEqual(['a.md']);
        // One more time for whoever asked too early, and from then on a folder is copied again.
        expect(await kept.copy(fs, `${FOLDER}/docs`)).toBe(copy);
        expect(await kept.copy(fs, `${FOLDER}/docs`)).not.toBe(copy);
    });

    test('a file larger than the asker has use for is refused before it is read', async () => {
        const fs = inside('one', { [`${FOLDER}/a.md`]: '12345' });
        const reading = held(fs);

        await expect(copies().copy(fs, `${FOLDER}/a.md`, { maxBytes: 4 })).rejects.toMatchObject({ code: 'copy-refused' });
        expect(reading.reads).toEqual([]);
        expect(await readdir(temp)).toEqual([]);
    });
});
