import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import type { AgentKind } from '@ruimte/contracts';
import { mergeHooks, posixHookPlace } from '../agents/install.ts';
import { gitFolderOf } from '../disk/machine-start.ts';
import { projectKey } from '../disk/place-key.ts';
import type { AgentsInside } from './agents-inside.ts';
import { hooksInput, insideCommand, insidePath, mountOf, PREPARE_SCRIPT, preparedOf, WRITE_HOOKS_SCRIPT, type Mount } from './boot.ts';
import type { InsideRunner } from './inside-runner.ts';
import { PathMap } from './path-map.ts';
import type { InsideExec, Placement } from './placement.ts';
import type { EnvironmentProvider, EnvironmentTarget } from './provider.ts';
import { Relay, relayGuestArgs, SharedRelays, type RelayLease } from './relay.ts';

// The CLIs whose hooks go inside whether their folder is there yet; another one's only where its folder already is.
const ALWAYS_HOOKED: readonly AgentKind[] = ['claude', 'codex'];
const HOOKED: readonly AgentKind[] = ['claude', 'codex', 'grok', 'copilot', 'antigravity'];

/* The network of this machine, as `Prepared.network` names it. */
export const MACHINE_NETWORK = 'machine';

export interface Prepared {
    // Replaced, not changed, when an install finds a CLI it did not have, so a process placed before keeps what it was given.
    placement: Placement;
    // Its hold on the relay of its network inside, which other placements in that network share.
    relay: RelayLease | null;
    // The home folder inside of the user processes run as.
    home: string;
    // The network its servers listen on: `machine` where it shares the machine's, else what two placements in one have in common.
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

    /* `onMounts` hears the mounts as soon as they are known, also when what follows fails: a process inside can write them by then. */
    async prepare(
        provider: EnvironmentProvider,
        target: EnvironmentTarget,
        onMounts: (mounts: readonly Mount[]) => void,
        onRelayEnd: RelayEnded
    ): Promise<Prepared> {
        const [tty, pipe, mounts, network] = await Promise.all([
            provider.exec(target, { tty: true }),
            provider.exec(target, { tty: false }),
            provider.mounts(target).then((known) => {
                onMounts(known);

                return known;
            }),
            provider.network(target)
        ]);

        if (tty.length === 0 || pipe.length === 0) {
            throw new Error(`${provider.title} gave no command to run a program inside`);
        }
        const shared = await sharedMounts(target.folder, mounts);

        if (shared === null) {
            throw new Error(`${provider.title} does not share the project folder ${target.folder}`);
        }

        for (const own of new Set([target.folder, (await gitFolderOf(target.folder)) ?? target.folder])) {
            if (mountOf(own, shared)?.mount.as === 'copy') {
                throw new Error(
                    `${provider.title} has only a copy of ${own}. The files and commits of a project stay on this machine, so share the folder itself and not a copy.`
                );
            }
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
        const listensOn = network === 'isolated' ? (printed.network ?? JSON.stringify(exec.pipe)) : MACHINE_NETWORK;
        const relay = network === 'isolated' ? await this.openRelay(exec, target, listensOn, onRelayEnd) : null;
        const placement: Placement = {
            ...exec,
            environment: provider.id,
            container: printed.container,
            tty,
            // Every folder both as the provider named it and as its real path, since a lookup compares real paths.
            paths: new PathMap(projectKey(target.projectId), shared),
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

        const lease: RelayLease = this.relays.lease(
            `${port}\0${network}`,
            (onEnd) =>
                new Relay(insideCommand(exec.pipe, relayGuestArgs(port), exec.joinsArguments), target.folder, port, {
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
        if (!home.startsWith('/')) {
            throw new Error(`${exec.title} has no home folder for the CLIs' hooks`);
        }

        for (const kind of HOOKED) {
            const place = posixHookPlace(kind, home);

            if (place === null) {
                continue;
            }
            if (
                !ALWAYS_HOOKED.includes(kind) &&
                (await this.runner.run(exec, ['sh', '-c', '[ -d "$1" ] && echo yes; exit 0', 'ruimte', place.folder])).trim() !== 'yes'
            ) {
                continue;
            }

            await this.mergeHooksInto(exec, kind, place.path);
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

/*
 * The mounts, each also with the real path of its folder, which is what a lookup compares (a symlink, such as macOS's
 * `/tmp`), and the project folder as given; null when the folder is not shared at all.
 */
async function sharedMounts(folder: string, mounts: readonly Mount[]): Promise<Mount[] | null> {
    const real = (path: string): Promise<string> => realpath(path).catch(() => path);
    const shared: Mount[] = [];

    for (const mount of mounts) {
        shared.push(mount);
        const host = await real(mount.host);

        if (host !== mount.host) {
            shared.push({ ...mount, host });
        }
    }
    if (insidePath(folder, shared) !== null) {
        return shared;
    }

    const found = await real(folder);
    const inside = insidePath(found, shared);

    return inside === null ? null : [...shared, { ...mountOf(found, shared)?.mount, host: folder, inside }];
}
