import { beforeEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { sep } from 'node:path';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { copyOut, type CopyOutRules } from './copy-out.ts';
import { ProjectFsError } from './fs-error.ts';
import { insideOnlyFrom } from './inside-path.ts';
import { insideTrashOf, moveToInsideTrash } from './inside-trash.ts';
import { moveInside } from './move-inside.ts';
import { projectKey } from './place-key.ts';

const ROOT = '/workspaces/app';
const MOUNT = `${ROOT}/data`;
const COPY: CopyOutRules = { maxBytes: 1024, maxEntries: 10, links: 'skip', refuse: (message) => new Error(message), prefix: 'ruimte-test-' };

function mountOf(path: string): string {
    return path === MOUNT || path.startsWith(`${MOUNT}/`) ? MOUNT : ROOT;
}

/* A project with a mount of its own in it, which no rename crosses, and where one path may refuse its copy. */
class TwoMounts extends FakeProjectFs {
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
}

let fs: TwoMounts;

beforeEach(() => {
    fs = new TwoMounts().seed({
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
        fs.link(`${MOUNT}/set/away`, ROOT);

        await expect(moveInside(fs, `${MOUNT}/set`, `${ROOT}/set`)).rejects.toThrow('is a link, which cannot go to another mount, so nothing was moved');
        expect(fs.exists(`${MOUNT}/set/deep/b.txt`)).toBe(true);
        expect(await namesInRoot()).toEqual(['README.md', 'data']);
    });

    test('leaves a source that changes while it is copied where it is, with what was written to it', async () => {
        const copying = fs.copy.bind(fs);

        fs.copy = async (from, to, options) => {
            await copying(from, to, options);
            if (from.endsWith('b.txt')) {
                await fs.write(`${MOUNT}/set/late.txt`, new TextEncoder().encode('late'), { atomic: false });
            }
        };
        await expect(moveInside(fs, `${MOUNT}/set`, `${ROOT}/set`)).rejects.toThrow('changed while it was copied');
        expect(fs.text(`${MOUNT}/set/late.txt`)).toBe('late');
        expect(fs.text(`${MOUNT}/set/a.txt`)).toBe('one');
        expect(await namesInRoot()).toEqual(['README.md', 'data']);
    });

    test('leaves a folder whole that holds a name this machine cannot spell', async () => {
        const naming = fs.names.bind(fs);
        const here = new MountedFs(fs, { life: 1, title: 'Box', paths: new PathMap(projectKey('app'), []) });
        const at = (path: string): string => insideOnlyFrom(projectKey('app'), path.split('/').filter(Boolean));

        // Two segments on this machine, whichever one the test runs on.
        fs.names = async (dir) => [...(await naming(dir)), ...(dir.endsWith('/deep') ? [{ name: `a${sep}b`, kind: 'file' as const }] : [])];
        await expect(moveInside(here, at(`${MOUNT}/set`), at(`${ROOT}/set`))).rejects.toThrow('a name this machine cannot spell');
        await expect(copyOut(here, at(`${MOUNT}/set`), tmpdir(), COPY)).rejects.toThrow('a name this machine cannot spell');
        expect(fs.text(`${MOUNT}/set/a.txt`)).toBe('one');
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
