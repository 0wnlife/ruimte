import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootArgs, exportScript, PREPARE_SCRIPT, preparedOf, stdinLine } from './boot.ts';

// The boot script is the one piece every environment runs, so a real `sh` runs it here, as `exec` would inside.
const folder = await mkdtemp(join(tmpdir(), 'ruimte-boot-'));

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')('a pipe reads its variables from the first line of stdin and leaves the rest to the program', async () => {
    const pidFile = join(folder, 'stdin.pid');
    const child = Bun.spawn(bootArgs('stdin', pidFile, folder, { kind: 'argv', argv: ['sh', '-c', 'printf "%s|%s|" "$SECRET" "$(pwd)"; cat'] }), {
        stdin: 'pipe',
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    child.stdin.write(stdinLine({ SECRET: "a 'quoted' value" }));
    child.stdin.write('rest of stdin');
    await child.stdin.end();

    expect(await new Response(child.stdout).text()).toBe(`a 'quoted' value|${folder}|rest of stdin`);
    expect(await child.exited).toBe(0);
    expect(await readFile(pidFile, 'utf8')).toBe(String(child.pid));
});

test.skipIf(process.platform === 'win32')('a terminal reads its variables from a file it then removes', async () => {
    const envFile = join(folder, 'env');
    await writeFile(envFile, exportScript({ SECRET: 'from a file' }));
    const child = Bun.spawn(bootArgs({ file: envFile }, join(folder, 'file.pid'), folder, { kind: 'argv', argv: ['sh', '-c', 'printf %s "$SECRET"'] }), {
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    expect(await new Response(child.stdout).text()).toBe('from a file');
    expect(await Bun.file(envFile).exists()).toBe(false);
});

test.skipIf(process.platform === 'win32')('a folder that is not there ends it with the reason', async () => {
    const child = Bun.spawn(bootArgs('stdin', join(folder, 'gone.pid'), join(folder, 'missing'), { kind: 'argv', argv: ['true'] }), {
        stdin: 'pipe',
        stderr: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    child.stdin.write(stdinLine({}));
    await child.stdin.end();

    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain('is not there inside this environment');
});

test.skipIf(process.platform === 'win32')('prepare finds the home, the login PATH with ~/.local/bin and the CLIs on it', async () => {
    const child = Bun.spawn(['sh', '-c', PREPARE_SCRIPT, 'ruimte', 'host', 'sh', 'ruimte-no-such-cli'], {
        stdin: 'ignore',
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: folder, SHELL: '/bin/sh' }
    });
    const printed = preparedOf(await new Response(child.stdout).text());

    expect(await child.exited).toBe(0);
    expect(printed.home).toBe(folder);
    expect(printed.path.endsWith(`:${folder}/.local/bin`)).toBe(true);
    expect(printed.found).toEqual(['sh']);
    // Linux names its network by the boot id and namespace; a system without /proc tells none.
    if (process.platform === 'linux') {
        expect(printed.network).toMatch(/^[0-9a-f-]+\/(net:\[\d+\]|uts:.+)$/);
    }
});
