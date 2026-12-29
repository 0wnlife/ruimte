import { spawn } from 'node:child_process';
import { refuseStartInside } from '../disk/machine-start.ts';
import type { FsLookup, ProjectFs } from '../disk/project-fs.ts';
import { loginCommandArgs } from '../environments/boot.ts';
import { RoutineError } from './routine-store.ts';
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
export async function runCommand(folder: string, command: string, capBytes: number): Promise<CommandResult> {
    const cwd = await refuseStartInside(folder, 'The command of a routine');

    return await new Promise((resolve, reject) => {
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
            const room = capBytes - size;

            // Even an empty piece would hold on to the whole chunk it came from.
            if (room <= 0) {
                cut ||= chunk.byteLength > 0;

                return;
            }

            const piece = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
            cut ||= piece.byteLength < chunk.byteLength;
            size += piece.byteLength;
            pieces.push(piece);
        },
        output: () => new Uint8Array(Buffer.concat(cut ? [...pieces, Buffer.from(`\n[Output cut at ${capBytes} bytes]\n`)] : pieces))
    };
}

/*
 * `runCommand` where the work of the project runs. Inside an environment it is the login shell there that runs it, through
 * the project's `ProjectFs`; one that is not ready fails the run with the reason, and never runs it on the machine.
 */
export async function runCommandAt(work: FsLookup, folder: string, command: string, capBytes: number): Promise<CommandResult> {
    if (work.kind === 'not-ready') {
        throw new RoutineError('environment-not-ready', work.reason);
    }

    return work.fs.place.kind === 'machine' ? await runCommand(folder, command, capBytes) : await runCommandInside(work.fs, folder, command, capBytes);
}

async function runCommandInside(fs: ProjectFs, cwd: string, command: string, capBytes: number): Promise<CommandResult> {
    const kept = keptOutput(capBytes);
    // One byte past the cap, so the cut is told; the rest is dropped inside and never sent.
    const limit = { maxBytes: capBytes + 1, past: 'discard' as const };
    const { code } = await fs.run(loginCommandArgs(command), { cwd, timeoutMs: null, stdout: limit, stderr: limit, onOutput: kept.take });

    return { exitCode: code, output: kept.output() };
}
