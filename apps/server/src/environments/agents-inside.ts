import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { insideVariables, shareInside, signInEnv, type CliHome, type Mount, type StartVariables } from './boot.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentAgents, AgentCli, EnvironmentShare } from './provider.ts';
import type { SharedSet } from './shared-set.ts';

/* The agent CLIs and their accounts as an environment gets them: the folders it is asked to show, what it lacks and the variables a CLI signs in with. */
export class AgentsInside {
    private readonly machineEnv: Readonly<Record<string, string | undefined>>;
    private readonly shared: Pick<SharedSet, 'sharesAccount'>;
    private agents: EnvironmentAgents | null = null;

    constructor(machineEnv: Readonly<Record<string, string | undefined>>, shared: Pick<SharedSet, 'sharesAccount'>) {
        this.machineEnv = machineEnv;
        this.shared = shared;
    }

    use(agents: EnvironmentAgents): void {
        this.agents = agents;
    }

    /*
     * The account folders that exist, each at a POSIX path inside the machine chose, never its own path: a Windows path
     * means nothing inside a Linux container. A bind of a folder that is not there fails a container's start.
     */
    private accountFolders(): EnvironmentShare[] {
        const shares = new Map<string, EnvironmentShare>();

        for (const { kind, folder } of this.agents?.accountFolders() ?? []) {
            if (!isAbsolute(folder)) {
                continue;
            }

            const host = resolve(folder);

            if (!shares.has(host) && existsSync(host)) {
                shares.set(host, { host, inside: shareInside(kind, host) });
            }
        }

        return [...shares.values()].sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
    }

    /* The account folders that are on for a project. */
    shares(projectId: string): EnvironmentShare[] {
        return this.accountFolders().filter(({ host }) => this.shared.sharesAccount(projectId, host));
    }

    /* Whether an environment has any account folder as a copy, also one that was turned off since: that copy is still there. */
    accountsCopied(mounts: readonly Mount[]): boolean {
        const folders = this.accountFolders();

        return mounts.some((mount) => mount.as === 'copy' && folders.some(({ host }) => isWithin(mount.host, host)));
    }

    clis(): readonly AgentCli[] {
        return this.agents?.clis() ?? [];
    }

    /* The names the CLIs are looked for by on the PATH inside. */
    executables(): string[] {
        return [...new Set(this.clis().map((cli) => cli.executable))];
    }

    cliOf(kind: string): AgentCli | null {
        return this.clis().find((cli) => cli.kind === kind) ?? null;
    }

    cliByExecutable(executable: string | undefined): AgentCli | null {
        return executable === undefined ? null : (this.clis().find((cli) => cli.executable === executable) ?? null);
    }

    /* The line that installs a CLI inside; null when Ruimte knows none. */
    installLineOf(cli: AgentCli): string | null {
        return this.agents?.installLine(cli.kind) ?? null;
    }

    /* Why a CLI cannot start inside, or null when it can (or is none Ruimte knows, which the environment answers for itself). */
    lacking(placement: Placement, cli: AgentCli | null): string | null {
        if (cli === null || placement.clis.has(cli.executable)) {
            return null;
        }

        return this.installLineOf(cli) === null
            ? `${cli.title} is not installed in ${placement.title}. Install it there to use it in this project.`
            : `${cli.title} is not installed in ${placement.title}. Install it from Run, Environment.`;
    }

    /*
     * The variables of a process inside: what the start added or a person chose for it, and what signs in `started`, the CLI
     * it is; null for a plain shell or a program Ruimte does not know. An account that is off keeps those variables here as
     * well as its folder, also where the start changed them: they are the same sign-in.
     */
    insideEnv(variables: StartVariables, started: AgentCli | null, placement: Placement): Record<string, string> {
        const homes = this.clis().flatMap((cli) => (cli.home === null ? [] : [cli.home]));
        const base = this.withoutOff(variables.base, homes, placement.projectId);

        return {
            ...signInEnv(base, homes, started?.home ?? null, placement.mounts),
            ...insideVariables({ ...variables, base }, this.machineEnv, placement.mounts)
        };
    }

    /* The variables without those that sign in to an account that is off for the project. */
    private withoutOff(base: StartVariables['base'], homes: readonly CliHome[], projectId: string): StartVariables['base'] {
        const off = homes.filter((home) => !this.shared.sharesAccount(projectId, base[home.env] ?? home.folder));
        const names = new Set(off.flatMap(({ loginEnv }) => loginEnv));

        return Object.fromEntries(Object.entries(base).filter(([name]) => !names.has(name)));
    }
}
