import { connect } from 'node:net';
import { join } from 'node:path';
import type { AgentKind } from '@ruimte/contracts';
import { homeFolder } from '@ruimte/service/home';
import { MachineHome } from '../disk/machine-home.ts';
import { provideInsideFolders } from '../disk/machine-start.ts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentAgents, EnvironmentProviders } from '../environments/provider.ts';
import { InsideCopies } from '../fs/inside-copies.ts';
import { provideInsidePlaces } from '../fs/inside-lookup.ts';
import { insidePlaces, type InsidePlaces } from '../fs/inside-place.ts';
import { provideFolderPlaces } from '../git/folder-place.ts';
import type { ChatPlaces } from '../providers/chat-places.ts';
import { installLineInside } from '../providers/install-line.ts';
import { withRuimteMcp } from '../ruimte-mcp.ts';
import type { DaemonBundles } from './bundles.ts';
import { insideWork } from './inside-work.ts';
import type { Later } from './later.ts';
import { CLI_EXECUTABLES, type ProvidersBundle } from './providers.ts';
import type { DaemonSeams } from './seams.ts';

export interface EnvironmentsBundle {
    environments: Environments;
    /* What the daemon adds to every launch of a chat: Ruimte's MCP server, then where its project's environment runs it. */
    places: ChatPlaces;
    /* How a request and a check reach the files that exist only inside the environment of a project. */
    inside: InsidePlaces;
    /* The copies on the machine of files in there, for what reads only its disk. */
    copies: InsideCopies;
}

/*
 * Built right after the extension host, which defines the environments, and before the providers and the sessions,
 * which start every process through it. The machine's port reaches it once the daemon serves (`serving`).
 */
export function wireEnvironments(
    home: string,
    providers: EnvironmentProviders,
    seams: Pick<DaemonSeams, 'chatSpawn' | 'env'>,
    later: Later<Pick<DaemonBundles, 'projects' | 'git' | 'agents' | 'environments'>>
): EnvironmentsBundle {
    const environments = new Environments({
        path: join(home, 'environments.json'),
        worktreesPath: join(home, 'environment-worktrees.json'),
        // Asked at every lookup, so a moved project is found where it is now, never by the folder it had when it was bound.
        folderOf: (projectId) => later.projects().store.index.folderOf(projectId),
        projectsHolding: (nodeId) => later.projects().store.index.projectsPlacing(nodeId),
        insideWork: insideWork(later),
        spawn: seams.chatSpawn,
        connect: (port) => connect(port, '127.0.0.1'),
        machineEnv: seams.env,
        log: (message) => console.warn(message)
    });

    environments.attach(providers);
    // From the first git on: a project bound before a restart has its repository read long before a client asks.
    environments.onDispose(provideFolderPlaces((folder) => environments.work.at(folder)));
    environments.onDispose(
        provideInsideFolders({
            folders: () => (environments.hasBound() ? whileWiring(() => environments.insideFolders(), null) : []),
            worktreeFolders: () => {
                const own = homeFolder(home, 'worktrees');

                return whileWiring(() => [own, later.git().worktrees.checkoutFolder()], [own]);
            }
        })
    );

    const inside = insidePlaces({
        work: environments.work,
        folderOf: (projectId) => later.projects().store.index.folderOf(projectId),
        projectOfFolder: (folder) => later.projects().store.index.projectOfFolder(folder),
        holdersOf: (projectId) => later.projects().store.holdersOf(projectId),
        worktreesOf: (projectId, folder) => later.git().worktrees.madeForProject(folder, projectId),
        home: new MachineHome(home)
    });

    environments.onDispose(provideInsidePlaces(inside));

    const copies = new InsideCopies({ home });

    environments.onDispose(copies.follow(environments.work));

    return {
        environments,
        inside,
        copies,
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
