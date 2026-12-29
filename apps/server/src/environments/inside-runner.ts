import type { SpawnChatProcess } from '@adecore/agents/chat';
import { errorText } from '../error-text.ts';
import { insideCommand } from './boot.ts';
import { lastOf, wholeUpTo } from './bounded-output.ts';
import type { InsideExec } from './placement.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

// One short program inside; an exec that hangs, or an ssh that asks for a password, must not hold a start forever.
const RUN_TIMEOUT_MS = 15_000;
// Far above a settings file, the largest thing read from inside. What a program there writes is not the machine's to trust.
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_LENGTH = 8 * 1024;

/* Runs Ruimte's own short programs inside an environment. */
export class InsideRunner {
    readonly spawn: SpawnChatProcess;
    // What an exec client on the machine runs with: the machine's own variables, never those of the process inside.
    readonly env: Record<string, string>;

    constructor(spawn: SpawnChatProcess, machineEnv: Readonly<Record<string, string | undefined>>) {
        this.spawn = spawn;
        this.env = Object.fromEntries(Object.entries(machineEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    }

    /* One short program inside, with its stdout whole; killed past its time or the output limit, and its error carries what it said. */
    run(exec: InsideExec, argv: readonly string[], input?: string, timeoutMs = RUN_TIMEOUT_MS): Promise<string> {
        return new Promise((done, failed) => {
            let child: ChatProcess;
            let collected: Promise<[string, string]> = Promise.resolve(['', '']);
            const giveUp = (reason: string): void => {
                clearTimeout(timer);
                child.kill('SIGKILL');
                failed(new Error(`${argv[0]} inside ${exec.title} ${reason}`));
            };
            const timer = setTimeout(() => giveUp('did not end in time'), timeoutMs);

            try {
                child = this.spawn({
                    command: insideCommand(exec.pipe, argv, exec.joinsArguments),
                    cwd: process.cwd(),
                    env: this.env,
                    onExit: (code) => {
                        // The deadline holds until the pipes end too: a background child inside may keep them open.
                        void collected.then(
                            ([stdout, stderr]) => {
                                clearTimeout(timer);
                                const said = stderr.trim().split('\n').slice(-3).join(' ');

                                if (code === 0) {
                                    done(stdout);
                                } else {
                                    failed(new Error(`${argv[0]} inside ${exec.title} ended with ${code ?? 'a signal'}${said === '' ? '' : `: ${said}`}`));
                                }
                            },
                            // `giveUp` below told why.
                            () => undefined
                        );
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

            collected = Promise.all([wholeUpTo(child.stdout, MAX_OUTPUT_BYTES), child.stderr === undefined ? '' : lastOf(child.stderr, MAX_ERROR_LENGTH)]);
            collected.catch((e: unknown) => giveUp(errorText(e)));

            if (input !== undefined) {
                child.stdin.write(input);
            }
            child.stdin.end();
        });
    }
}
