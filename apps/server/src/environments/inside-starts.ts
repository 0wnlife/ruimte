import { randomBytes } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { errorText } from '../error-text.ts';
import type { AgentsInside } from './agents-inside.ts';
import {
    bootArgs,
    exportScript,
    hostPath,
    INSIDE_TEMP,
    insideArg,
    insideCommand,
    insidePath,
    integrationArgs,
    pidFileOf,
    removeArgs,
    stdinLine,
    stopArgs,
    type BootRun,
    type Mount,
    type ShellIntegration
} from './boot.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { PlaceLookup, Placement } from './placement.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

export type InsideSignal = 'INT' | 'HUP' | 'TERM' | 'KILL';

/* A terminal inside: its program on the machine, and what reaches the process inside. */
export interface InsideTerminal {
    shell: string;
    args: string[];
    // The folder here a path inside stands for (`hostPath` in boot.ts); null for one no mount shows.
    hostPath(path: string): string | null;
    stop(signal: InsideSignal): void;
    // The process inside ended: its pid file goes, so a later stop can never reach another process with that pid.
    ended(): void;
    // The terminal never started: its variable file, which holds its hook token, goes.
    discard(): void;
}

/* Starts terminals and chat CLIs inside an environment, and reaches them there once they run. */
export class InsideStarts {
    private readonly runner: InsideRunner;
    private readonly agents: AgentsInside;
    private readonly log: (message: string) => void;
    // Where each placement holds a shell integration's files, by the script that wrote them; a write that failed is tried again.
    private readonly integrations = new WeakMap<Placement, Map<string, Promise<string | null>>>();

    constructor(runner: InsideRunner, agents: AgentsInside, log: (message: string) => void) {
        this.runner = runner;
        this.agents = agents;
        this.log = log;
    }

    /* The program, folder and variables of a terminal inside, its variables going through a file written first. */
    async terminal(
        lookup: Extract<PlaceLookup, { kind: 'inside' }>,
        sessionId: string,
        env: Readonly<Record<string, string | undefined>>,
        run: BootRun
    ): Promise<InsideTerminal> {
        const { placement } = lookup;
        const file = await this.writeEnvFile(placement, this.agents.insideEnv(env, placement));
        // One file per life of the session: a removal queued by the life before must not take the next one's.
        const pidFile = pidFileOf(`${sessionId}-${randomBytes(4).toString('hex')}`);
        // A terminal whose exec failed before the boot script ran leaves its variable file; it goes with the pid file.
        const stops = this.stopsOf(placement, pidFile, [file]);
        const integration = run.kind === 'shell' && run.integration !== undefined ? await this.integrationIn(placement, run.integration) : null;
        const [shell, ...args] = insideCommand(
            placement.tty,
            bootArgs({ file }, pidFile, lookup.cwd, insideRun(run, placement.mounts), integration),
            placement.joinsArguments
        );

        return {
            shell: shell!,
            args,
            // It reports its cwd as its mount inside, which the session maps back here through the mounts.
            hostPath: (path) => hostPath(path, placement.mounts),
            stop: stops.stop,
            ended: stops.ended,
            discard: () => {
                void this.runner.attempt(placement, removeArgs(file), 'remove a variable file');
            }
        };
    }

    /* A chat's CLI inside, on the exec prefix without a tty, with its variables on the first line of stdin. */
    chat(lookup: Extract<PlaceLookup, { kind: 'inside' }>, base: SpawnChatProcess, options: ChatSpawnOptions): ChatProcess {
        const { placement } = lookup;
        const argv = options.command.map((arg) => insideArg(arg, placement.mounts));
        // The machine may start a CLI by its path here, which is not where the one inside is: that one goes by its name.
        if (argv[0] !== undefined && isAbsolute(argv[0]) && insidePath(argv[0], placement.mounts) === null) {
            argv[0] = basename(argv[0]);
        }

        const lacking = this.agents.lacking(placement, this.agents.cliByExecutable(argv[0]));

        if (lacking !== null) {
            throw new Error(lacking);
        }

        const stops = this.stopsOf(placement, pidFileOf(randomBytes(8).toString('hex')));
        const child = base({
            ...options,
            command: insideCommand(placement.pipe, bootArgs('stdin', stops.pidFile, lookup.cwd, { kind: 'argv', argv }), placement.joinsArguments),
            env: this.runner.env,
            onExit: (code, signal) => {
                stops.ended();
                options.onExit(code, signal);
            }
        });

        // Started without a shell, so it gets the PATH a login shell inside has, where a CLI a person installed there is.
        child.stdin.write(stdinLine({ ...this.agents.insideEnv(options.env, placement), ...(placement.path === '' ? {} : { PATH: placement.path }) }));

        return {
            pid: child.pid,
            stdin: child.stdin,
            stdout: child.stdout,
            ...(child.stderr === undefined ? {} : { stderr: child.stderr }),
            kill: (signal) => {
                stops.stop(signal === 'SIGKILL' ? 'KILL' : 'TERM');
                child.kill(signal);
            }
        };
    }

    /*
     * The stops of one process inside and the removal of its pid file, one after another: the exec client ends at once on
     * a stop, and a removal that ran beside the stop could take the pid before the kill read it.
     */
    private stopsOf(placement: Placement, pidFile: string, leftovers: string[] = []): { pidFile: string; stop(signal: InsideSignal): void; ended(): void } {
        let queue: Promise<void> = Promise.resolve();
        const next = (argv: readonly string[], what: string) => {
            queue = queue.then(() => this.runner.attempt(placement, argv, what));
        };

        return {
            pidFile,
            stop: (signal) => next(stopArgs(pidFile, signal), 'stop a process'),
            ended: () => next(removeArgs(pidFile, ...leftovers), 'remove what it left')
        };
    }

    /*
     * The folder inside that holds a shell integration's files, written once per placement and content; null when they
     * could not be written, and the shell then starts without them, as a shell on the machine whose integration is missing.
     */
    private integrationIn(placement: Placement, integration: ShellIntegration): Promise<string | null> {
        const { argv, input } = integrationArgs(integration);
        const key = argv.join('\0');
        const written = this.integrations.get(placement) ?? new Map<string, Promise<string | null>>();
        this.integrations.set(placement, written);
        const known = written.get(key);

        if (known !== undefined) {
            return known;
        }

        const writing = this.runner.run(placement, argv, input).then(
            (folder) => (folder.trim().startsWith('/') ? folder.trim() : null),
            (e: unknown) => {
                this.log(`Could not put the shell integration inside ${placement.title}: ${errorText(e)}`);
                return null;
            }
        );
        written.set(key, writing);
        void writing.then((folder) => {
            if (folder === null) {
                written.delete(key);
            }
        });

        return writing;
    }

    /* Puts a terminal's variables in a file inside that only its user reads, which the boot script reads and removes. */
    private async writeEnvFile(placement: Placement, env: Readonly<Record<string, string>>): Promise<string> {
        const file = (
            await this.runner.run(
                placement,
                ['sh', '-c', `umask 077; f=$(mktemp "${INSIDE_TEMP}/ruimte-env.XXXXXX") && cat > "$f" && printf %s "$f"`],
                exportScript(env)
            )
        ).trim();

        if (file === '') {
            throw new Error(`Could not hand the variables to ${placement.title}`);
        }

        return file;
    }
}

function insideRun(run: BootRun, mounts: readonly Mount[]): BootRun {
    return run.kind === 'argv' ? { kind: 'argv', argv: run.argv.map((arg) => insideArg(arg, mounts)) } : run;
}
