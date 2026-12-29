import { expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { runCommand, shellCall } from './command-run.ts';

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

test('no command starts in a folder a process inside an environment can write, and the run says why', async () => {
    const folder = realpathSync(tmpdir());
    const forget = provideInsideFolders({ folders: () => [folder], worktreeFolders: () => [] });

    try {
        await expect(runCommand(folder, COMMAND, 100)).rejects.toMatchObject({ code: 'runs-inside', message: expect.stringContaining(folder) });
    } finally {
        forget();
    }
});
