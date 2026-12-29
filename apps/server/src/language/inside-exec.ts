import type { LanguageServerId } from '@ruimte/contracts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { bootArgs, insideCommand, insideVariables, stdinLine } from '../environments/boot.ts';
import type { InsideProcess } from '../environments/inside-process.ts';
import { locationKey, type InsideLocation } from '../environments/location.ts';
import type { PlacedStart } from '../environments/place-resolver.ts';
import type { Placement, PlaceLookup } from '../environments/placement.ts';
import { gitExecutorOn, onGit } from '../git/executor.ts';
import type { UntrustedFolders } from '../projects/untrusted.ts';
import type { InsideExec, LanguageInside, WantedProgram } from './inside.ts';
import type { LanguageChild, LanguageProcessSpec, SpawnLanguageProcess } from './runtime.ts';

type InsideLookup = Extract<PlaceLookup, { kind: 'inside' }>;

// A look is one or two short programs inside; one that hangs must not hold the status of every server.
const LOOK_TIMEOUT_MS = 15_000;

/*
 * Which of the programs, `sh -c FIND_PROGRAMS_SCRIPT ruimte <login PATH> [program...]`, that PATH finds now, each by its
 * place in the list on a line of its own, since a person may save a command with a space in it.
 */
export const FIND_PROGRAMS_SCRIPT = [
    'login_path=${1:-$PATH}; shift; at=0',
    'for program in "$@"; do (PATH=$login_path; command -v "$program") >/dev/null 2>&1 && echo "$at"; at=$((at + 1)); done',
    'exit 0'
].join('\n');

export interface InsideExecDeps {
    /* Where a process of the project runs, after making a running environment ready (`Environments.place`). */
    place(start: PlacedStart): Promise<PlaceLookup>;
    /* What stops a process started inside (`Environments.processIn`). */
    processIn(placement: Placement, id: string): InsideProcess;
    fsOf(projectId: string): ProjectFs;
    spawn: SpawnLanguageProcess;
}

/*
 * How a program of a project inside runs: its environment made ready, then each process started by its name on the
 * login PATH inside, through the exec prefix and the boot script, its variables on the first line of stdin as a chat's
 * are. A stop of the exec client does not reach inside, so a kill stops the process there first (`InsideProcess`).
 */
export async function insideExec(deps: InsideExecDeps, projectId: string, folder: string): Promise<InsideExec> {
    const lookup = await deps.place({ owner: { kind: 'project', projectId }, cwd: folder });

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
        spawn: (spec) => spawnInside(lookup, spec, deps)
    };
}

async function findInside(fs: ProjectFs, { cwd, placement }: InsideLookup, wanted: readonly WantedProgram[]): Promise<Set<LanguageServerId>> {
    const programs = wanted.map(({ program }) => program);
    const ran = await fs.spawn(['sh', '-c', FIND_PROGRAMS_SCRIPT, 'ruimte', placement.path, ...programs], { cwd, timeoutMs: LOOK_TIMEOUT_MS });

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
        .spawn(['sh', '-c', 'PATH=${1:-$PATH}; export PATH; shift; exec "$@"', 'ruimte', loginPath, program, '--version'], { cwd, timeoutMs: LOOK_TIMEOUT_MS })
        .catch(() => null);

    return ran !== null && ran.code === 0 && identity.test(Buffer.from(ran.stdout).toString('utf8'));
}

/* One process inside, as a language server speaks over it: its stdio is the exec client's. */
function spawnInside({ placement, cwd, lives }: InsideLookup, spec: LanguageProcessSpec, deps: Pick<InsideExecDeps, 'spawn' | 'processIn'>): LanguageChild {
    // Only what the kind sets goes inside, with the PATH of the login shell there; what a person saved wins over both.
    const env = {
        ...(placement.path === '' ? {} : { PATH: placement.path }),
        ...insideVariables({ base: spec.env, approved: spec.approvedEnv }, {}, placement.mounts, lives?.folders)
    };
    const inside = deps.processIn(placement, 'lsp');
    const command = insideCommand(
        placement.pipe,
        bootArgs('stdin', inside.pidFile, cwd, { kind: 'argv', argv: [spec.command, ...spec.args] }),
        placement.joinsArguments
    );
    let exited = false;
    let child: LanguageChild;

    try {
        // A path inside means nothing on the machine, where the exec client runs.
        child = deps.spawn({ command: command[0]!, args: command.slice(1), cwd: lives?.hostCwd ?? process.cwd(), env: {}, input: stdinLine(env) });
    } catch (e) {
        void inside.ended();
        throw e;
    }
    void child.exited.then(() => {
        exited = true;
        void inside.ended();
    });

    return {
        transport: child.transport,
        onStderr: (listener) => child.onStderr(listener),
        exited: child.exited,
        kill: (signal) => {
            // The exec client goes last: it may be the only way to the process inside.
            void inside.stop(signal === 'SIGKILL' ? { graceMs: 0 } : {}).then(() => {
                if (!exited) {
                    child.kill(signal);
                }
            });
        }
    };
}

export interface EnvironmentLanguageDeps extends InsideExecDeps {
    locationOf(projectId: string): (InsideLocation & { title: string }) | null;
    /* The worktrees of agents of a repository, read with git on whatever executor is in effect (`onGit`). */
    agentWorktrees(folder: string): Promise<{ main: string; paths: string[] } | null>;
    untrusted: Pick<UntrustedFolders, 'follow' | 'inFolder'>;
    onReadyChange: LanguageInside['onReadyChange'];
}

/* A path that cannot be judged counts as untrusted, since a link that would tell may be what hides it. */
async function untrustedInside({ fsOf, locationOf, untrusted }: EnvironmentLanguageDeps, projectId: string, path: string): Promise<boolean> {
    const location = locationOf(projectId);

    if (location === null) {
        return true;
    }

    let fs: ProjectFs;

    try {
        fs = fsOf(projectId);
    } catch {
        // Nothing starts there now, and once it is ready every open document is judged anew.
        return untrusted.inFolder(path, locationKey(location));
    }

    try {
        await untrusted.follow(path, fs);
    } catch {
        return true;
    }

    return untrusted.inFolder(path, locationKey(location));
}

/* The language host's view of the environments: projects inside, their files and how to run a server there. */
export function environmentLanguage(deps: EnvironmentLanguageDeps): LanguageInside {
    return {
        locationOf: (projectId) => {
            const location = deps.locationOf(projectId);

            return location === null ? null : { key: locationKey(location), title: location.title };
        },
        fsOf: (projectId) => deps.fsOf(projectId),
        agentWorktrees: (projectId, folder) => onGit(gitExecutorOn(deps.fsOf(projectId)), () => deps.agentWorktrees(folder)),
        untrusted: (projectId, path) => untrustedInside(deps, projectId, path),
        exec: (projectId, folder) => insideExec(deps, projectId, folder),
        onReadyChange: (listener) => deps.onReadyChange(listener)
    };
}
