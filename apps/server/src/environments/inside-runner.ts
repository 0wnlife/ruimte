import type { SpawnChatProcess } from '@adecore/agents/chat';
import { bestEffort } from '../best-effort.ts';
import { insideCommand } from './boot.ts';
import type { Placement } from './placement.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

// One short program inside; an exec that hangs, or an ssh that asks for a password, must not hold a start forever.
const RUN_TIMEOUT_MS = 15_000;

/* Runs Ruimte's own short programs inside an environment. */
export class InsideRunner {
    readonly spawn: SpawnChatProcess;
    // What an exec client on the machine runs with: the machine's own variables, never those of the process inside.
    readonly env: Record<string, string>;

    constructor(spawn: SpawnChatProcess, machineEnv: Readonly<Record<string, string | undefined>>) {
        this.spawn = spawn;
        this.env = Object.fromEntries(Object.entries(machineEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    }

    /* A program inside whose failure only goes to the log, such as a stop or a cleanup. */
    attempt(placement: Placement, argv: readonly string[], what: string): Promise<void> {
        return bestEffort(`Trying to ${what} inside ${placement.title}`, this.run(placement, argv));
    }

    /* One short program inside, with its stdout whole; killed past `RUN_TIMEOUT_MS`, and its error carries what it said. */
    run(placement: Placement, argv: readonly string[], input?: string): Promise<string> {
        return new Promise((done, failed) => {
            let child: ChatProcess;
            let collected: Promise<[string, string]> = Promise.resolve(['', '']);
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                failed(new Error(`${argv[0]} inside ${placement.title} did not end in time`));
            }, RUN_TIMEOUT_MS);

            try {
                child = this.spawn({
                    command: insideCommand(placement.pipe, argv, placement.joinsArguments),
                    cwd: process.cwd(),
                    env: this.env,
                    onExit: (code) => {
                        // The deadline holds until the pipes end too: a background child inside may keep them open.
                        void collected.then(([stdout, stderr]) => {
                            clearTimeout(timer);
                            const said = stderr.trim().split('\n').slice(-3).join(' ');

                            if (code === 0) {
                                done(stdout);
                            } else {
                                failed(new Error(`${argv[0]} inside ${placement.title} ended with ${code ?? 'a signal'}${said === '' ? '' : `: ${said}`}`));
                            }
                        });
                    },
                    onError: (error) => {
                        clearTimeout(timer);
                        failed(error);
                    }
                });
            } catch (e) {
                clearTimeout(timer);
                failed(e);

                return;
            }

            collected = Promise.all([new Response(child.stdout).text(), child.stderr === undefined ? '' : new Response(child.stderr).text()]);

            if (input !== undefined) {
                child.stdin.write(input);
            }
            child.stdin.end();
        });
    }
}
