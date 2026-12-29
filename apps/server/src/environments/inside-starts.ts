import { basename, isAbsolute } from 'node:path';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { errorText } from '../error-text.ts';
import type { AgentsInside } from './agents-inside.ts';
import {
    bootArgs,
    exportScript,
    hostFile,
    hostPath,
    INSIDE_TEMP,
    insideArg,
    insideCommand,
    insidePath,
    isHeldInside,
    integrationArgs,
    stdinLine,
    type BootRun,
    type Mount,
    type ShellIntegration,
    type StartVariables
} from './boot.ts';
import { insideProcess, type InsideProcess } from './inside-process.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { LivesInside, PlaceLookup, Placement } from './placement.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/* A terminal inside: its program on the machine, and what reaches the process inside. */
export interface InsideTerminal extends InsideProcess {
    readonly shell: string;
    readonly args: string[];
    // What that program runs with: the machine's own variables, never those of the process inside, which could send it elsewhere.
    readonly env: Record<string, string>;
    // Where its exec client runs on the machine; null for the folder the terminal was asked for, which is one here.
    readonly hostCwd: string | null;
    // The folder here a path inside stands for (`hostPath` in boot.ts), null for one no mount shows. No function at all for a
    // project that lives inside, whose paths there are its own.
    readonly hostPath: ((path: string) => string | null) | null;
    // The file here a path inside names, its links followed; null for one that is not there or leads out of the mounts.
    hostFile(path: string): string | null;
    // The terminal never started: its variable file, which holds its hook token, goes.
    discard(): void;
}

export interface TerminalStart {
    sessionId: string;
    run: BootRun;
    // The kind of the CLI the terminal is started for.
    agent?: string | undefined;
    variables: StartVariables;
    /*
     * More variables of the process inside, which go in as they are. Asked only once the place is known and just before they
     * are written, for a first line whose prompt is taken from where it waits: a start refused earlier leaves it there.
     */
    lateVariables?: (() => Promise<Readonly<Record<string, string>>>) | undefined;
}

type InsideLookup = Extract<PlaceLookup, { kind: 'inside' }>;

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

    /* The program and folder of a terminal inside, its variables going through a file written first. */
    async terminal(lookup: InsideLookup, start: TerminalStart): Promise<InsideTerminal> {
        // A terminal whose exec failed before the boot script ran leaves its variable file; it goes with the pid file.
        const leftovers: string[] = [];
        // Before anything is waited for, so the way back to the machine cannot end while the terminal is placed.
        const process = this.process(start.sessionId, lookup.placement, leftovers);

        try {
            return await this.terminalOf(lookup, start, process, leftovers);
        } catch (e) {
            void process.ended();
            throw e;
        }
    }

    private async terminalOf(
        { placement, cwd, lives }: InsideLookup,
        { run, agent, variables, lateVariables }: TerminalStart,
        process: InsideProcess,
        leftovers: string[]
    ): Promise<InsideTerminal> {
        const cli = agent === undefined ? null : this.agents.cliOf(agent);
        const env = this.agents.insideEnv(variables, cli, placement, lives);
        const file = await this.writeEnvFile(placement, { ...env, ...(await lateVariables?.()) });
        leftovers.push(file);
        const integration = run.kind === 'shell' && run.integration !== undefined ? await this.integrationIn(placement, run.integration) : null;
        const [shell, ...args] = insideCommand(
            placement.tty,
            bootArgs({ file }, process.pidFile, cwd, insideRun(run, placement.mounts, lives), integration),
            placement.joinsArguments
        );

        return {
            ...process,
            shell: shell!,
            args,
            env: { ...this.runner.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
            // It reports its cwd as its mount inside, which the session maps back here through the mounts.
            hostCwd: lives?.hostCwd ?? null,
            hostPath: lives === null ? (path) => hostPath(path, placement.mounts) : null,
            hostFile: (path) => hostFile(path, placement.mounts),
            discard: () => {
                void process.ended();
            }
        };
    }

    /* A chat's CLI inside, on the exec prefix without a tty, with its variables on the first line of stdin. */
    chat({ placement, cwd, lives }: InsideLookup, base: SpawnChatProcess, options: ChatSpawnOptions): ChatProcess {
        const argv = options.command.map((arg) => insideArg(arg, placement.mounts, lives?.folders));
        // The machine may start a CLI by its path here, which is not where the one inside is: that one goes by its name.
        if (argv[0] !== undefined && isAbsolute(argv[0]) && !isHeldInside(argv[0], lives?.folders ?? []) && insidePath(argv[0], placement.mounts) === null) {
            argv[0] = basename(argv[0]);
        }

        const cli = this.agents.cliByExecutable(argv[0]);
        const lacking = this.agents.lacking(placement, cli);

        if (lacking !== null) {
            throw new Error(lacking);
        }

        // Started without a shell, so it gets the PATH a login shell inside has, where a CLI a person installed there is.
        const variables = stdinLine({
            ...this.agents.insideEnv({ base: options.env }, cli, placement, lives),
            ...(placement.path === '' ? {} : { PATH: placement.path })
        });
        const process = this.process('chat', placement);
        let exited = false;
        let child: ChatProcess;

        try {
            child = base({
                ...options,
                cwd: lives?.hostCwd ?? options.cwd,
                command: insideCommand(placement.pipe, bootArgs('stdin', process.pidFile, cwd, { kind: 'argv', argv }), placement.joinsArguments),
                env: this.runner.env,
                onExit: (code, signal) => {
                    exited = true;
                    void process.ended();
                    options.onExit(code, signal);
                }
            });
        } catch (e) {
            void process.ended();
            throw e;
        }

        child.stdin.write(variables);

        return {
            pid: child.pid,
            stdin: child.stdin,
            stdout: child.stdout,
            ...(child.stderr === undefined ? {} : { stderr: child.stderr }),
            kill: (signal) => {
                // The exec client goes last: it may be the only sign the process inside still runs.
                void process.stop(signal === 'SIGKILL' ? { graceMs: 0 } : {}).then(() => {
                    if (!exited) {
                        child.kill(signal);
                    }
                });
            }
        };
    }

    /* A process inside that holds the way back to the machine until it ended; throws when that way is gone. */
    private process(id: string, placement: Placement, leftovers: readonly string[] = []): InsideProcess {
        const release = placement.holdRelay();
        const process = insideProcess(id, (argv) => this.runner.run(placement, argv), leftovers);

        return { ...process, ended: () => process.ended().finally(release) };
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

function insideRun(run: BootRun, mounts: readonly Mount[], lives: LivesInside | null): BootRun {
    return run.kind === 'argv' ? { kind: 'argv', argv: run.argv.map((arg) => insideArg(arg, mounts, lives?.folders)) } : run;
}
