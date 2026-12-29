import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { ProjectFsError } from './fs-error.ts';
import { insideTrashOf, moveToInsideTrash } from './inside-trash.ts';
import { moveInside } from './move-inside.ts';
import type { FsName, FsStat } from './project-fs.ts';

const ROOT = '/workspaces/app';
const MOUNT = `${ROOT}/data`;

function mountOf(path: string): string {
    return path === MOUNT || path.startsWith(`${MOUNT}/`) ? MOUNT : ROOT;
}

/* A project with a mount of its own in it, which no rename crosses, and where one path may be a link or refuse its copy. */
class MountedFs extends FakeProjectFs {
    link = '';
    uncopied = '';

    override async rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<void> {
        if (mountOf(from) !== mountOf(to)) {
            throw new ProjectFsError('cross-device', 'cross-device link not permitted');
        }
        await super.rename(from, to, options);
    }

    override async copy(from: string, to: string, options: { exclusive: boolean }): Promise<void> {
        if (from === this.uncopied) {
            throw new ProjectFsError('denied', `${from} is refused`);
        }
        await super.copy(from, to, options);
    }

    override async lstat(path: string): Promise<FsStat> {
        const stat = await super.lstat(path);

        return path === this.link ? { ...stat, kind: 'symlink' } : stat;
    }

    override async names(dir: string): Promise<FsName[]> {
        return (await super.names(dir)).map((entry) => (`${dir}/${entry.name}` === this.link ? { ...entry, kind: 'symlink' } : entry));
    }
}

let fs: MountedFs;

beforeEach(() => {
    fs = new MountedFs().seed({
        [`${MOUNT}/set/a.txt`]: 'one',
        [`${MOUNT}/set/deep/b.txt`]: 'two',
        [`${MOUNT}/c.txt`]: 'three',
        [`${ROOT}/README.md`]: 'app'
    });
});

/* What stands in the project's own folder, unfinished copies included. */
async function namesInRoot(): Promise<string[]> {
    return (await fs.names(ROOT)).map(({ name }) => name).sort();
}

describe('a move between two mounts inside an environment', () => {
    test('carries a file and a whole folder over, and leaves nothing behind', async () => {
        await moveInside(fs, `${MOUNT}/c.txt`, `${ROOT}/c.txt`);
        await moveInside(fs, `${MOUNT}/set`, `${ROOT}/set`);

        expect(fs.text(`${ROOT}/c.txt`)).toBe('three');
        expect(fs.text(`${ROOT}/set/a.txt`)).toBe('one');
        expect(fs.text(`${ROOT}/set/deep/b.txt`)).toBe('two');
        expect(await fs.names(MOUNT)).toEqual([]);
        expect(await namesInRoot()).toEqual(['README.md', 'c.txt', 'data', 'set']);
    });

    test('that fails halfway leaves the source whole and no part of a copy', async () => {
        fs.uncopied = `${MOUNT}/set/deep/b.txt`;

        await expect(moveInside(fs, `${MOUNT}/set`, `${ROOT}/set`)).rejects.toMatchObject({ code: 'denied' });
        expect(fs.text(`${MOUNT}/set/a.txt`)).toBe('one');
        expect(fs.text(`${MOUNT}/set/deep/b.txt`)).toBe('two');
        expect(await namesInRoot()).toEqual(['README.md', 'data']);
    });

    test('never follows a link in the tree', async () => {
        fs.link = `${MOUNT}/set/deep`;

        await expect(moveInside(fs, `${MOUNT}/set`, `${ROOT}/set`)).rejects.toThrow('is a link, which cannot go to another mount, so nothing was moved');
        expect(fs.exists(`${MOUNT}/set/deep/b.txt`)).toBe(true);
        expect(await namesInRoot()).toEqual(['README.md', 'data']);
    });

    test('never replaces a taken name', async () => {
        await expect(moveInside(fs, `${MOUNT}/c.txt`, `${ROOT}/README.md`)).rejects.toMatchObject({ code: 'exists' });
        expect(fs.text(`${ROOT}/README.md`)).toBe('app');
        expect(fs.text(`${MOUNT}/c.txt`)).toBe('three');
        expect(await namesInRoot()).toEqual(['README.md', 'data']);
    });

    test('takes what a person deletes to the trash of the root it lies in', async () => {
        await moveToInsideTrash(fs, ROOT, `${MOUNT}/set`);

        expect(fs.exists(`${MOUNT}/set`)).toBe(false);
        const holder = (await fs.names(insideTrashOf(fs, ROOT))).find((entry) => entry.kind === 'directory');
        expect(fs.text(`${insideTrashOf(fs, ROOT)}/${holder!.name}/set/deep/b.txt`)).toBe('two');
    });
});
