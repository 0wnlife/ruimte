import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FileTooLarge } from './held-files.ts';
import {
    makeOwnFolder,
    ownNamesIn,
    readOwnBytes,
    readOwnText,
    readOwnTextNow,
    refuseLinkOut,
    removeOwnFile,
    removeOwnFolder,
    renameOwnFile,
    writeOwnFile
} from './own-files.ts';
import { readJsonDocument, writeJsonDocument } from './project-files.ts';
import { PROJECT_WRITE_IO } from './project-write.ts';

const newHome = tempHomes('ruimte-own-files-');

let folder: string;
let elsewhere: string;
let own: string;
let inside: readonly string[] | null;
let stop: () => void;

beforeEach(async () => {
    const home = await realpath(await newHome());
    folder = join(home, 'app');
    elsewhere = join(home, 'elsewhere');
    own = join(folder, '.ruimte');
    await mkdir(join(own, 'private'), { recursive: true });
    await mkdir(join(elsewhere, 'private'), { recursive: true });
    await writeFile(join(own, 'project.json'), 'ours');
    await writeFile(join(elsewhere, 'project.json'), 'theirs');
    inside = [folder];
    stop = provideInsideFolders({ folders: () => inside, worktreeFolders: () => [] });
});

afterEach(() => {
    stop();
});

async function linkedAway(path: string, target: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
    await symlink(target, path);
}

/* Everything Ruimte does with a file of its own, each on the project file or beside it. */
const WAYS: readonly [string, () => Promise<unknown>][] = [
    ['reading', () => readOwnText(join(own, 'project.json'))],
    ['reading what is not there', () => readOwnText(join(own, 'launches.json'))],
    ['reading a document', () => readJsonDocument(join(own, 'project.json'), (text) => ({ kind: 'ok', document: text }))],
    ['saving', () => writeOwnFile(join(own, 'project.json'), 'new')],
    ['saving a document', () => writeJsonDocument(join(own, 'routines.json'), {}, () => 'new')],
    ['making a folder', () => makeOwnFolder(join(own, 'drawings'))],
    ['listing', () => ownNamesIn(join(own, 'drawings'))],
    ['removing', () => removeOwnFile(join(own, 'project.json'))],
    ['removing a folder', () => removeOwnFolder(join(own, 'private'))],
    ['renaming', () => renameOwnFile(join(own, 'project.json'), 'project.json.corrupt')]
];

describe('the files of Ruimte in a project that runs inside an environment', () => {
    test.each(WAYS)('%s is refused through a link out of the project, which it names', async (_, way) => {
        await linkedAway(own, elsewhere);

        await expect(way()).rejects.toMatchObject({ code: 'project-invalid', message: expect.stringContaining(`${own} is a link to ${elsewhere}`) });

        expect((await readdir(elsewhere)).sort()).toEqual(['private', 'project.json']);
        expect(await readFile(join(elsewhere, 'project.json'), 'utf8')).toBe('theirs');
    });

    test('a link deeper in the folder is refused as well, also one to a single file and one that leads nowhere', async () => {
        await linkedAway(join(own, 'private'), join(elsewhere, 'private'));
        await expect(writeOwnFile(join(own, 'private', 'project.json'), 'new')).rejects.toThrow(join(own, 'private'));

        await linkedAway(join(own, 'project.json'), join(elsewhere, 'project.json'));
        await expect(readOwnText(join(own, 'project.json'))).rejects.toThrow(join(own, 'project.json'));
        await expect(writeOwnFile(join(own, 'project.json'), 'new')).rejects.toThrow('Remove the link');
        expect((await lstat(join(own, 'project.json'))).isSymbolicLink()).toBe(true);

        await linkedAway(join(own, 'drawings'), join(elsewhere, 'nowhere'));
        await expect(makeOwnFolder(join(own, 'drawings'))).rejects.toThrow('nowhere');
        expect(await readdir(join(elsewhere, 'private'))).toEqual([]);
    });

    test('a link that stays in the project is followed', async () => {
        await rename(own, join(folder, 'kept'));
        await symlink('kept', own);

        expect(await readOwnText(join(own, 'project.json'))).toBe('ours');
        await writeOwnFile(join(own, 'private', 'launches.json'), 'new');
        expect(await readFile(join(folder, 'kept', 'private', 'launches.json'), 'utf8')).toBe('new');
    });

    test('without a link every way works as it does on the machine', async () => {
        await rm(join(own, 'private'), { recursive: true });

        expect(await readOwnText(join(own, 'private', 'project.json'))).toBeNull();
        expect(await ownNamesIn(join(own, 'private'))).toEqual([]);
        // Asking made nothing.
        expect(await readdir(own)).toEqual(['project.json']);

        await makeOwnFolder(join(own, 'private', 'drawings'));
        await writeOwnFile(join(own, 'private', 'drawings', 'a.json'), 'a');
        await renameOwnFile(join(own, 'private', 'drawings', 'a.json'), 'b.json');
        expect(await ownNamesIn(join(own, 'private', 'drawings'))).toEqual(['b.json']);

        await removeOwnFile(join(own, 'private', 'drawings', 'b.json'));
        await removeOwnFile(join(own, 'private', 'drawings', 'b.json'));
        expect(await ownNamesIn(join(own, 'private', 'drawings'))).toEqual([]);

        await removeOwnFolder(join(own, 'private'));
        expect(await readdir(own)).toEqual(['project.json']);
    });

    test('removing a link takes the link and not what it leads to', async () => {
        await linkedAway(join(own, 'private'), join(elsewhere, 'private'));
        await writeFile(join(elsewhere, 'private', 'project.json'), 'theirs');

        await removeOwnFolder(join(own, 'private'));

        expect(await readdir(own)).toEqual(['project.json']);
        expect(await readFile(join(elsewhere, 'private', 'project.json'), 'utf8')).toBe('theirs');
    });

    test('a read that cannot wait goes by the same rule, and has nothing where the others refuse', async () => {
        expect(readOwnTextNow(join(own, 'project.json'))).toBe('ours');
        expect(readOwnTextNow(join(own, 'private', 'databases.json'))).toBeNull();
        expect(readOwnTextNow(join(own, 'private'))).toBeNull();
        await writeFile(join(own, 'large.json'), 'x'.repeat(4 * 1024 * 1024 + 1));
        expect(readOwnTextNow(join(own, 'large.json'))).toBeNull();

        await linkedAway(join(own, 'databases.json'), join(elsewhere, 'project.json'));
        expect(readOwnTextNow(join(own, 'databases.json'))).toBeNull();
        await rename(own, join(folder, 'kept'));
        await symlink('kept', own);
        expect(readOwnTextNow(join(own, 'project.json'))).toBe('ours');
        await linkedAway(own, elsewhere);
        expect(readOwnTextNow(join(own, 'project.json'))).toBeNull();
    });

    test('a removal that has to last opens no folder by its name', async () => {
        await rm(join(own, 'private'), { recursive: true });
        await expect(PROJECT_WRITE_IO.remove(join(own, 'private', 'pending-save.json'))).resolves.toBeUndefined();

        await PROJECT_WRITE_IO.remove(join(own, 'project.json'));
        expect(await readdir(own)).toEqual([]);
    });

    test('is refused as well while nobody can tell which projects run inside', async () => {
        inside = null;
        await linkedAway(own, elsewhere);

        await expect(refuseLinkOut(join(own, 'project.json'))).rejects.toMatchObject({ code: 'project-invalid' });
    });
});

test.each(['inside an environment', 'on the machine'])('a file of a project that runs %s is read only up to the limit, and a folder is none', async (where) => {
    inside = where === 'on the machine' ? [] : [folder];

    expect((await readOwnBytes(join(own, 'project.json'), 4))?.toString()).toBe('ours');
    await expect(readOwnBytes(join(own, 'project.json'), 3)).rejects.toBeInstanceOf(FileTooLarge);
    await expect(readOwnBytes(join(own, 'private'), 4)).rejects.toThrow('is not a file');
    expect(await readOwnBytes(join(own, 'gone.json'), 4)).toBeNull();
});

test('a project that runs on the machine keeps its files where a person linked them', async () => {
    inside = [join(folder, '..', 'another')];
    await linkedAway(own, elsewhere);

    expect(await readOwnText(join(own, 'project.json'))).toBe('theirs');
    expect(readOwnTextNow(join(own, 'project.json'))).toBe('theirs');
    await writeOwnFile(join(own, 'project.json'), 'new');
    expect(await readFile(join(elsewhere, 'project.json'), 'utf8')).toBe('new');
});
