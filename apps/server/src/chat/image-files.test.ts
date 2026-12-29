import { describe, expect, test } from 'bun:test';
import { chmod, link, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MachineHome } from '../disk/machine-home.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { ChatImageFiles } from './image-files.ts';

const IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=', 'base64');
const newHome = tempHomes('ruimte-image-save-');

async function fixture(image = IMAGE, mime = 'image/png', name = 'rabbit.png', inside = false) {
    const home = await realpath(await newHome());
    const folder = join(home, 'project');
    await mkdir(join(folder, 'assets'), { recursive: true });
    const source = join(home, 'attachment.png');
    await writeFile(source, image);
    const machineHome = new MachineHome(join(folder, 'machine-state'));
    const files = new ChatImageFiles({
        project: async (chatId, clientId) => (chatId === 'chat' && clientId === 'person' ? { folder, name: 'Project', inside } : null),
        attachment: async (chatId, attachmentId) =>
            chatId === 'chat' && attachmentId === 'image' ? { id: 'image', name, mime, size: image.length, path: source } : null,
        refusePath: (path) => machineHome.refuse(path)
    });
    const payload = { chatId: 'chat', attachmentId: 'image', path: `assets/${name}` };
    return { home, folder, source, files, payload };
}

describe('ChatImageFiles', () => {
    test('saves HEIC with its original bytes and extension', async () => {
        const image = await readFile(new URL('../../../ios/Tests/Fixtures/Files/image.heic', import.meta.url));
        const { folder, source, files, payload } = await fixture(image, 'image/heic', 'photo.heic');

        expect(await files.save(payload, 'person')).toMatchObject({ path: join(folder, 'assets/photo.heic'), size: image.length });
        expect(await readFile(join(folder, payload.path))).toEqual(image);
        expect(await readFile(source)).toEqual(image);
    });

    test('a project around the daemon home cannot save into machine state', async () => {
        const { folder, files, payload } = await fixture();
        await mkdir(join(folder, 'machine-state'));
        await writeFile(join(folder, 'machine-state', 'local.key'), 'secret');
        const protectedPath = { ...payload, path: 'machine-state/local.key' };
        await expect(files.target(protectedPath, 'person')).rejects.toMatchObject({ code: 'machine-state' });
        await expect(files.save(protectedPath, 'person')).rejects.toMatchObject({ code: 'machine-state' });
        expect(await readFile(join(folder, 'machine-state', 'local.key'), 'utf8')).toBe('secret');
    });
    test('copies an owned image to a project, leaving the attachment and no temporary files', async () => {
        const { folder, source, files, payload } = await fixture();
        expect(await files.target(payload, 'person')).toMatchObject({ folder, name: 'rabbit.png', exists: false, revision: null });
        expect(await files.save(payload, 'person')).toMatchObject({ path: join(folder, payload.path), size: IMAGE.length });
        expect(await readFile(join(folder, payload.path))).toEqual(IMAGE);
        expect(await readFile(source)).toEqual(IMAGE);
        expect(await readdir(join(folder, 'assets'))).toEqual(['rabbit.png']);
    });

    test('refuses ids of another chat and projects the client has not opened', async () => {
        const { files, payload } = await fixture();
        await expect(files.save({ ...payload, chatId: 'other' }, 'person')).rejects.toMatchObject({ code: 'outside-project' });
        await expect(files.save(payload, 'other')).rejects.toMatchObject({ code: 'outside-project' });
        await expect(files.save({ ...payload, attachmentId: 'other' }, 'person')).rejects.toMatchObject({ code: 'not-found' });
    });

    test('a project inside an environment without its file system writes nothing on this disk at its path there', async () => {
        const { folder, files, payload } = await fixture(IMAGE, 'image/png', 'rabbit.png', true);
        await expect(files.target(payload, 'person')).rejects.toMatchObject({ code: 'environment-located' });
        await expect(files.save(payload, 'person')).rejects.toMatchObject({ code: 'environment-located' });
        expect(await readdir(join(folder, 'assets'))).toEqual([]);
    });

    test('never overwrites through Save and only replaces the checked version', async () => {
        const { folder, files, payload } = await fixture();
        const path = join(folder, payload.path);
        await writeFile(path, 'existing');
        const target = await files.target(payload, 'person');
        expect(target.exists).toBe(true);
        await expect(files.save(payload, 'person')).rejects.toMatchObject({ code: 'exists' });
        expect(await readFile(path, 'utf8')).toBe('existing');
        await files.save({ ...payload, replace: target.revision! }, 'person');
        expect(await readFile(path)).toEqual(IMAGE);
        await expect(files.save({ ...payload, replace: target.revision! }, 'person')).rejects.toMatchObject({ code: 'stale' });
    });

    test('a replacement keeps only the permission bits of the file it replaces', async () => {
        const { folder, files, payload } = await fixture();
        const path = join(folder, payload.path);
        await writeFile(path, 'existing');
        await chmod(path, 0o4750);
        const target = await files.target(payload, 'person');
        await files.save({ ...payload, replace: target.revision! }, 'person');
        if (process.platform !== 'win32') {
            expect((await stat(path)).mode & 0o7777).toBe(0o750);
        }
    });

    test('a replacement does not write through hard links to another folder', async () => {
        const { home, folder, files, payload } = await fixture();
        const original = join(home, 'outside.png');
        await writeFile(original, 'original');
        await link(original, join(folder, payload.path));
        const target = await files.target(payload, 'person');
        await files.save({ ...payload, replace: target.revision! }, 'person');
        expect(await readFile(original, 'utf8')).toBe('original');
        expect(await readFile(join(folder, payload.path))).toEqual(IMAGE);
    });

    test('refuses traversal, symlink destinations and project state', async () => {
        const { home, folder, files, payload } = await fixture();
        await mkdir(join(folder, '.git'));
        await mkdir(join(folder, '.ruimte'));
        await symlink(home, join(folder, 'escape'));
        await symlink(join(home, 'attachment.png'), join(folder, 'linked.png'));
        for (const path of ['../outside.png', 'escape/outside.png', '.git/image.png', '.ruimte/project.json', 'linked.png', 'assets', '']) {
            await expect(files.save({ ...payload, path }, 'person')).rejects.toBeDefined();
        }
        expect(await readFile(join(home, 'attachment.png'))).toEqual(IMAGE);
        expect(await readdir(join(folder, 'assets'))).toEqual([]);
    });

    test('invalid or missing image bytes create no destination', async () => {
        const { folder, source, files, payload } = await fixture();
        await writeFile(source, 'not an image');
        await expect(files.save(payload, 'person')).rejects.toBeDefined();
        expect(await readdir(join(folder, 'assets'))).toEqual([]);
        await rm(source);
        await expect(files.save(payload, 'person')).rejects.toBeDefined();
        expect(await readdir(join(folder, 'assets'))).toEqual([]);
    });

    test('concurrent saves publish complete bytes once', async () => {
        const { folder, files, payload } = await fixture();
        const results = await Promise.allSettled([files.save(payload, 'person'), files.save(payload, 'person')]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(await readFile(join(folder, payload.path))).toEqual(IMAGE);
        expect(await readdir(join(folder, 'assets'))).toEqual(['rabbit.png']);
    });
});

const INSIDE = '/workspaces/app';

async function insideFixture() {
    const { home, source, payload } = await fixture();
    const fs = new FakeProjectFs({ key: 'ext/box/c1' }).seed({ [`${INSIDE}/package.json`]: '{}', [`${INSIDE}/.git/HEAD`]: 'ref\n' });
    await fs.mkdir(`${INSIDE}/assets`, { recursive: true });
    await fs.mkdir(`${INSIDE}/.ruimte`, { recursive: true });
    const refused: string[] = [];
    const files = new ChatImageFiles({
        project: async (chatId, clientId) => (chatId === 'chat' && clientId === 'person' ? { folder: INSIDE, name: 'App', inside: true, fs } : null),
        attachment: async (chatId, attachmentId) =>
            chatId === 'chat' && attachmentId === 'image' ? { id: 'image', name: 'rabbit.png', mime: 'image/png', size: IMAGE.length, path: source } : null,
        refusePath: async (path) => {
            refused.push(path);
        }
    });
    return { home, source, fs, files, payload, refused };
}

function namesIn(fs: FakeProjectFs, folder: string): Promise<string[]> {
    return fs.list(folder).then((entries) => entries.map((entry) => entry.name));
}

describe('ChatImageFiles for a project inside an environment', () => {
    test('saves the image through its file system there, under the same name, leaving no temporary file and nothing on this disk', async () => {
        const { home, fs, files, payload, refused } = await insideFixture();

        expect(await files.target(payload, 'person')).toEqual({ folder: INSIDE, projectName: 'App', name: 'rabbit.png', exists: false, revision: null });
        const saved = await files.save(payload, 'person');

        expect(saved).toMatchObject({ path: `${INSIDE}/assets/rabbit.png`, size: IMAGE.length });
        expect(Buffer.from(await fs.read(`${INSIDE}/assets/rabbit.png`))).toEqual(IMAGE);
        expect((await fs.lstat(`${INSIDE}/assets/rabbit.png`)).mode & 0o777).toBe(0o644);
        expect(await namesIn(fs, `${INSIDE}/assets`)).toEqual(['rabbit.png']);
        expect(await readdir(home)).not.toContain('workspaces');
        // The machine's home rules judge only paths on this disk.
        expect(refused).toEqual([]);
    });

    test('never overwrites through Save and replaces only the version it checked, keeping its permission bits', async () => {
        const { fs, files, payload } = await insideFixture();
        const path = `${INSIDE}/assets/rabbit.png`;
        await fs.write(path, new TextEncoder().encode('existing'), { atomic: false, mode: 0o600 });

        const target = await files.target(payload, 'person');
        expect(target.exists).toBe(true);
        await expect(files.save(payload, 'person')).rejects.toMatchObject({ code: 'exists' });
        expect(fs.text(path)).toBe('existing');
        await expect(files.save({ ...payload, replace: 'inside:1:2:3' }, 'person')).rejects.toMatchObject({ code: 'stale' });

        await files.save({ ...payload, replace: target.revision! }, 'person');
        expect(Buffer.from(await fs.read(path))).toEqual(IMAGE);
        expect((await fs.lstat(path)).mode & 0o777).toBe(0o600);
        await expect(files.save({ ...payload, replace: target.revision! }, 'person')).rejects.toMatchObject({ code: 'stale' });
        expect(await namesIn(fs, `${INSIDE}/assets`)).toEqual(['rabbit.png']);
    });

    test('refuses traversal, a missing folder, project state and a folder as the destination', async () => {
        const { fs, files, payload } = await insideFixture();
        const cases: Array<[string, string]> = [
            ['../outside.png', 'outside-project'],
            ['', 'outside-project'],
            ['missing/rabbit.png', 'not-a-directory'],
            ['.git/image.png', 'project-state'],
            ['.ruimte/project.json', 'project-state'],
            ['assets', 'not-a-file'],
            ['a\0b.png', 'bad-path']
        ];
        for (const [path, code] of cases) {
            await expect(files.save({ ...payload, path }, 'person')).rejects.toMatchObject({ code });
        }
        expect(fs.exists('/workspaces/outside.png')).toBe(false);
        expect(await namesIn(fs, `${INSIDE}/assets`)).toEqual([]);
    });

    test('follows a link there to where it leads, and refuses one that leads out of the project', async () => {
        const { fs, files, payload } = await insideFixture();
        await fs.mkdir('/srv/elsewhere', { recursive: true });
        const realpath = fs.realpath.bind(fs);
        fs.realpath = async (path) => (path === `${INSIDE}/escape` ? '/srv/elsewhere' : realpath(path));

        await expect(files.save({ ...payload, path: 'escape/rabbit.png' }, 'person')).rejects.toMatchObject({ code: 'outside-project' });
        expect(await namesIn(fs, '/srv/elsewhere')).toEqual([]);
    });

    test('invalid image bytes leave no destination and no temporary file', async () => {
        const { fs, files, payload, source } = await insideFixture();
        await writeFile(source, 'not an image');

        await expect(files.save(payload, 'person')).rejects.toMatchObject({ code: 'invalid-image' });
        expect(await namesIn(fs, `${INSIDE}/assets`)).toEqual([]);
    });

    test('concurrent saves inside put the image there once', async () => {
        const { fs, files, payload } = await insideFixture();

        const results = await Promise.allSettled([files.save(payload, 'person'), files.save(payload, 'person')]);

        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(await namesIn(fs, `${INSIDE}/assets`)).toEqual(['rabbit.png']);
    });
});
