import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { insideVariables, shareInside, signInEnv, type StartVariables } from './boot.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentAgents, AgentCli, EnvironmentShare } from './provider.ts';

/* The agent CLIs and their accounts as an environment gets them: the folders it is asked to show, what it lacks and the variables a CLI signs in with. */
export class AgentsInside {
    private readonly machineEnv: Readonly<Record<string, string | undefined>>;
    private agents: EnvironmentAgents | null = null;

    constructor(machineEnv: Readonly<Record<string, string | undefined>>) {
        this.machineEnv = machineEnv;
    }

    use(agents: EnvironmentAgents): void {
        this.agents = agents;
    }

    /*
     * The account folders that exist, each at a POSIX path inside the machine chose, never its own path: a Windows path
     * means nothing inside a Linux container. `allowed` leaves out what a person turned off (`SharedSet`). A bind of a folder that is not there fails a container's start.
     */
    shares(allowed: (folder: string) => boolean = () => true): EnvironmentShare[] {
        const shares = new Map<string, EnvironmentShare>();

        for (const { kind, folder } of this.agents?.accountFolders() ?? []) {
            if (!isAbsolute(folder)) {
                continue;
            }

            const host = resolve(folder);

            if (!shares.has(host) && existsSync(host) && allowed(host)) {
                shares.set(host, { host, inside: shareInside(kind, host) });
            }
        }

        return [...shares.values()].sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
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
     * it is; null for a plain shell or a program Ruimte does not know.
     */
    insideEnv(variables: StartVariables, started: AgentCli | null, placement: Placement): Record<string, string> {
        const homes = this.clis().flatMap((cli) => (cli.home === null ? [] : [cli.home]));

        return {
            ...signInEnv(variables.base, homes, started?.home ?? null, placement.mounts),
            ...insideVariables(variables, this.machineEnv, placement.mounts)
        };
    }
}
