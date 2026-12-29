import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostFs, ProjectFsError } from './project-fs.ts';

const folder = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-host-fs-')));

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
});

test('runs a program on the machine and hands back its output', async () => {
    const result = await hostFs.spawn(['git', '--version'], { cwd: folder });

    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toStartWith('git version');
});

test.skipIf(process.platform === 'win32')('feeds stdin, keeps stderr, and stops a program past its time', async () => {
    const piped = await hostFs.spawn(['sh', '-c', 'cat; echo oops >&2; exit 3'], { cwd: folder, stdin: 'in' });

    expect(piped).toEqual({ code: 3, stdout: new TextEncoder().encode('in'), stderr: 'oops\n' });

    const error = await hostFs.spawn(['sh', '-c', 'sleep 5'], { cwd: folder, timeoutMs: 200 }).catch((e: unknown) => e);

    expect((error as ProjectFsError).code).toBe('timeout');
});

test('a watch tells what changed', async () => {
    const seen: string[] = [];
    const unwatch = hostFs.watch(folder, { recursive: false }, (paths) => seen.push(...paths));

    await writeFile(join(folder, 'changed.txt'), 'x');
    const deadline = Date.now() + 5_000;

    while (!seen.includes(join(folder, 'changed.txt')) && Date.now() < deadline) {
        await Bun.sleep(25);
    }
    unwatch();

    expect(seen).toContain(join(folder, 'changed.txt'));
});
