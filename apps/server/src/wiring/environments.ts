import { connect } from 'node:net';
import { join } from 'node:path';
import type { AgentKind } from '@ruimte/contracts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentAgents, EnvironmentProviders } from '../environments/provider.ts';
import type { ChatPlaces } from '../providers/chat-places.ts';
import { installLineInside } from '../providers/install-line.ts';
import { withRuimteMcp } from '../ruimte-mcp.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';
import { CLI_EXECUTABLES, type ProvidersBundle } from './providers.ts';
import type { DaemonSeams } from './seams.ts';

export interface EnvironmentsBundle {
    environments: Environments;
    /* What the daemon adds to every launch of a chat: Ruimte's MCP server, then where its project's environment runs it. */
    places: ChatPlaces;
}

/*
 * Built right after the extension host, which defines the environments, and before the providers and the sessions,
 * which start every process through it. The machine's port reaches it once the daemon serves (`serving`).
 */
export function wireEnvironments(
    home: string,
    providers: EnvironmentProviders,
    seams: Pick<DaemonSeams, 'chatSpawn' | 'env'>,
    later: Later<Pick<DaemonBundles, 'projects' | 'git'>>
): EnvironmentsBundle {
    const projectsWired = (): boolean => {
        try {
            later.projects();

            return true;
        } catch {
            return false;
        }
    };
    const environments = new Environments({
        path: join(home, 'environments.json'),
        worktreesPath: join(home, 'environment-worktrees.json'),
        // Asked at every lookup, so a moved project is found where it is now, never by the folder it had when it was bound.
        folderOf: (projectId) => later.projects().store.index.folderOf(projectId),
        // The registry's, read at every lookup like the folder: the location of a project is its binding. Before the
        // projects are wired no project lives anywhere yet; the refresh once the machine serves finds them.
        located: () => (projectsWired() ? later.projects().store.locatedProjects() : []),
        onMachine: () =>
            projectsWired()
                ? later
                      .projects()
                      .store.index.onMachine()
                      .map((project) => ({ ...project, added: later.git().addedFolders.of(project.projectId) }))
                : [],
        projectsHolding: (nodeId) => later.projects().store.index.projectsPlacing(nodeId),
        spawn: seams.chatSpawn,
        connect: (port) => connect(port, '127.0.0.1'),
        machineEnv: seams.env,
        log: (message) => console.warn(message)
    });

    environments.attach(providers);

    return {
        environments,
        places: {
            ofProcess: (launch) => environments.ofProcess(withRuimteMcp(launch)),
            ofProtocol: (launch) => environments.ofProtocol(withRuimteMcp(launch)),
            inDaemon: (launch) => environments.inDaemon(withRuimteMcp(launch))
        }
    };
}

/*
 * The CLIs and accounts an environment signs in and installs from, read from the providers and their accounts at every
 * use, so an account added since counts at the next start: each CLI's install line inside (`installLineInside`) and the
 * folders Ruimte keeps each account's sign-in in.
 */
export function environmentAgents({ providers, accounts, versions }: Pick<ProvidersBundle, 'providers' | 'accounts' | 'versions'>): EnvironmentAgents {
    const kinds = Object.keys(CLI_EXECUTABLES) as (keyof typeof CLI_EXECUTABLES)[];

    return {
        clis: () =>
            kinds.map((kind) => {
                const provider = providers.get(kind);
                const folder = accounts.homeFolder(kind, undefined);

                return {
                    kind,
                    title: provider.name,
                    executable: CLI_EXECUTABLES[kind],
                    install: installLineInside(provider.install?.commands, () => versions.npmPackageOf(kind)),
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
