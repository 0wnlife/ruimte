import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { INSIDE_TRASH_RETENTION_MS, insideTrashOf, moveToInsideTrash } from './inside-trash.ts';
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
    return (await fs.list(TRASH, { depth: 2 })).entries.filter(({ kind, name }) => kind === 'file' && name !== '.gitignore').map(({ name }) => name);
}

beforeEach(() => {
    fs = new LinkedFs().seed({ [`${ROOT}/a.txt`]: 'one', [`${ROOT}/docs/a.txt`]: 'two' });
});

describe('the trash of a root inside an environment', () => {
    test('keeps two entries of one name apart', async () => {
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW);
        await moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW);

        expect(insideTrashOf(fs, ROOT)).toBe(TRASH);
        expect(fs.exists(`${ROOT}/a.txt`)).toBe(false);
        expect(await namesInTrash()).toEqual(['a.txt', 'a.txt']);
    });

    test('lets go of an entry once its time is up, and of nothing it did not put there', async () => {
        fs.seed({ [`${ROOT}/b.txt`]: 'three', [`${TRASH}/2001-notes/mine.txt`]: 'kept' });
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW - INSIDE_TRASH_RETENTION_MS);
        await moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW - INSIDE_TRASH_RETENTION_MS + 1);

        await moveToInsideTrash(fs, ROOT, `${ROOT}/b.txt`, NOW);

        expect((await namesInTrash()).sort()).toEqual(['a.txt', 'b.txt', 'mine.txt']);
    });

    test('stays out of the git of a root that is a checkout', async () => {
        await moveToInsideTrash(fs, ROOT, `${ROOT}/a.txt`, NOW);

        expect(new TextDecoder().decode(await fs.read(`${TRASH}/.gitignore`))).toBe('*\n');
    });

    test('moves nothing through a link', async () => {
        fs.seed({ [`${ROOT}/.ruimte/private/mine.txt`]: 'kept' });
        fs.link = `${ROOT}/.ruimte/private`;

        await expect(moveToInsideTrash(fs, ROOT, `${ROOT}/docs/a.txt`, NOW)).rejects.toMatchObject({ code: 'not-a-directory' });

        expect(fs.exists(`${ROOT}/docs/a.txt`)).toBe(true);
        expect(fs.exists(TRASH)).toBe(false);
    });
});
