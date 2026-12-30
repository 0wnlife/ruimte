import { expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { loginCommandArgs } from '../environments/boot.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { runCommand, runCommandAt, shellCall } from './command-run.ts';

const COMMAND = 'git commit -m "nightly run"';

test('cmd.exe gets the command as it was typed, inside the one pair of quotes that /s takes off', () => {
    expect(shellCall(COMMAND, 'win32', { ComSpec: String.raw`C:\Windows\cmd.exe` })).toEqual({
        file: String.raw`C:\Windows\cmd.exe`,
        args: ['/d', '/s', '/c', '"git commit -m "nightly run""'],
        verbatim: true
    });
});

test('elsewhere the command is one argument of the login shell', () => {
    expect(shellCall(COMMAND, 'darwin', { SHELL: '/bin/zsh' })).toEqual({ file: '/bin/zsh', args: ['-lc', COMMAND], verbatim: false });
});

function printing(stdout: string, stderr = '', code = 0): FakeProjectFs {
    return new FakeProjectFs({ spawn: () => ({ code, stdout: new TextEncoder().encode(stdout), stderr }) }).seed({ '/workspace/api/a.ts': '' });
}

test('a command of a project in an environment runs in the login shell there, with no end on a clock', async () => {
    const fs = printing('passed\n', 'a warning\n', 3);
    const { exitCode, output } = await runCommandAt({ kind: 'ready', fs }, '/workspace/api', COMMAND, 1_000);

    expect(exitCode).toBe(3);
    expect(new TextDecoder().decode(output)).toBe('passed\na warning\n');
    expect(fs.ran.map(({ argv, options }) => [argv, options.cwd, options.timeoutMs])).toEqual([[loginCommandArgs(COMMAND), '/workspace/api', null]]);
    // Not `sh -lc`, which is dash in many images and reads none of the files of the person's own shell.
    expect(fs.ran[0]!.argv).toEqual(['sh', '-c', expect.stringMatching(/exec "\$ruimte_shell" -lc "\$1"$/), 'ruimte', COMMAND]);
});

test('what it prints past the cap is cut, and says so', async () => {
    const { output } = await runCommandAt({ kind: 'ready', fs: printing('0123456789') }, '/workspace', COMMAND, 4);

    expect(new TextDecoder().decode(output)).toBe('0123\n[Output cut at 4 bytes]\n');
});

test('what it prints up to the cap is whole', async () => {
    const { output } = await runCommandAt({ kind: 'ready', fs: printing('0123') }, '/workspace', COMMAND, 4);

    expect(new TextDecoder().decode(output)).toBe('0123');
});

test('a command whose environment is not ready fails with the reason and runs nowhere', async () => {
    await expect(runCommandAt({ kind: 'not-ready', reason: 'Docker is not ready' }, '/', COMMAND, 4)).rejects.toMatchObject({
        code: 'environment-not-ready',
        message: 'Docker is not ready'
    });
});

test('no command starts in a folder a process inside an environment can write, and the run says why', async () => {
    const folder = realpathSync(tmpdir());
    const forget = provideInsideFolders({ folders: () => [folder], worktreeFolders: () => [] });

    try {
        await expect(runCommand(folder, COMMAND, 100)).rejects.toMatchObject({ code: 'runs-inside', message: expect.stringContaining(folder) });
    } finally {
        forget();
    }
});
