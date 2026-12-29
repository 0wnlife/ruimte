import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { INSIDE_TRASH_RETENTION_MS, insideTrashOf, moveToInsideTrash, sweepInsideTrash } from './inside-trash.ts';
import type { FsStat } from './project-fs.ts';

const ROOT = '/workspaces/app';
const TRASH = `${ROOT}/.ruimte/private/trash`;
const NOW = Date.UTC(2026, 0, 31, 12);

/* A guest where one path is a link, which the fake has no kind for. */
class LinkedFs extends FakeProjectFs {
    link = '';

    override async lstat(path: string): Promise<FsStat> {
        const stat = await super.lstat(path);

        return path === this.link ? { ...stat, kind: 'symlink' } : stat;
    }
}

let fs: LinkedFs;

async function namesInTrash(): Promise<string[]> {
    return (await fs.list(TRASH, { depth: 2 })).entries.filter(({ kind }) => kind === 'file').map(({ name }) => name);
}

beforeEach(() => {
    fs = new LinkedFs().seed({ [`${ROOT}/a.txt`]: 'one', [`${ROOT}/docs/a.txt`]: 'two' });
});

describe('the trash of a root inside an environment', () => {
    test('keeps two entries of one name apart', async () => {
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW);
        await moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW);

        expect(insideTrashOf(ROOT)).toBe(TRASH);
        expect(fs.exists(`${ROOT}/a.txt`)).toBe(false);
        expect(await namesInTrash()).toEqual(['a.txt', 'a.txt']);
    });

    test('lets go of an entry once its time is up, and of nothing it did not put there', async () => {
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW - INSIDE_TRASH_RETENTION_MS);
        await moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW - INSIDE_TRASH_RETENTION_MS + 1);
        fs.seed({ [`${TRASH}/2001-notes/mine.txt`]: 'kept' });

        await sweepInsideTrash(fs, ROOT, NOW);

        expect((await namesInTrash()).sort()).toEqual(['a.txt', 'mine.txt']);
    });

    test('sweeps nothing and makes nothing where there is no trash', async () => {
        await sweepInsideTrash(fs, ROOT, NOW);

        expect(fs.exists(`${ROOT}/.ruimte`)).toBe(false);
    });

    test('moves nothing through a link and sweeps nothing behind one', async () => {
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW - INSIDE_TRASH_RETENTION_MS);
        fs.link = `${ROOT}/.ruimte/private`;

        await expect(moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW)).rejects.toMatchObject({ code: 'not-a-directory' });
        await sweepInsideTrash(fs, ROOT, NOW);

        expect(fs.exists(`${ROOT}/docs/a.txt`)).toBe(true);
        expect(await namesInTrash()).toEqual(['a.txt']);
    });
});
