import { spawn as spawnProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { LanguageServerId } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { bootArgs, forwardedEnv, insideCommand, pidFileOf, removeArgs, stdinLine, stopArgs } from '../environments/boot.ts';
import type { PlaceLookup } from '../environments/environments.ts';
import { gitExecutorOn, onGit } from '../git/run.ts';
import type { InsideExec, LanguageInside, WantedProgram } from './inside.ts';
import type { LanguageChild, LanguageProcessSpec, SpawnLanguageProcess } from './runtime.ts';

type InsideLookup = Extract<PlaceLookup, { kind: 'inside' }>;

// A stop or a removal inside is one short program; an exec that hangs must not hold the queue of the next one.
const BRIEF_TIMEOUT_MS = 15_000;

/*
 * Which of the programs, `sh -c FIND_PROGRAMS_SCRIPT ruimte <login PATH> [program...]`, that PATH finds now, each by its
 * place in the list on a line of its own, since a person may save a command with a space in it.
 */
export const FIND_PROGRAMS_SCRIPT = [
    'login_path=${1:-$PATH}; shift; at=0',
    'for program in "$@"; do (PATH=$login_path; command -v "$program") >/dev/null 2>&1 && echo "$at"; at=$((at + 1)); done',
    'exit 0'
].join('\n');

/* Runs one short program on the machine, an exec client that reaches inside, and ends it past `BRIEF_TIMEOUT_MS`. */
export type RunBriefly = (command: readonly string[], cwd: string) => Promise<void>;

const runBriefly: RunBriefly = (command, cwd) =>
    new Promise((resolve, reject) => {
        const child = spawnProcess(command[0]!, command.slice(1), { cwd, stdio: 'ignore' });
        const timer = setTimeout(() => child.kill('SIGKILL'), BRIEF_TIMEOUT_MS);

        child.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.once('close', () => {
            clearTimeout(timer);
            resolve();
        });
    });

export interface InsideExecDeps {
    /* Where a process of the project runs, after making a running environment ready (`Environments.place`). */
    place(place: { projectId: string; cwd: string }): Promise<PlaceLookup>;
    fsOf(projectId: string): ProjectFs;
    spawn: SpawnLanguageProcess;
    runBriefly?: RunBriefly;
}

/*
 * How a program of a project inside runs: its environment made ready, then each process started by its name on the
 * login PATH inside, through the exec prefix and the boot script, its variables on the first line of stdin as a chat's
 * are. A stop of the exec client does not reach inside, so a kill also stops the noted pid through a second exec.
 */
export async function insideExec(deps: InsideExecDeps, projectId: string, folder: string): Promise<InsideExec> {
    const lookup = await deps.place({ projectId, cwd: folder });

    if (lookup.kind === 'blocked') {
        throw new Error(lookup.reason);
    }
    if (lookup.kind === 'machine') {
        throw new Error('The project no longer lives inside an environment');
    }

    const { placement } = lookup;

    return {
        title: placement.title,
        find: (wanted) => findInside(deps.fsOf(projectId), lookup, wanted),
        spawn: (spec) => spawnInside(lookup, spec, deps.spawn, deps.runBriefly ?? runBriefly)
    };
}

async function findInside(fs: ProjectFs, { cwd, placement }: InsideLookup, wanted: readonly WantedProgram[]): Promise<Set<LanguageServerId>> {
    const programs = wanted.map(({ program }) => program);
    const ran = await fs.spawn(['sh', '-c', FIND_PROGRAMS_SCRIPT, 'ruimte', placement.path, ...programs], { cwd, timeoutMs: BRIEF_TIMEOUT_MS });

    if (ran.code !== 0) {
        throw new Error(`looking for its language servers failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
    }

    const lines = new Set(Buffer.from(ran.stdout).toString('utf8').split('\n'));
    const found = wanted.filter((_, at) => lines.has(String(at)));
    // A name another program carries too counts only when that program says it is the server.
    const own = await Promise.all(found.map(async ({ program, identity }) => identity === undefined || saysItIs(fs, cwd, placement.path, program, identity)));

    return new Set(found.filter((_, at) => own[at]).map(({ server }) => server));
}

/* Whether a program on the login PATH inside prints what the server it is named for prints for `--version`. */
async function saysItIs(fs: ProjectFs, cwd: string, loginPath: string, program: string, identity: RegExp): Promise<boolean> {
    const ran = await fs
        .spawn(['sh', '-c', 'PATH=${1:-$PATH}; export PATH; shift; exec "$@"', 'ruimte', loginPath, program, '--version'], { cwd, timeoutMs: BRIEF_TIMEOUT_MS })
        .catch(() => null);

    return ran !== null && ran.code === 0 && identity.test(Buffer.from(ran.stdout).toString('utf8'));
}

/* One process inside, as a language server speaks over it: its stdio is the exec client's. */
export function spawnInside(lookup: InsideLookup, spec: LanguageProcessSpec, spawn: SpawnLanguageProcess, run: RunBriefly): LanguageChild {
    const { placement } = lookup;
    const pidFile = pidFileOf(`lsp-${randomBytes(6).toString('hex')}`);
    const command = insideCommand(
        placement.pipe,
        bootArgs('stdin', pidFile, lookup.cwd, { kind: 'argv', argv: [spec.command, ...spec.args] }),
        placement.joinsArguments
    );
    // Only what the kind sets goes inside; a host path in it maps through a mount or stays out, and the PATH is the login shell's there.
    const env = { ...forwardedEnv(spec.env, {}, placement.mounts, lookup.roots), ...(placement.path === '' ? {} : { PATH: placement.path }) };
    // A path inside means nothing on the machine, where the exec client runs.
    const hostCwd = lookup.hostCwd ?? process.cwd();
    const child = spawn({ command: command[0]!, args: command.slice(1), cwd: hostCwd, env: {}, input: stdinLine(env) });
    // A removal that ran beside a stop could take the pid before the kill read it, so they run one after another.
    let queue: Promise<void> = Promise.resolve();
    const next = (argv: readonly string[], what: string): void => {
        queue = queue.then(() =>
            bestEffort(`Trying to ${what} inside ${placement.title}`, run(insideCommand(placement.pipe, argv, placement.joinsArguments), hostCwd))
        );
    };

    void child.exited.then(() => next(removeArgs(pidFile), 'remove the pid file of a language server'));

    return {
        transport: child.transport,
        onStderr: (listener) => child.onStderr(listener),
        exited: child.exited,
        kill: (signal) => {
            next(stopArgs(pidFile, signal === 'SIGKILL' ? 'KILL' : 'TERM'), 'stop a language server');
            child.kill(signal);
        }
    };
}

export interface EnvironmentLanguageDeps extends Omit<InsideExecDeps, 'fsOf'> {
    locationOf(projectId: string): { environment: string; instance: string; title: string } | null;
    fsOf(projectId: string): ProjectFs;
    /* The worktrees of agents of a repository, read with git on whatever executor is in effect (`onGit`). */
    agentWorktrees(folder: string): Promise<{ main: string; paths: string[] } | null>;
    onReadyChange: LanguageInside['onReadyChange'];
}

/* The language host's view of the environments: projects inside, their files and how to run a server there. */
export function environmentLanguage(deps: EnvironmentLanguageDeps): LanguageInside {
    return {
        locationOf: (projectId) => {
            const location = deps.locationOf(projectId);

            return location === null ? null : { key: `${location.environment}/${location.instance}`, title: location.title };
        },
        fsOf: (projectId) => deps.fsOf(projectId),
        agentWorktrees: (projectId, folder) => onGit(gitExecutorOn(deps.fsOf(projectId)), () => deps.agentWorktrees(folder)),
        exec: (projectId, folder) => insideExec(deps, projectId, folder),
        onReadyChange: (listener) => deps.onReadyChange(listener)
    };
}
