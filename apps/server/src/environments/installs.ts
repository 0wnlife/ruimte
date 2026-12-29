import { stripVTControlCharacters } from 'node:util';
import { CodedError } from '@adecore/agents';
import type { SpawnChatProcess } from '@adecore/agents/chat';
import type { EnvironmentInstall } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { errorText } from '../error-text.ts';
import type { AgentsInside } from './agents-inside.ts';
import { bootArgs, FIND_CLIS_SCRIPT, foundClisOf, insideCommand, stdinLine } from './boot.ts';
import { lastOf, shortDetail } from './bounded-output.ts';
import { insideProcess } from './inside-process.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { Placement } from './placement.ts';
import type { AgentCli } from './provider.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

// An installer downloads the CLI first, so it gets far longer than a program of Ruimte's own.
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
// How much of what an installer writes is kept, for the reason when it fails.
const MAX_SAID_LENGTH = 8 * 1024;

/* What an install needs of the environments: where the project's one is now, and who hears how it ended. */
export interface InstallHost {
    /* The project's placement once nothing is making one ready any more; undefined while its environment is not ready. */
    settled(projectId: string): Promise<Placement | undefined>;
    /* Puts `next` in the place of `placement`; false when the project has another one by now. */
    replace(projectId: string, placement: Placement, next: Placement): boolean;
    /* The project's install or its CLIs changed. */
    changed(projectId: string): void;
}

/* One install, told from a later one of the same project by its identity. */
interface Install {
    status: EnvironmentInstall;
    stop(): Promise<unknown>;
}

/* An installer that runs inside. */
interface Installer {
    // The last of what it said; rejects with why it failed.
    readonly ended: Promise<string>;
    /* `left` when something of it may still run inside. */
    stop(): Promise<'gone' | 'left'>;
}

/* The CLIs being installed inside environments, one at a time per project, and the last one of each that failed. */
export class EnvironmentInstalls {
    private readonly runner: InsideRunner;
    private readonly agents: AgentsInside;
    private readonly host: InstallHost;
    private readonly installs = new Map<string, Install>();

    constructor(runner: InsideRunner, agents: AgentsInside, host: InstallHost) {
        this.runner = runner;
        this.agents = agents;
        this.host = host;
    }

    of(projectId: string): EnvironmentInstall | undefined {
        return this.installs.get(projectId)?.status;
    }

    /* Starts the CLI's own installer in the project's ready environment; how it ends is told by `changed`. */
    start(projectId: string, kind: string, placement: Placement | undefined): void {
        const cli = this.agents.cliOf(kind);
        const running = this.of(projectId);

        if (cli === null) {
            throw new CodedError('environment-cli-unknown', `Ruimte drives no CLI ${kind}, so it has nothing to install inside an environment`);
        }

        const line = this.agents.installLineOf(cli);

        if (line === null) {
            throw new CodedError(
                'environment-cli-not-installable',
                `Ruimte has no way to install ${cli.title} inside an environment: its provider gives no install line that runs on Linux, and ${cli.executable} on this machine is not from an npm package. Install it there by hand.`
            );
        }
        if (placement === undefined) {
            throw new CodedError('environment-not-ready', 'The environment is not ready; start it first');
        }
        if (running?.state === 'installing') {
            throw new CodedError('environment-busy', `${this.agents.cliOf(running.kind)?.title ?? 'A CLI'} is already being installed`);
        }

        const installer = this.run(placement, cli, line);
        const install: Install = { status: { kind, state: 'installing' }, stop: installer.stop };

        this.installs.set(projectId, install);
        void bestEffort(`Installing ${cli.title} inside ${placement.title}`, this.finish(projectId, install, cli, installer));
    }

    /* The project's environment is another one from now on, or went away: its installer ends inside too, and nobody hears of it. */
    stop(projectId: string): void {
        const install = this.installs.get(projectId);

        this.installs.delete(projectId);
        if (install?.status.state === 'installing') {
            void install.stop();
        }
    }

    dispose(): void {
        for (const projectId of [...this.installs.keys()]) {
            this.stop(projectId);
        }
    }

    private async finish(projectId: string, install: Install, cli: AgentCli, installer: Installer): Promise<void> {
        const current = (): boolean => this.installs.get(projectId) === install;
        let said = '';
        let failure: string | null = null;

        try {
            said = await installer.ended;
        } catch (e) {
            failure = errorText(e);
        }

        // The environment may be made ready again meanwhile, with what it looked for before this install ended.
        while (current()) {
            const placement = await this.host.settled(projectId);

            // Not ready any more: the CLIs are looked for when it is made ready again.
            if (placement === undefined || !current()) {
                break;
            }

            let found = { path: placement.path, clis: placement.clis };

            try {
                found = await this.look(placement);
            } catch (e) {
                failure ??= errorText(e);
            }
            if (!current()) {
                return;
            }
            if (this.host.replace(projectId, placement, { ...placement, ...found })) {
                if (failure === null && !found.clis.has(cli.executable)) {
                    // `curl | bash` ends well when curl failed, so what it said is the only sign of why.
                    failure = `The installer ended, but ${cli.executable} is not on the PATH inside ${placement.title}${said === '' ? '' : `: ${said}`}`;
                }
                break;
            }
        }
        if (!current()) {
            return;
        }
        if (failure === null) {
            this.installs.delete(projectId);
        } else {
            install.status = { kind: cli.kind, state: 'failed', detail: shortDetail(failure) };
        }
        this.host.changed(projectId);
    }

    /* The PATH is read again too, since an installer may add a folder of its own to the login profile. */
    private async look(placement: Placement): Promise<{ path: string; clis: ReadonlySet<string> }> {
        const { path, found } = foundClisOf(await this.runner.run(placement, ['sh', '-c', FIND_CLIS_SCRIPT, 'ruimte', ...this.agents.executables()]));

        return { path: path === '' ? placement.path : path, clis: new Set(found) };
    }

    /*
     * Runs the line with the PATH a person's shell inside has, in the folder the exec starts in. It is noted inside as every
     * process there, so a stop ends the installer itself and not only the exec client on the machine.
     */
    private run(placement: Placement, cli: AgentCli, line: string): Installer {
        const inside = insideProcess(`install-${cli.kind}`, (argv) => this.runner.run(placement, argv));
        const { promise: ended, resolve, reject } = Promise.withResolvers<string>();
        let exited = false;
        // The stop at the deadline ends the exec client too, whose exit is then no news of its own.
        let late = false;
        let child: ChatProcess | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let output: Promise<[string, string]> = Promise.resolve(['', '']);

        const fail = (reason: unknown): void => {
            if (!late) {
                clearTimeout(timer);
                reject(reason);
            }
        };
        const stop = async (): Promise<'gone' | 'left'> => {
            clearTimeout(timer);
            const answer = await inside.stop();

            if (!exited) {
                child?.kill('SIGKILL');
            }

            return answer;
        };

        try {
            child = this.runner.spawn({
                command: insideCommand(
                    placement.pipe,
                    bootArgs('stdin', inside.pidFile, '.', { kind: 'argv', argv: ['sh', '-c', line] }),
                    placement.joinsArguments
                ),
                cwd: process.cwd(),
                env: this.runner.env,
                onExit: (code) => {
                    exited = true;
                    void inside.ended();
                    // The deadline holds until the pipes end too: what the installer left in the background may keep them open.
                    void output.then(([stdout, stderr]) => {
                        if (late) {
                            return;
                        }
                        clearTimeout(timer);
                        const said = lastLines(stderr) || lastLines(stdout);

                        if (code === 0) {
                            resolve(said);
                        } else {
                            reject(new Error(`The installer of ${cli.title} ended with ${code ?? 'a signal'}${said === '' ? '' : `: ${said}`}`));
                        }
                    }, fail);
                },
                onError: (error) => {
                    exited = true;
                    fail(error);
                }
            });
        } catch (e) {
            exited = true;
            reject(e);

            return { ended, stop };
        }

        output = Promise.all([lastOf(child.stdout, MAX_SAID_LENGTH), child.stderr === undefined ? '' : lastOf(child.stderr, MAX_SAID_LENGTH)]);
        output.catch(() => undefined);
        timer = setTimeout(() => {
            late = true;
            // Told only once the stop inside answered, so another try runs beside it only where that stop could not end it.
            void stop().then((answer) => {
                const left = answer === 'left' ? '. Something it started may still run inside' : '';

                reject(new Error(`The installer of ${cli.title} did not end within ${INSTALL_TIMEOUT_MS / 60_000} minutes${left}`));
            }, reject);
        }, INSTALL_TIMEOUT_MS);
        child.stdin.write(stdinLine(placement.path === '' ? {} : { PATH: placement.path }));
        child.stdin.end();

        return { ended, stop };
    }
}

/* The last lines a terminal would show of it: a progress bar redraws its line with a carriage return, and only the last draw counts. */
function lastLines(text: string): string {
    return stripVTControlCharacters(text)
        .split('\n')
        .map((line) => line.trimEnd().split('\r').at(-1)!.trim())
        .filter((line) => line !== '')
        .slice(-3)
        .join(' ');
}
