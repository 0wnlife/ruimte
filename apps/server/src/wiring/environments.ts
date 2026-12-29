import { readFileSync, realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { LaunchDecorator } from '@adecore/agents/providers';
import type { AgentKind } from '@ruimte/contracts';
import { Environments, type EnvironmentAgents, type EnvironmentProviders } from '../environments/environments.ts';
import { classifyInstall } from '../providers/cli-versions.ts';
import { withRuimteMcp } from '../ruimte-mcp.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';
import { CLI_EXECUTABLES, type ProvidersBundle } from './providers.ts';
import type { DaemonSeams } from './seams.ts';

export interface EnvironmentsBundle {
    environments: Environments;
    /* What the daemon adds to every launch of a chat CLI: Ruimte's MCP server, then where its project's environment runs it. */
    launch: LaunchDecorator;
}

/*
 * Built right after the extension host, which defines the environments, and before the providers and the sessions,
 * which start every process through it. The machine's port reaches it once the daemon serves (`serving`).
 */
export function wireEnvironments(
    home: string,
    providers: EnvironmentProviders,
    seams: Pick<DaemonSeams, 'chatSpawn' | 'env'>,
    later: Later<Pick<DaemonBundles, 'projects' | 'launches'>>
): EnvironmentsBundle {
    const projectsWired = (): boolean => {
        try {
            later.projects();

            return true;
        } catch {
            return false;
        }
    };
    // Launches are wired after the environments; a session placed before then is no launch's.
    const launchProjectOf = (sessionId: string): string | null => {
        try {
            return later.launches().runner.projectOfSession(sessionId);
        } catch {
            return null;
        }
    };
    const environments = new Environments({
        path: join(home, 'environments.json'),
        worktreesPath: join(home, 'environment-worktrees.json'),
        // Asked at every lookup, so a moved project is found where it is now, never by the folder it had when it was bound.
        folderOf: (projectId) => later.projects().store.index.folderOf(projectId),
        // The registry's, read at every lookup like the folder: the location of a project is its binding. Before the
        // projects are wired no project lives anywhere yet; the refresh once the machine serves finds them.
        located: () =>
            projectsWired()
                ? later
                      .projects()
                      .store.locatedProjects()
                      .map(({ projectId, location, folder }) => ({
                          projectId,
                          location: { environment: location.environment, instance: location.instance },
                          folder
                      }))
                : [],
        // A launch's session is no node: it runs where the project of its launch lives.
        projectOfNode: (nodeId) => {
            const store = later.projects().store;

            return store.placementOf(nodeId)?.projectId ?? store.index.locate(nodeId)?.projectId ?? launchProjectOf(nodeId);
        },
        spawn: seams.chatSpawn,
        connect: (port) => connect(port, '127.0.0.1'),
        machineEnv: seams.env,
        log: (message) => console.warn(message)
    });

    environments.attach(providers);

    return { environments, launch: (launch) => environments.decorate(withRuimteMcp(launch)) };
}

// A line that runs on any POSIX system as it is: a curl installer, a package manager of a language. Never Homebrew or PowerShell.
const PORTABLE_INSTALL = /^(curl|wget|npm|pnpm|bun|npx|pipx|pip3?|uv|cargo|go)\s/;

/*
 * How a CLI is installed inside, where containers run Linux: the provider's own Linux line, else one of its other lines
 * that runs on any POSIX system as it is, else `npm install -g` of the package the machine has it from. A curl
 * installer falls back to that package where there is no curl inside. Null when none of these is there.
 */
export function linuxInstallLine(commands: { darwin?: string; linux?: string; win32?: string } | undefined, npmPackage: string | null): string | null {
    const npm = npmPackage === null ? null : `npm install -g ${npmPackage}`;
    const line =
        commands?.linux ?? [commands?.darwin, commands?.win32].find((candidate) => candidate !== undefined && PORTABLE_INSTALL.test(candidate)) ?? null;

    if (line === null) {
        return npm;
    }
    if (npm !== null && /^curl\s/.test(line)) {
        return `if command -v curl >/dev/null 2>&1; then ${line}; else ${npm}; fi`;
    }

    return line;
}

/* The npm package a CLI on the machine's PATH came from (npm, pnpm or bun), read off the real path of its executable. */
function machineNpmPackage(executable: string): string | null {
    const found = Bun.which(executable);

    if (found === null) {
        return null;
    }
    let real = found;
    try {
        real = realpathSync(found);
    } catch {
        // A link that went away still names where it pointed.
    }
    const install = classifyInstall(real, (path) => {
        try {
            return statSync(path).size > 64 * 1024 ? null : readFileSync(path, 'utf8');
        } catch {
            return null;
        }
    });

    return install.method === 'npm' || install.method === 'pnpm' || install.method === 'bun' ? install.package : null;
}

/*
 * The CLIs and accounts an environment signs in and installs from, read from the providers and their accounts at every
 * use, so an account added since counts at the next start: each CLI's install line inside (`linuxInstallLine`) and the
 * folders Ruimte keeps each account's sign-in in.
 */
export function environmentAgents({ providers, accounts }: Pick<ProvidersBundle, 'providers' | 'accounts'>): EnvironmentAgents {
    const kinds = Object.keys(CLI_EXECUTABLES) as (keyof typeof CLI_EXECUTABLES)[];
    // Only a curl installer or a provider without a usable line needs the package, so the machine is read only then.
    const installOf = (kind: keyof typeof CLI_EXECUTABLES, commands: { darwin?: string; linux?: string; win32?: string } | undefined): string | null => {
        const own = linuxInstallLine(commands, null);

        return own !== null && !/^curl\s/.test(own) ? own : linuxInstallLine(commands, machineNpmPackage(CLI_EXECUTABLES[kind]));
    };

    return {
        clis: () =>
            kinds.map((kind) => {
                const provider = providers.get(kind);
                const folder = accounts.homeFolder(kind, undefined);

                return {
                    kind,
                    title: provider.name,
                    executable: CLI_EXECUTABLES[kind],
                    install: installOf(kind, provider.install?.commands),
                    home: provider.home === undefined ? null : { env: provider.home.env, folder, loginEnv: provider.home.loginEnv }
                };
            }),
        accountFolders: () => {
            const folders: { kind: string; folder: string }[] = [];

            for (const [id, account] of Object.entries(accounts.snapshot().accounts)) {
                const kind = account.kind as AgentKind;

                for (const folder of [accounts.homeFolder(kind, id === kind ? undefined : id), accounts.transcriptFolder(kind, id === kind ? undefined : id)]) {
                    if (folder !== null && folder !== '') {
                        folders.push({ kind, folder });
                    }
                }
            }
            for (const kind of kinds) {
                const folder = accounts.homeFolder(kind, undefined);

                if (folder !== null && folder !== '') {
                    folders.push({ kind, folder });
                }
            }

            return folders;
        }
    };
}
