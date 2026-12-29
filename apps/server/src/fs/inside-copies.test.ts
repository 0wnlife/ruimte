import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_LIST_ENTRIES } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { INSIDE_COPY_KEEP_MS, InsideCopies } from './inside-copies.ts';

const FOLDER = '/workspaces/app';
const NOW = Date.UTC(2026, 11, 1, 12);

let temp: string;
let now: number;

beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ruimte-inside-copies-'));
    now = NOW;
});

afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
});

function copies(): InsideCopies {
    return new InsideCopies({ temp, now: () => now });
}

describe('copies of files inside an environment on the machine', () => {
    test('a file is copied once while it is unchanged, and again once it changed', async () => {
        const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/notes.md`]: 'first' });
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
        const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed(files);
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
        for (const hostile of ['../../escaped.sh', '..', '.', '', '..\\escaped.sh', 'a/b', 'a\0b']) {
            const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/docs/a.md`]: 'a' });
            const [entry] = await fs.list(`${FOLDER}/docs`);

            fs.list = async () => [{ ...entry!, name: hostile }];
            await expect(copies().copy(fs, `${FOLDER}/docs`)).rejects.toMatchObject({ code: 'copy-refused' });
            expect(await readdir(temp)).toEqual([]);
        }
        const named = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/..\\escaped.sh`]: 'a' });

        await expect(copies().copy(named, `${FOLDER}/..\\escaped.sh`)).rejects.toMatchObject({ code: 'copy-refused' });
        expect(await readdir(temp)).toEqual([]);
    });

    test('a file that hands over more than its size is refused', async () => {
        const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/a.md`]: 'a' });

        fs.read = async () => new Uint8Array(1024);
        await expect(copies().copy(fs, `${FOLDER}/a.md`)).rejects.toMatchObject({ code: 'copy-refused' });
    });

    test('a folder whose list may have been cut short is refused rather than copied in part', async () => {
        const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/docs/a.md`]: 'a' });
        const [entry] = await fs.list(`${FOLDER}/docs`);

        fs.list = async () => Array.from({ length: MAX_LIST_ENTRIES }, (_, i) => ({ ...entry!, kind: 'symlink' as const, name: `${i}` }));
        await expect(copies().copy(fs, `${FOLDER}/docs`)).rejects.toMatchObject({ code: 'copy-refused' });
    });

    test('the same path in another environment is another file', async () => {
        const one = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/notes.md`]: 'one' });
        const two = new FakeProjectFs({ key: 'ext/box/two' }).seed({ [`${FOLDER}/notes.md`]: 'two' });
        const kept = copies();

        expect(await readFile(await kept.copy(one, `${FOLDER}/notes.md`), 'utf8')).toBe('one');
        expect(await readFile(await kept.copy(two, `${FOLDER}/notes.md`), 'utf8')).toBe('two');
    });

    test('a copy past a day goes at the next copy, also one an earlier run left, and a recent one stays', async () => {
        const fs = new FakeProjectFs({ key: 'ext/box/one' }).seed({ [`${FOLDER}/a.md`]: 'a', [`${FOLDER}/b.md`]: 'b' });
        const left = join(temp, 'ruimte-inside-left');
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
});
