import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from '@ruimte/contracts';
import { homeFolder } from '@ruimte/service/home';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentAgents, EnvironmentProviders } from '../environments/provider.ts';
import { SharedSet } from '../environments/shared-set.ts';
import type { ChatPlaces } from '../providers/chat-places.ts';
import { installLineInside } from '../providers/install-line.ts';
import { withRuimteMcp } from '../ruimte-mcp.ts';
import type { DaemonBundles } from './bundles.ts';
import type { Later } from './later.ts';
import { CLI_EXECUTABLES, type ProvidersBundle } from './providers.ts';
import type { DaemonSeams } from './seams.ts';

export interface EnvironmentsBundle {
    environments: Environments;
    /* What a person has copied into every environment. */
    shared: SharedSet;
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
    later: Later<Pick<DaemonBundles, 'projects' | 'git' | 'providers'>>
): EnvironmentsBundle {
    const shared = new SharedSet({
        path: join(home, 'environment-copies.json'),
        home: (process.platform === 'win32' ? seams.env.USERPROFILE : seams.env.HOME) ?? homedir(),
        env: seams.env,
        platform: process.platform,
        ruimteHome: home,
        accounts: () => {
            const { clis, accountFolders } = environmentAgents(later.providers());
            const titles = new Map(clis().map(({ kind, title }) => [kind, title]));

            return accountFolders().map(({ kind, folder }) => ({ kind, folder, title: titles.get(kind) ?? kind }));
        }
    });
    const environments = new Environments({
        shared,
        path: join(home, 'environments.json'),
        // Asked at every lookup, so a moved project is found where it is now, never by the folder it had when it was bound.
        folderOf: (projectId) => later.projects().store.index.folderOf(projectId),
        projectsHolding: (nodeId) => later.projects().store.index.projectsPlacing(nodeId),
        // Every project of this machine is a folder on it.
        hasProjectsInside: () => false,
        spawn: seams.chatSpawn,
        connect: (port) => connect(port, '127.0.0.1'),
        machineEnv: seams.env,
        log: (message) => console.warn(message)
    });

    environments.attach(providers);
    // From the first git on: a project bound before a restart has its repository read long before a client asks.
    environments.onDispose(
        provideInsideFolders({
            folders: () => (environments.hasBound() ? whileWiring(() => environments.insideFolders(), null) : []),
            worktreeFolders: () => {
                const own = homeFolder(home, 'worktrees');

                return whileWiring(() => [own, later.git().worktrees.checkoutFolder()], [own]);
            }
        })
    );

    return {
        environments,
        shared,
        places: {
            ofProcess: (launch) => environments.chats.ofProcess(withRuimteMcp(launch)),
            ofProtocol: (launch) => environments.chats.ofProtocol(withRuimteMcp(launch)),
            ofMachine: (launch) => environments.chats.ofMachine(withRuimteMcp(launch)),
            startedInside: (spawn) => environments.chats.startedInside(spawn),
            inDaemon: (launch) => environments.chats.inDaemon(withRuimteMcp(launch))
        }
    };
}

/* What a bundle says once it is wired, and `before` until then. */
function whileWiring<Value>(read: () => Value, before: Value): Value {
    try {
        return read();
    } catch {
        return before;
    }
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
                    home: provider.home === undefined ? null : { env: provider.home.env, folder, loginEnv: provider.home.loginEnv }
                };
            }),
        installLine: (asked) => {
            const kind = kinds.find((known) => known === asked);

            return kind === undefined ? null : installLineInside(providers.get(kind).install?.commands, () => versions.npmPackageOf(kind));
        },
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
