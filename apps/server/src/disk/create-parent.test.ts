import { expect, test } from 'bun:test';
import { closeSync, constants, fstatSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { withCreateParent } from './create-parent.ts';

const newHome = tempHomes('ruimte-create-parent-');

test('a held creation directory cannot redirect a write when its name is swapped', async () => {
    const root = await realpath(await newHome());
    const base = join(root, 'src');
    const outside = join(root, 'outside');
    const moved = join(root, 'old-src');
    await mkdir(base);
    await mkdir(outside);
    const expected = await stat(base);

    withCreateParent(base, expected, [], (parent) => {
        if (process.platform === 'win32') {
            expect(() => renameSync(base, moved)).toThrow();
        } else {
            renameSync(base, moved);
            symlinkSync(outside, base);
        }

        const descriptor = parent.open('proof.txt', constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);

        try {
            writeFileSync(descriptor, 'proof');

            if (process.platform !== 'win32') {
                expect(fstatSync(descriptor).mode & 0o777).toBe(0o600);
            }
        } finally {
            closeSync(descriptor);
        }
    });

    expect(await stat(join(outside, 'proof.txt')).catch(() => null)).toBeNull();
    expect(await readFile(join(process.platform === 'win32' ? base : moved, 'proof.txt'), 'utf8')).toBe('proof');
});

test.skipIf(process.platform === 'win32')('a held folder renames and removes in itself when its name is swapped', async () => {
    const root = await realpath(await newHome());
    const base = join(root, 'src');
    const outside = join(root, 'outside');
    const moved = join(root, 'old-src');
    await mkdir(base);
    await mkdir(outside);

    for (const folder of [base, outside]) {
        await writeFile(join(folder, 'new'), `new of ${folder}`);
        await writeFile(join(folder, 'old'), 'old');
        await writeFile(join(folder, 'gone'), 'gone');
    }

    withCreateParent(base, await stat(base), [], (parent) => {
        renameSync(base, moved);
        symlinkSync(outside, base);
        parent.rename('new', 'old');
        parent.remove('gone');
        parent.remove('never there');
        parent.sync();
    });

    expect((await readdir(outside)).sort()).toEqual(['gone', 'new', 'old']);
    expect(await readdir(moved)).toEqual(['old']);
    expect(await readFile(join(moved, 'old'), 'utf8')).toBe(`new of ${base}`);
});

test.skipIf(process.platform === 'win32')('a refused open carries the name of its error', async () => {
    const root = await realpath(await newHome());
    symlinkSync(root, join(root, 'linked'));
    const expected = await stat(root);
    const open = (name: string) => withCreateParent(root, expected, [], (parent) => parent.open(name, constants.O_RDONLY, 0));

    expect(() => open('linked')).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    expect(() => open('a'.repeat(300))).toThrow(expect.objectContaining({ code: 'ENAMETOOLONG' }));
    expect(() => open('missing')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

test('a missing child replaced by a symlink is refused without creating anything in its target', async () => {
    const root = await realpath(await newHome());
    const outside = join(root, 'outside');
    await mkdir(outside);
    symlinkSync(outside, join(root, 'linked'), 'junction');
    const expected = await stat(root);

    expect(() => withCreateParent(root, expected, ['linked', 'deep'], () => undefined)).toThrow();
    expect(await stat(join(outside, 'deep')).catch(() => null)).toBeNull();
});
