import { afterAll, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnChatProcess } from '@adecore/agents/chat';
import {
    bootArgs,
    exportScript,
    FIND_CLIS_SCRIPT,
    foundClisOf,
    hooksInput,
    integrationArgs,
    loginCommandArgs,
    PREPARE_SCRIPT,
    preparedOf,
    stdinLine,
    WRITE_HOOKS_SCRIPT
} from './boot.ts';
import { InsideRunner } from './inside-runner.ts';
import { standingWorktrees } from './worktree-roots.ts';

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
    expect((await readFile(pidFile, 'utf8')).split(' ')[0]).toBe(String(child.pid));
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

test.skipIf(process.platform === 'win32')('a shell integration that is inside already is found again, whatever is sent along', async () => {
    const runner = new InsideRunner(spawnChatProcess, { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(folder, 'integration-home') });
    const box = { title: 'Box', pipe: ['env'], joinsArguments: false };
    // More than a pipe holds, so a script that ends without reading it fails the write every time.
    const { argv, input } = integrationArgs({ files: { 'bash/hook': 'x'.repeat(1024 * 1024) }, setup: '' });
    const first = await runner.run(box, argv, input);

    expect(await runner.run(box, argv, input)).toBe(first);
    expect(await readdir(first)).toEqual(['bash']);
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
        expect(printed.container).toMatch(/^[0-9a-f-]+\/(mnt:\[\d+\]|uts:.+)$/);
    }
});

test.skipIf(process.platform === 'win32')('a folder an installer added to the login profile counts when the CLIs are looked for again', async () => {
    const home = join(folder, 'installed');
    const bin = join(home, '.new', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(home, '.profile'), `export PATH="$PATH:${bin}"\n`);
    await writeFile(join(bin, 'ruimte-new-cli'), '#!/bin/sh\n', { mode: 0o755 });
    const child = Bun.spawn(['sh', '-c', FIND_CLIS_SCRIPT, 'ruimte', 'ruimte-new-cli', 'ruimte-no-such-cli'], {
        stdin: 'ignore',
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, SHELL: '/bin/sh' }
    });
    const { path, found } = foundClisOf(await new Response(child.stdout).text());

    expect(path.split(':')).toContain(bin);
    expect(found).toEqual(['ruimte-new-cli']);
});

async function writeHooks(path: string, was: string, text: string): Promise<string> {
    const child = Bun.spawn(['sh', '-c', WRITE_HOOKS_SCRIPT, 'ruimte', path], {
        stdin: new Blob([hooksInput(was, text)]),
        stdout: 'pipe',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });
    const printed = await new Response(child.stdout).text();

    expect(await child.exited).toBe(0);

    return printed;
}

test.skipIf(process.platform === 'win32')('the hooks take the place of the settings that were read, keep their mode and follow a link', async () => {
    const home = join(folder, 'hooks');
    const real = join(home, 'dotfiles.json');
    const path = join(home, '.claude', 'settings.json');
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(real, '{"a":1}\n');
    await chmod(real, 0o600);
    await symlink(real, path);

    expect(await writeHooks(path, '{"a":1}\n', '{"a":1,"hooks":{}}\n')).toBe('');
    expect(await readFile(real, 'utf8')).toBe('{"a":1,"hooks":{}}\n');
    expect((await stat(real)).mode & 0o777).toBe(0o600);
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    // One that is not there yet gets its folder too.
    expect(await writeHooks(join(home, '.codex', 'hooks.json'), '', '{}\n')).toBe('');
    expect(await readFile(join(home, '.codex', 'hooks.json'), 'utf8')).toBe('{}\n');
});

test.skipIf(process.platform === 'win32')('settings that changed since they were read stay as they are, with nothing left beside them', async () => {
    const home = join(folder, 'changed');
    const path = join(home, 'settings.json');
    await mkdir(home);
    await writeFile(path, '{"a":2}\n');

    expect(await writeHooks(path, '{"a":1}\n', '{"hooks":{}}\n')).toBe('changed');
    expect(await readFile(path, 'utf8')).toBe('{"a":2}\n');
    expect(await readdir(home)).toEqual(['settings.json']);
});

test.skipIf(process.platform === 'win32')("a shell that is not there gives way to the user's own, and that to sh", async () => {
    const bin = join(folder, 'accounts');
    await mkdir(bin);
    // A program in place of the user's shell, which says what it was started as.
    await writeFile(join(bin, 'own-shell'), '#!/bin/sh\nprintf "own|%s|%s" "$1" "$SHELL"\n', { mode: 0o755 });

    const startedWith = async (own: string, run: Parameters<typeof bootArgs>[3]): Promise<string> => {
        await writeFile(join(bin, 'getent'), `#!/bin/sh\necho "me:x:1:1::/home/me:${own}"\n`, { mode: 0o755 });
        const envFile = join(folder, 'shell.env');
        await writeFile(envFile, exportScript({}));
        const child = Bun.spawn(bootArgs({ file: envFile }, join(folder, 'shell.pid'), folder, run), {
            stdin: new Blob(['printf "sh|%s" "$SHELL"\n']),
            stdout: 'pipe',
            stderr: 'ignore',
            env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: folder, SHELL: '/not/here/zsh' }
        });

        return await new Response(child.stdout).text();
    };

    expect(await startedWith(join(bin, 'own-shell'), { kind: 'shell' })).toBe(`own|-l|${join(bin, 'own-shell')}`);
    expect(await startedWith('/not/here/fish', { kind: 'shell' })).toBe('sh|/bin/sh');
    expect(await startedWith('/not/here/fish', { kind: 'shell-command', command: 'printf "ran|%s" "$SHELL"' })).toContain('ran|/bin/sh');
});

test.skipIf(process.platform === 'win32')('the worktrees that stand somewhere are told by their git file, also one that leads nowhere', async () => {
    const runner = new InsideRunner(spawnChatProcess, { PATH: process.env.PATH ?? '/usr/bin:/bin' });
    const box = { title: 'Box', pipe: ['env'], joinsArguments: false };
    const [fix, gone, broken, plain] = ['a fix', 'gone', 'broken', 'plain'].map((name) => join(folder, 'trees', name)) as [string, string, string, string];

    for (const path of [fix, broken, plain]) {
        await mkdir(path, { recursive: true });
    }
    await writeFile(join(fix, '.git'), 'gitdir: /nowhere\n');
    await symlink('/nowhere', join(broken, '.git'));

    expect(await standingWorktrees(runner, box, [gone, fix, plain, broken])).toEqual(
        new Map([
            [gone, 'gone'],
            [fix, 'stands'],
            [plain, 'gone'],
            [broken, 'stands']
        ] as const)
    );
    expect(await standingWorktrees(runner, box, [])).toEqual(new Map());
});

// Root may look anywhere.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a worktree in a folder this user may not enter is not told as gone', async () => {
    const runner = new InsideRunner(spawnChatProcess, { PATH: process.env.PATH ?? '/usr/bin:/bin' });
    const box = { title: 'Box', pipe: ['env'], joinsArguments: false };
    const closed = join(folder, 'closed');
    const fix = join(closed, 'app.worktrees', 'fix');

    await mkdir(fix, { recursive: true });
    await writeFile(join(fix, '.git'), 'gitdir: /nowhere\n');
    await chmod(closed, 0o000);
    try {
        expect([...(await standingWorktrees(runner, box, [fix, closed])).values()]).toEqual(['unknown', 'unknown']);
    } finally {
        await chmod(closed, 0o700);
    }
});

test.skipIf(process.platform === 'win32')(
    'a command without a terminal runs in the login shell of the user inside, or in sh when that is not there',
    async () => {
        const bin = await mkdtemp(join(folder, 'login-'));
        const own = join(bin, 'own-shell');
        const command = `printf '%s' "$1" 'two words'`;
        await writeFile(own, '#!/bin/sh\nprintf "own|%s|%s" "$1" "$2"\n', { mode: 0o755 });
        const ran = async (shell: string, given: string): Promise<string> => {
            const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: folder, SHELL: shell };

            return await new Response(Bun.spawn(loginCommandArgs(given), { stdout: 'pipe', env }).stdout).text();
        };

        expect(await ran(own, command)).toBe(`own|-lc|${command}`);
        expect(await ran('/bin/sh', 'printf "%s" "$SHELL"')).toBe('/bin/sh');
    }
);
