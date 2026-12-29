import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import type { StandingInside } from '../disk/standing-inside.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { InsideWork } from './discard-check.ts';
import type { EnvironmentProvider, EnvironmentState } from './provider.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

export interface Spawned {
    options: ChatSpawnOptions;
    written: string[];
    killed: string[];
}

/* What a program inside answers: text that ends it with that exit code, or `relay` for a guest that listens and stays. */
export type Answer = { stdout: string; stderr?: string; code?: number; atOnce?: boolean; after?: Promise<void> } | 'relay';

/* A spawn that runs nothing: each program inside answers what `reply` says for its argv. */
export function fakeSpawn(reply: (argv: string[]) => Answer) {
    const spawned: Spawned[] = [];
    const spawn = (options: ChatSpawnOptions): ChatProcess => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
            start: (start) => {
                controller = start;
            }
        });
        const entry: Spawned = { options, written: [], killed: [] };
        const answer = reply(options.command);
        const encode = (text: string) => new TextEncoder().encode(text);

        spawned.push(entry);
        if (typeof answer === 'object' && answer.atOnce === true) {
            queueMicrotask(() => {
                controller.close();
                options.onExit(answer.code ?? 0);
            });
        } else if (answer === 'relay') {
            // A banner first, which the relay has to skip, then the guest's ready frame.
            queueMicrotask(() => controller.enqueue(encode('Welcome to the container\n{"c":-1,"t":"r"}\n')));
        }

        return {
            pid: 4000 + spawned.length,
            stdin: {
                write: (chunk: string) => entry.written.push(chunk),
                flush: () => undefined,
                end: () => {
                    if (typeof answer !== 'object' || answer.atOnce === true) {
                        return;
                    }
                    const finish = () => {
                        controller.enqueue(encode(answer.stdout));
                        controller.close();
                        queueMicrotask(() => options.onExit(answer.code ?? 0));
                    };

                    if (answer.after === undefined) {
                        finish();
                    } else {
                        void answer.after.then(finish);
                    }
                }
            },
            stdout,
            ...(typeof answer === 'object' && answer.stderr !== undefined ? { stderr: new Blob([answer.stderr]).stream() } : {}),
            kill: (signal) => entry.killed.push(signal)
        };
    };

    return { spawn, spawned };
}

export const INSTALL_LINE = 'curl -fsSL https://claude.ai/install.sh | bash';
export const PREFIX = ['docker', 'exec', '-i'];

export function provider(state: { value: EnvironmentState }, overrides: Partial<EnvironmentProvider> = {}): EnvironmentProvider {
    return {
        id: 'docker/container',
        instance: 1,
        title: 'Docker',
        description: '',
        joinsArguments: false,
        actions: [],
        network: () => Promise.resolve('isolated'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: state.value }),
        control: (_target, action) => {
            state.value = action === 'stop' || action === 'remove' ? 'stopped' : 'running';

            return Promise.resolve();
        },
        exec: (_target, { tty }) => Promise.resolve(tty ? [...PREFIX, '-t', 'box'] : [...PREFIX, 'box']),
        mounts: (target) => Promise.resolve([{ host: target.folder, inside: '/workspaces/app' }]),
        ...overrides
    };
}

/* The script a program inside runs: the argument after `sh -c`, wherever the prefix ends. */
export function scriptOf(argv: string[]): string {
    return argv[argv.indexOf('-c') + 1] ?? '';
}

export function insideAnswers(
    missing = '',
    inside: {
        path?: string;
        found?: string;
        afterInstall?: { path?: string; found: string };
        network?: string;
        container?: string;
        standing?: StandingInside;
    } = {}
): (argv: string[]) => Answer {
    let installed = false;

    return (argv) => {
        // The whole line, so a prefix that joins its arguments into one, as ssh does, answers the same.
        const script = argv.join(' ');

        if (script.includes('ruimte-relay')) {
            return 'relay';
        }
        // One answer for as many worktrees as may be asked about.
        if (script.includes('ruimte-standing')) {
            return { stdout: `${inside.standing ?? 'stands'}\n`.repeat(500) };
        }
        if (script.includes('ruimte-stop')) {
            return { stdout: 'gone' };
        }
        if (script.includes('missing=')) {
            return { stdout: `/home/dev\n${missing}\n${inside.path ?? ''}\n${inside.found ?? ''}\n${inside.network ?? ''}\n${inside.container ?? ''}` };
        }
        if (script.includes(INSTALL_LINE)) {
            installed = true;
            return { stdout: '' };
        }
        if (script.includes('ruimte-path=')) {
            const after = installed ? inside.afterInstall : undefined;
            return { stdout: `${after?.path ?? inside.path ?? ''}\n${after?.found ?? inside.found ?? ''}\n` };
        }
        if (script.includes('ruimte-env.XXXXXX')) {
            return { stdout: '/tmp/ruimte-env.abc' };
        }
        return { stdout: '' };
    };
}

/* Projects that hold no work inside, but for what a test says. */
export function noWork(overrides: Partial<InsideWork> = {}): InsideWork {
    return {
        nameOf: async (projectId) => projectId,
        worktreesInside: async () => ({ looked: [], withWork: [] }),
        forgetGone: async () => undefined,
        hasAgentInTurn: () => false,
        ...overrides
    };
}

/* A file guest over a file system in memory, which a test ends. */
export class FakeGuest extends FakeProjectFs {
    private readonly ending = Promise.withResolvers<string>();
    readonly ended = this.ending.promise;
    readonly allowed: string[][] = [];
    /* The ports a server inside listens on. */
    readonly listening = new Set<number>();
    ends = 0;

    end(): void {
        this.ends += 1;
        this.ending.resolve('it was ended');
    }

    async allow(roots: readonly string[]): Promise<readonly string[]> {
        this.allowed.push([...roots]);

        return roots;
    }

    async connects(_host: string, port: number): Promise<boolean> {
        return this.listening.has(port);
    }

    endBy(reason: string): void {
        this.ending.resolve(reason);
    }
}
