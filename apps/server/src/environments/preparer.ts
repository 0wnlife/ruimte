import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import type { AgentKind } from '@ruimte/contracts';
import { defaultConfigFolder, hookPathIn, mergeHooks } from '../agents/install.ts';
import type { AgentsInside } from './agents-inside.ts';
import { hooksInput, insideCommand, insidePath, PREPARE_SCRIPT, preparedOf, WRITE_HOOKS_SCRIPT, type Mount } from './boot.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { InsideExec, Placement } from './placement.ts';
import type { EnvironmentProvider, EnvironmentTarget } from './provider.ts';
import { Relay, relayGuestArgs, SharedRelays, type RelayLease } from './relay.ts';

// The CLIs whose hooks go inside whether their folder is there yet; another one's only where its folder already is.
const ALWAYS_HOOKED: readonly AgentKind[] = ['claude', 'codex'];
const HOOKED: readonly AgentKind[] = ['claude', 'codex', 'grok', 'copilot', 'antigravity'];

export interface Prepared {
    // Replaced, not changed, when an install finds a CLI it did not have, so a process placed before keeps what it was given.
    placement: Placement;
    // Its hold on the relay of its network inside, which other placements in that network share.
    relay: RelayLease | null;
    // The home folder inside of the user processes run as.
    home: string;
    // The network its services listen on: `machine` where it shares the machine's, else one two placements in it have in common.
    network: string;
    // The provider's `instance` it was made with.
    instance: number;
}

// How often a settings file that changes meanwhile is read again.
const HOOK_ATTEMPTS = 3;

/* The relay a placement holds ended by itself. */
type RelayEnded = (lease: RelayLease, reason: string) => void;

/* Makes a running environment ready for Ruimte's processes: what they need is there, the hooks are written and the relay listens. */
export class EnvironmentPreparer {
    private readonly runner: InsideRunner;
    private readonly agents: AgentsInside;
    private readonly connect: (port: number) => Socket;
    private readonly log: (message: string) => void;
    private readonly relays = new SharedRelays();
    private port: number | null = null;

    constructor(runner: InsideRunner, agents: AgentsInside, connect: (port: number) => Socket, log: (message: string) => void) {
        this.runner = runner;
        this.agents = agents;
        this.connect = connect;
        this.log = log;
    }

    /* The machine's port, known once it serves; the relay carries connections to it. */
    serving(port: number): void {
        this.port = port;
    }

    async prepare(provider: EnvironmentProvider, target: EnvironmentTarget, onRelayEnd: RelayEnded): Promise<Prepared> {
        const [tty, pipe, mounts, network] = await Promise.all([
            provider.exec(target, { tty: true }),
            provider.exec(target, { tty: false }),
            provider.mounts(target),
            provider.network(target)
        ]);

        if (tty.length === 0 || pipe.length === 0) {
            throw new Error(`${provider.title} gave no command to run a program inside`);
        }

        // A project that lives inside is no folder of the machine, so no mount has to show it.
        const shared = target.instance === undefined ? await sharedMounts(target.folder, mounts) : await withRealPaths(mounts);

        if (shared === null) {
            throw new Error(`${provider.title} does not share the project folder ${target.folder}`);
        }

        const exec: InsideExec = { title: provider.title, pipe, joinsArguments: provider.joinsArguments };
        const printed = preparedOf(
            await this.runner.run(exec, ['sh', '-c', PREPARE_SCRIPT, 'ruimte', network === 'isolated' ? 'relay' : 'host', ...this.agents.executables()])
        );
        const lacking = printed.missing.filter((tool) => tool !== 'curl');

        if (lacking.length > 0) {
            throw new Error(`${provider.title} lacks what Ruimte needs inside: ${lacking.join(', ')}`);
        }
        if (printed.missing.includes('curl')) {
            this.log(`${provider.title} has no curl, so the agents inside report no status`);
        }

        const sharesSignIn = target.shares.every((share) => insidePath(share.host, shared) !== null);

        if (!sharesSignIn) {
            this.log(`${provider.title} does not show every account folder of this machine, so the CLIs inside use their own sign-in`);
        }

        await this.installHooks(exec, printed.home);
        // A network not known goes by the exec prefix: the same one leads to the same place.
        const listensOn = network === 'isolated' ? (printed.network ?? JSON.stringify(exec.pipe)) : 'machine';
        const relay = network === 'isolated' ? await this.openRelay(exec, target, listensOn, onRelayEnd) : null;
        const placement: Placement = {
            ...exec,
            environment: provider.id,
            tty,
            mounts: shared,
            path: printed.path,
            clis: new Set(printed.found),
            sharesSignIn,
            holdRelay: () => relay?.join() ?? (() => undefined)
        };

        return { placement, relay, home: printed.home, network: listensOn, instance: provider.instance };
    }

    /* Ends every relay, also those a process inside still holds: the machine they lead to is going away. */
    dispose(): void {
        this.relays.end();
    }

    /*
     * A hold on the relay of the network the placement runs in: the one already there when another placement reached the
     * same `network`, else a new one. An earlier relay may still run there for the processes that hold it.
     */
    private async openRelay(exec: InsideExec, target: EnvironmentTarget, network: string, onRelayEnd: RelayEnded): Promise<RelayLease> {
        const port = this.port;

        if (port === null) {
            throw new Error('The machine is not serving yet');
        }

        // The exec client runs on the machine: in the project folder here, or where the machine runs for a project that lives inside.
        const cwd = target.instance === undefined ? target.folder : process.cwd();
        const lease: RelayLease = this.relays.lease(
            `${port}\0${network}`,
            (onEnd) =>
                new Relay(insideCommand(exec.pipe, relayGuestArgs(port), exec.joinsArguments), cwd, port, {
                    spawn: this.runner.spawn,
                    connect: this.connect,
                    env: this.runner.env,
                    onEnd
                }),
            // Never started again by itself: a guest that keeps failing would loop. The next start that waits asks again.
            (reason) => onRelayEnd(lease, reason)
        );

        try {
            await lease.ready;
        } catch (e) {
            lease.end();
            throw e;
        }

        return lease;
    }

    /* Ruimte's hooks in the CLIs' own folders inside, which a CLI there reads instead of the machine's. */
    private async installHooks(exec: InsideExec, home: string): Promise<void> {
        if (!isAbsolute(home)) {
            throw new Error(`${exec.title} has no home folder for the CLIs' hooks`);
        }

        for (const kind of HOOKED) {
            const folder = defaultConfigFolder(kind, { HOME: home });
            const path = folder === null ? null : hookPathIn(kind, folder);

            if (folder === null || path === null) {
                continue;
            }
            if (
                !ALWAYS_HOOKED.includes(kind) &&
                (await this.runner.run(exec, ['sh', '-c', '[ -d "$1" ] && echo yes; exit 0', 'ruimte', folder])).trim() !== 'yes'
            ) {
                continue;
            }

            await this.mergeHooksInto(exec, kind, path);
        }
    }

    /* A CLI inside may write its settings between the read and the write; the write then changes nothing, and it is read again. */
    private async mergeHooksInto(exec: InsideExec, kind: AgentKind, path: string): Promise<void> {
        for (let attempt = 0; attempt < HOOK_ATTEMPTS; attempt++) {
            const text = await this.runner.run(exec, ['sh', '-c', 'cat "$1" 2>/dev/null; exit 0', 'ruimte', path]);
            let existing: unknown = {};

            try {
                existing = text.trim() === '' ? {} : JSON.parse(text);
            } catch {
                this.log(`${path} inside ${exec.title} is no JSON, so its hooks are left alone`);

                return;
            }

            const merged = mergeHooks(existing, kind);

            if (!merged.changed || merged.refused) {
                return;
            }

            const written = await this.runner.run(
                exec,
                ['sh', '-c', WRITE_HOOKS_SCRIPT, 'ruimte', path],
                hooksInput(text, `${JSON.stringify(merged.config, null, 4)}\n`)
            );

            if (written.trim() !== 'changed') {
                return;
            }
        }
        this.log(`${path} inside ${exec.title} kept changing, so its hooks are left alone`);
    }
}

async function realOrGiven(path: string): Promise<string> {
    return await realpath(path).catch(() => path);
}

/* The mounts, each also with the real path of its folder, which is what a lookup compares (a symlink, such as macOS's `/tmp`). */
async function withRealPaths(mounts: readonly Mount[]): Promise<Mount[]> {
    const shared: Mount[] = [];

    for (const mount of mounts) {
        shared.push(mount);
        const host = await realOrGiven(mount.host);

        if (host !== mount.host) {
            shared.push({ host, inside: mount.inside });
        }
    }

    return shared;
}

/* `withRealPaths` with the project folder as given; null when the folder is not shared at all. */
async function sharedMounts(folder: string, mounts: readonly Mount[]): Promise<Mount[] | null> {
    const shared = await withRealPaths(mounts);

    if (insidePath(folder, shared) !== null) {
        return shared;
    }

    const inside = insidePath(await realOrGiven(folder), shared);

    return inside === null ? null : [...shared, { host: folder, inside }];
}
