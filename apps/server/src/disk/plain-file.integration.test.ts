import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPlainFile } from './plain-file.ts';

test.skipIf(process.platform === 'win32')('answers at once for a pipe nobody writes to', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ruimte-plain-file-'));

    try {
        const pipe = join(folder, 'pipe');

        expect(await Bun.spawn(['mkfifo', pipe]).exited).toBe(0);
        expect(await readPlainFile(pipe, 1024)).toBeNull();
        await writeFile(join(folder, 'file'), 'text');
        expect(await readPlainFile(join(folder, 'file'), 4)).toBe('text');
        expect(await readPlainFile(join(folder, 'file'), 3)).toBeNull();
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});
