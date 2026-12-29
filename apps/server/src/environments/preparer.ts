import { realpath } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import type { AgentKind } from '@ruimte/contracts';
import { defaultConfigFolder, hookPathIn, mergeHooks } from '../agents/install.ts';
import type { AgentsInside } from './agents-inside.ts';
import { insideCommand, insidePath, PREPARE_SCRIPT, preparedOf, type Mount } from './boot.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentProvider, EnvironmentTarget } from './provider.ts';
import { Relay, relayGuestArgs, SharedRelays, type RelayLease } from './relay.ts';

// The CLIs whose hooks go inside whether their folder is there yet; another one's only where its folder already is.
const ALWAYS_HOOKED: readonly AgentKind[] = ['claude', 'codex'];
const HOOKED: readonly AgentKind[] = ['claude', 'codex', 'grok', 'copilot', 'antigravity'];

export interface Prepared {
    placement: Placement;
    // Its hold on the relay of its network inside, which other placements in that network share.
    relay: RelayLease | null;
    // The provider's `instance` it was made with.
    instance: number;
}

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
        const shared = await sharedMounts(target.folder, mounts);

        if (shared === null) {
            throw new Error(`${provider.title} does not share the project folder ${target.folder}`);
        }

        const base = { environment: provider.id, title: provider.title, tty, pipe, joinsArguments: provider.joinsArguments, mounts: shared };
        const executables = [...new Set(this.agents.clis().map((cli) => cli.executable))];
        const printed = preparedOf(
            await this.runner.run({ ...base, path: '', clis: new Set(), sharesSignIn: false }, [
                'sh',
                '-c',
                PREPARE_SCRIPT,
                'ruimte',
                network === 'isolated' ? 'relay' : 'host',
                ...executables
            ])
        );
        const lacking = printed.missing.filter((tool) => tool !== 'curl');

        if (lacking.length > 0) {
            throw new Error(`${provider.title} lacks what Ruimte needs inside: ${lacking.join(', ')}`);
        }
        if (printed.missing.includes('curl')) {
            this.log(`${provider.title} has no curl, so the agents inside report no status`);
        }

        const placement: Placement = {
            ...base,
            path: printed.path,
            clis: new Set(printed.found),
            sharesSignIn: target.shares.every((share) => insidePath(share.host, shared) !== null)
        };

        if (!placement.sharesSignIn) {
            this.log(`${provider.title} does not show every account folder of this machine, so the CLIs inside use their own sign-in`);
        }

        await this.installHooks(placement, printed.home);

        return {
            placement,
            relay: network === 'isolated' ? await this.openRelay(placement, target, printed.network, onRelayEnd) : null,
            instance: provider.instance
        };
    }

    /*
     * A hold on the relay of the network the placement runs in: the one already there when another placement reached the
     * same network (`network`, from `PREPARE_SCRIPT`), else a new one; a network not known gets a relay of its own.
     */
    private async openRelay(placement: Placement, target: EnvironmentTarget, network: string | null, onRelayEnd: RelayEnded): Promise<RelayLease> {
        const port = this.port;

        if (port === null) {
            throw new Error('The machine is not serving yet');
        }

        const lease: RelayLease = this.relays.lease(
            network === null ? null : `${port}\0${network}`,
            (onEnd) =>
                new Relay(insideCommand(placement.pipe, relayGuestArgs(port), placement.joinsArguments), target.folder, port, {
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
    private async installHooks(placement: Placement, home: string): Promise<void> {
        if (!isAbsolute(home)) {
            throw new Error(`${placement.title} has no home folder for the CLIs' hooks`);
        }

        for (const kind of HOOKED) {
            const folder = defaultConfigFolder(kind, { HOME: home });
            const path = folder === null ? null : hookPathIn(kind, folder);

            if (folder === null || path === null) {
                continue;
            }
            if (
                !ALWAYS_HOOKED.includes(kind) &&
                (await this.runner.run(placement, ['sh', '-c', '[ -d "$1" ] && echo yes; exit 0', 'ruimte', folder])).trim() !== 'yes'
            ) {
                continue;
            }

            const text = await this.runner.run(placement, ['sh', '-c', 'cat "$1" 2>/dev/null; exit 0', 'ruimte', path]);
            let existing: unknown = {};

            try {
                existing = text.trim() === '' ? {} : JSON.parse(text);
            } catch {
                this.log(`${path} inside ${placement.title} is no JSON, so its hooks are left alone`);
                continue;
            }

            const merged = mergeHooks(existing, kind);

            if (merged.changed && !merged.refused) {
                await this.runner.run(
                    placement,
                    ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'ruimte', path],
                    `${JSON.stringify(merged.config, null, 4)}\n`
                );
            }
        }
    }
}

/*
 * The mounts with the project folder as given, also when the provider named its real path (a symlink, such as macOS's
 * `/tmp`); null when the folder is not shared at all.
 */
async function sharedMounts(folder: string, mounts: readonly Mount[]): Promise<Mount[] | null> {
    if (insidePath(folder, mounts) !== null) {
        return [...mounts];
    }

    const inside = insidePath(await realpath(folder).catch(() => folder), mounts);

    return inside === null ? null : [...mounts, { host: folder, inside }];
}
