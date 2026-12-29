import type { RequestHandler, ServerCapabilities } from '@adecore/lsp';
import { createMemoryTransportPair, FakeLanguageServer } from '@adecore/lsp/testing';
import { readAll, type SpawnOptions, type SpawnResult } from '../disk/project-fs.ts';
import type { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { Timers } from '../timers.ts';
import { DISCARD_SCRIPT, EXISTS_SCRIPT, HOME_SCRIPT, RUNTIME_SCRIPT, STAGE_SCRIPT } from './inside-stubs.ts';
import { KIND_PROFILES } from './profiles.ts';
import type { LanguageChild, LanguageExit, LanguageProcessSpec, SpawnLanguageProcess } from './runtime.ts';

export const FULL_CAPABILITIES: ServerCapabilities = {
    textDocumentSync: 2,
    hoverProvider: true,
    completionProvider: { resolveProvider: true, triggerCharacters: ['.'] },
    renameProvider: { prepareProvider: true },
    inlayHintProvider: true,
    executeCommandProvider: { commands: ['fix.all'] }
};

export interface FakeProcess {
    readonly spec: LanguageProcessSpec;
    /* Which component (`typescript`, `vue`, `css`, ...), read off the script it was started with. */
    readonly name: string;
    readonly server: FakeLanguageServer;
    readonly kills: string[];
    /* Ignores a SIGTERM, so only a SIGKILL ends it. */
    stubborn: boolean;
    say(text: string): void;
    crash(code?: number): Promise<void>;
}

export interface FakeSpawner {
    spawn: SpawnLanguageProcess;
    processes: FakeProcess[];
    /* The processes of a component, in the order they were started. */
    of(name: string): FakeProcess[];
}

function nameOf(spec: LanguageProcessSpec): string {
    // Read with forward slashes, since the daemon joins the paths of a spec in the form of its platform.
    const command = spec.command.replaceAll('\\', '/');
    const args = spec.args.map((arg) => arg.replaceAll('\\', '/'));
    // The install directory (`<kind>/versions/<id>`) names the kind, which tells apart processes that run the same script, like the sidecar of TypeScript and the TypeScript server of Vue.
    const kind = args.map((arg) => /\/([^/]+)\/(?:versions\/[^/]+\/)?node_modules\//.exec(arg)?.[1]).find((name) => name !== undefined);
    const profiles = kind !== undefined && kind in KIND_PROFILES ? [KIND_PROFILES[kind as keyof typeof KIND_PROFILES]] : Object.values(KIND_PROFILES);
    // A native server is its own command, with `.exe` on Windows, and a server of a person's own is named by it.
    return (
        profiles
            .flatMap((profile) => profile.components)
            .find(
                (component) =>
                    command.endsWith(component.entry) || command.endsWith(`${component.entry}.exe`) || args.some((arg) => arg.endsWith(component.entry))
            )?.name ?? spec.command
    );
}

/*
 * Starts no process: every `spawn` is a fake language server on the far end of an in-memory transport.
 * The components in `silent` never answer their handshake, and `handlers` answer requests from the first one on.
 */
export function fakeSpawner(
    capabilities: Partial<Record<string, ServerCapabilities>> = {},
    silent: readonly string[] = [],
    handlers: Partial<Record<string, Record<string, RequestHandler>>> = {}
): FakeSpawner {
    const processes: FakeProcess[] = [];
    const spawn: SpawnLanguageProcess = (spec) => {
        const name = nameOf(spec);
        const [clientSide, serverSide] = createMemoryTransportPair();
        const server = new FakeLanguageServer(serverSide, {
            capabilities: capabilities[name] ?? FULL_CAPABILITIES,
            silent: silent.includes(name),
            handlers: handlers[name]
        });
        const stderrListeners: ((text: string) => void)[] = [];
        const { promise: exited, resolve: resolveExit } = Promise.withResolvers<LanguageExit>();
        const kills: string[] = [];
        const child: LanguageChild = {
            transport: clientSide,
            onStderr: (listener) => {
                stderrListeners.push(listener);
            },
            exited,
            kill: (signal) => {
                kills.push(signal);
                if (!fake.stubborn || signal === 'SIGKILL') {
                    resolveExit({ code: null, signal });
                    void clientSide.close();
                }
            }
        };
        const fake: FakeProcess = {
            spec,
            name,
            server,
            kills,
            stubborn: false,
            say: (text) => stderrListeners.forEach((listener) => listener(text)),
            crash: async (code = 1) => {
                resolveExit({ code, signal: null });
                await clientSide.close();
            }
        };
        processes.push(fake);
        return child;
    };
    return { spawn, processes, of: (name) => processes.filter((process) => process.name === name) };
}

/* A clock that fires only when a test says so. */
export class ManualClock implements Timers {
    private readonly timers = new Set<() => void>();

    set(run: () => void): () => void {
        this.timers.add(run);
        return () => this.timers.delete(run);
    }

    get pending(): number {
        return this.timers.size;
    }

    fire(): void {
        for (const run of [...this.timers]) {
            this.timers.delete(run);
            run();
        }
    }
}

export { settle } from '../testing/settle.ts';

/*
 * Answers the short programs `InsideStubs` runs inside as they would, against the fake file system itself, so a test
 * reads the copied stubs where the server would. `fail` makes the run of one script exit 1.
 */
export function fakeStubScripts(
    fs: () => FakeProjectFs,
    home: string,
    fail?: string
): (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult> {
    let staged = 0;
    const ok = (stdout = ''): SpawnResult => ({ code: 0, stdout: new TextEncoder().encode(stdout), stderr: '' });

    return async (argv, options) => {
        const [, , script, , ...args] = argv;
        if (script === fail) {
            return { code: 1, stdout: new Uint8Array(), stderr: 'no room' };
        }
        if (script === HOME_SCRIPT) {
            return ok(home);
        }
        if (script === EXISTS_SCRIPT) {
            return ok(fs().exists(args[0]!) ? 'yes' : '');
        }
        if (script === STAGE_SCRIPT) {
            const staging = `${args[0]}/.partial-${++staged}`;
            await fs().mkdir(staging, { recursive: true });
            await fs().mkdir(args[1]!, { recursive: true });
            return ok(`${staging}\n`);
        }
        if (script === DISCARD_SCRIPT) {
            await fs()
                .deleteTree(args[0]!)
                .catch(() => undefined);
            return ok();
        }
        if (script === RUNTIME_SCRIPT) {
            const [, mode, dir, target] = args;
            if (mode === 'finish') {
                // Another start that got there first keeps its copy, as the rename inside does.
                await (fs().exists(target!) ? fs().deleteTree(dir!) : fs().rename(dir!, target!));
                return ok();
            }
            const all = Buffer.from(options.stdin as Uint8Array);
            const end = all.indexOf(10);
            let offset = end + 1;
            for (const [name, size, append] of JSON.parse(all.subarray(0, end).toString('utf8')) as Array<[string, number, boolean]>) {
                const bytes = all.subarray(offset, offset + size);
                const path = `${dir}/${name}`;
                offset += size;
                await fs().mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
                const before = append ? await readAll(fs(), path, Number.MAX_SAFE_INTEGER) : new Uint8Array();
                await fs().write(path, Buffer.concat([before, bytes]), { atomic: false });
            }
            return ok();
        }
        return { code: 127, stdout: new Uint8Array(), stderr: `nothing answers ${script}` };
    };
}
