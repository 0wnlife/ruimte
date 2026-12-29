import { spawn } from 'node:child_process';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { CommandResult } from './routines.ts';

/*
 * What starts a command through the person's shell. `cmd /s` takes off one outer pair of quotes and reads the rest as it
 * stands, while the usual quoting of an argument on Windows would escape the quotes inside the command.
 */
export function shellCall(command: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { file: string; args: string[]; verbatim: boolean } {
    return platform === 'win32'
        ? { file: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true }
        : { file: env.SHELL ?? '/bin/sh', args: ['-lc', command], verbatim: false };
}

/*
 * Runs a routine's command in the person's login shell and keeps what it printed, up to the cap; the
 * rest is cut with a line that says so. Never stopped on a clock: a stuck command keeps its routine
 * busy, so its next run is skipped and says why.
 */
export function runCommand(cwd: string, command: string, capBytes: number): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
        const { file, args, verbatim } = shellCall(command, process.platform, process.env);
        const child = spawn(file, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: verbatim });
        const kept = keptOutput(capBytes);
        child.stdout.on('data', kept.take);
        child.stderr.on('data', kept.take);
        child.on('error', reject);
        child.on('close', (code, signal) => {
            resolve({ exitCode: code ?? (signal === null ? 1 : 128), output: kept.output() });
        });
    });
}

/* What a command printed, up to the cap, with a line that says where it was cut. */
function keptOutput(capBytes: number): { take(chunk: Uint8Array): void; output(): Uint8Array } {
    const pieces: Uint8Array[] = [];
    let size = 0;
    let cut = false;
    return {
        take: (chunk) => {
            if (size >= capBytes) {
                cut ||= chunk.byteLength > 0;
                return;
            }
            const room = capBytes - size;
            pieces.push(chunk.byteLength > room ? chunk.subarray(0, room) : chunk);
            size += Math.min(room, chunk.byteLength);
            cut ||= chunk.byteLength > room;
        },
        output: () => {
            if (cut) {
                pieces.push(Buffer.from(`\n[Output cut at ${capBytes} bytes]\n`));
            }
            return new Uint8Array(Buffer.concat(pieces));
        }
    };
}

/*
 * Runs a routine's command in a login shell inside the environment a project lives in, through its file guest, in the
 * project's path there. As on the machine it is never stopped on a clock and keeps what it printed to the same cap,
 * so a stuck command keeps its routine busy until it or the environment's file guest ends.
 */
export async function runCommandInside(fs: ProjectFs, cwd: string, command: string, capBytes: number): Promise<CommandResult> {
    const kept = keptOutput(capBytes);
    // One byte past the cap, so the cut is told; the rest is dropped inside and never sent.
    const limit = { maxBytes: capBytes + 1, past: 'discard' as const };
    const { code } = await fs.run(['sh', '-lc', command], { cwd, timeoutMs: null, stdout: limit, stderr: limit, onOutput: kept.take });
    return { exitCode: code, output: kept.output() };
}
