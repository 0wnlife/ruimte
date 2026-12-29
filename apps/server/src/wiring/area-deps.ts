import type { SessionFs } from '@adecore/agents/chat';
import { usageRootsOf } from '@adecore/agents/usage';
import { onProjectFs } from '../agent-calls/project-place.ts';
import { readArchiveEntry } from '../archive/archive.ts';
import { ArtifactImporter } from '../artifacts/artifact-import.ts';
import { bestEffort } from '../best-effort.ts';
import { continueOn } from '../chat/continue-on.ts';
import { ExternalChatSessions, ownSessionSources } from '../chat/external.ts';
import { chatForkDeps, forkChat, readForkInfo, readHandoff } from '../chat/fork.ts';
import { ChatImageFiles } from '../chat/image-files.ts';
import { chatsLocatedIn, chatsOfViews, chatThreadsOf, ProjectChatSearch } from '../chat/project-search.ts';
import { storedHiddenChats } from '../chat/stored-hidden-chats.ts';
import { storedPlace } from '../disk/fs-place.ts';
import { InsideCopies } from '../fs/inside-copies.ts';
import { InsideWatcher } from '../fs/inside-watch.ts';
import { readServedFile } from '../fs/read.ts';
import { worktreeListsOnce, type WriteBoundary } from '../fs/write.ts';
import { currentGit } from '../git/executor.ts';
import type { ArchiveDeps } from '../handlers/archive.ts';
import type { AuthDeps } from '../handlers/auth.ts';
import type { BytesDeps } from '../handlers/bytes.ts';
import type { ChatImageDeps } from '../handlers/chat-image.ts';
import type { ChatSearchDeps } from '../handlers/chat-search.ts';
import type { ChatDeps } from '../handlers/chat.ts';
import type { DesignDeps } from '../handlers/design.ts';
import type { DraftDeps } from '../handlers/draft.ts';
import type { FsDeps } from '../handlers/fs.ts';
import type { GitDeps } from '../handlers/git.ts';
import type { ProjectDeps } from '../handlers/project.ts';
import type { SessionDeps } from '../handlers/session.ts';
import { projectTerminalPrepareHost, type TerminalPrepareDeps } from '../handlers/terminal-prepare.ts';
import type { RemoteDeps } from '../peer/giver/area.ts';
import type { PeerLinksDeps } from '../peer/worker/area-links.ts';
import { workEndedByInstall } from '../power/machine-update.ts';
import { keepAgentDesign } from '../projects/keep-design.ts';
import { trustedStatementKeys } from '../pulsar/statement.ts';
import { PrepareTerminal, shellSyntax } from '../sessions/prepare-terminal.ts';
import { realTimers } from '../timers.ts';
import { VERSION } from '../version.ts';
import type { DaemonBundles } from './bundles.ts';
import { gitPlaceOf, wireInsidePlaces } from './inside-places.ts';
import type { Later } from './later.ts';
import { projectSearch } from './project-search.ts';
import type { DaemonRuntime } from './runtime.ts';

/* What the list of areas is made of: every bundle but the clients, which exist only once the areas do, and what the daemon read before them. */
export interface AreaInput extends Omit<DaemonBundles, 'clients'> {
    runtime: DaemonRuntime;
    machineModel: string | null;
    sessionFs: SessionFs;
}

export type AreaLater = Later<Pick<DaemonBundles, 'clients'>>;

/* What a client may write: the folders it holds, and the worktrees of their repositories. */
function boundaryOf({ projects, git }: AreaInput): (clientId: string) => Promise<WriteBoundary> {
    return async (clientId) => ({
        folders: await projects.store.heldFolders(clientId),
        worktreesRoot: git.worktrees.root,
        ...worktreeListsOnce((folder) => git.worktrees.listedAndMade(folder))
    });
}

export function authDeps(input: AreaInput, later: AreaLater): AuthDeps {
    const { runtime, machine, providers, processes, power, agents, connected } = input;
    const { config } = runtime;

    return {
        store: machine.auth,
        identity: machine.identity,
        peerKey: machine.peerKey,
        home: config.home,
        version: VERSION,
        announce: (clientId, payload) => connected.announce(clientId, payload),
        validateTextModel: (choice) => agents.textModels.validate(choice),
        agentIntegrations: {
            summary: () => providers.integrations.summary(),
            files: () => providers.integrations.files(),
            set: (kind, on) => providers.integrations.set(kind, on)
        },
        keepAwake: { available: power.keepAwake.available },
        closedLid: {
            available: power.closedLid.available,
            rule: () => power.closedLid.refreshRule(),
            setRule: (install, prompt) => power.closedLid.setRule(install, prompt)
        },
        updates: {
            subscribe: (clientId, sink) => power.updates.subscribe(clientId, sink),
            state: () => power.updates.state(),
            report: (clientId, report) => power.updates.report(clientId, report),
            requestInstall: () => power.updates.requestInstall(),
            ending: () => workEndedByInstall(config.underService, processes.machineWork())
        },
        disconnect: (sessionId) => later.clients().disconnectSession(sessionId)
    };
}

export function sessionDeps({ agents, providers, stores, projects }: AreaInput): SessionDeps {
    return {
        manager: agents.sessions,
        beforeKill: (sessionId) => stores.lifecycle.emit('closed', sessionId),
        logins: {
            // A CLI's own login command, or the sign-in an agent from the registry named for itself once it ran.
            commandOf: (kind) => providers.providers.get(kind).home?.loginCommand ?? providers.providers.get(kind).signInCommand?.(),
            nameOf: providers.nameOfCli
        },
        machineOf: (nodeId) => projects.store.machineOfNode(nodeId)
    };
}

export function chatDeps(input: AreaInput): ChatDeps {
    const { agents, providers, stores, projects, work, git, agentHost, chatMover } = input;
    const { chats, chatManager } = agents;
    const store = projects.store;
    const forkDeps = chatForkDeps({
        chats: chatManager,
        host: agentHost,
        titleFor: (id) => store.index.titleFor(id),
        lineage: stores.lineage,
        hiddenAgents: store.hiddenAgents,
        worktrees: git.placed.worktrees,
        checkpoints: git.placed.checkpoints
    });

    return {
        manager: chats,
        providers: providers.providers,
        beforeKill: (chatId) => stores.lifecycle.emit('closed', chatId),
        stopNode: work.endChildren.stopNode,
        forks: {
            fork: (payload) => forkChat(forkDeps, payload),
            info: (payload) => readForkInfo(forkDeps, payload),
            handoff: (payload) => readHandoff(forkDeps, payload),
            summarize: (chatId) => work.summaries.summarize(chatId),
            continueOn: (payload) =>
                continueOn(
                    {
                        chats: chatManager,
                        tasks: work.tasks.coordinator,
                        lineage: stores.lineage,
                        fork: (fork, opener) => forkChat(forkDeps, fork, opener, true)
                    },
                    payload
                )
        },
        moves: chatMover,
        machineOf: (nodeId) => store.machineOfNode(nodeId),
        storedHidden: () => storedHiddenChats({ chats, hiddenAgents: store.hiddenAgents }),
        starting: (chatId) => stores.lineage.peerOf(chatId) !== null && stores.outbox.owes('start-agent', chatId)
    };
}

export function chatImageDeps({ projects, agents, machine }: Pick<AreaInput, 'projects' | 'agents' | 'machine'>): ChatImageDeps {
    const store = projects.store;

    return {
        images: new ChatImageFiles({
            project: async (chatId, clientId) => {
                const place = store.index.locate(chatId);
                if (place === null || !store.holdsProject(clientId, place.projectId, { refuseScratch: true })) {
                    return null;
                }
                const project = (await store.known()).find((entry) => entry.projectId === place.projectId);
                if (project === undefined) {
                    return null;
                }
                const named = { folder: place.folder, name: project.name };
                return store.locationOf(place.projectId) === null
                    ? { kind: 'machine', ...named }
                    : { kind: 'environment', ...named, fs: store.fsOf(place.projectId) };
            },
            attachment: (chatId, attachmentId) => agents.chatManager.findAttachment(chatId, attachmentId),
            refusePath: (path) => machine.machineHome.refuse(path)
        })
    };
}

export function chatSearchDeps(input: AreaInput): ChatSearchDeps {
    const { projects, agents, providers, sessionFs } = input;
    const store = projects.store;
    const { chats } = agents;
    const holds = async (clientId: string, projectId: string): Promise<boolean> => store.holdsProject(clientId, projectId);

    return {
        project: projectSearch(input, holds),
        search: new ProjectChatSearch({
            holds,
            // The same rule holdsProject applies: a chat id written into this project's file may be another project's chat.
            chatsOf: (projectId) => chatsLocatedIn(chatsOfViews(store.index.viewsOf(projectId) ?? []), projectId, (chatId) => store.index.locate(chatId)),
            ...chatThreadsOf(chats)
        }),
        external: new ExternalChatSessions({
            holds,
            folderOf: (projectId) => store.machineFolderOf(projectId),
            roots: () => usageRootsOf(providers.accounts),
            ownSessionIds: async (projectId) => {
                const { chatIds, resumes } = ownSessionSources(
                    store.index.viewsOf(projectId) ?? [],
                    store.hiddenAgents.inProject(projectId).map((agent) => agent.node)
                );
                const own = new Set(resumes);
                for (const chatId of chatIds) {
                    // Most of these chats are not open, and their threads would be read and checked in full for one field.
                    const sessionId = await chats.agentSessionIdOf(chatId);
                    if (sessionId !== null) {
                        own.add(sessionId);
                    }
                }
                return own;
            },
            fs: sessionFs
        })
    };
}

/* What the person's other devices call the one behind a client: its name in `auth.json`, or the machine's own for its desktop app. */
export function deviceNames({ machine }: AreaInput): DraftDeps['deviceOf'] {
    return async (access) => {
        if (access === undefined || access.sessionId === null) {
            return machine.identity.label;
        }

        return (await machine.auth.list(null)).find((session) => session.id === access.sessionId)?.label;
    };
}

export function terminalPrepareDeps({ machine, agents, projects }: AreaInput): TerminalPrepareDeps {
    return {
        prepare: new PrepareTerminal({
            machineId: machine.identity.id,
            machine: machine.identity.label,
            sessions: agents.sessions,
            syntax: shellSyntax,
            ...projectTerminalPrepareHost(projects.store.index, agents.chats)
        })
    };
}

export function artifactImporter({ machine, artifacts, projects, remote }: AreaInput): ArtifactImporter {
    const store = projects.store;

    return new ArtifactImporter({
        store: artifacts.store,
        machineId: machine.identity.id,
        known: () => store.known(),
        remoteProjectOf: (projectId, machineId) => store.remote.linksOf(projectId).find((link) => link.machineId === machineId)?.remoteProjectId ?? null,
        connect: (machineId) => remote.connections.connect(machineId)
    });
}

export function projectDeps({ machine, agents, projects, git }: AreaInput): ProjectDeps {
    const { chats } = agents;

    return {
        store: projects.store,
        scratch: { written: async (chatId) => (await chats.readChat(chatId))?.items.some((item) => item.kind === 'user') ?? false },
        inline: {
            start: (payload) => chats.create(payload),
            // Loaded first: a chat nobody opened since a restart has no session to end, only a record to remove.
            end: async (chatId) => {
                await bestEffort('chats.create', chats.create({ chatId }));
                await projects.endSession('chat', chatId);
            },
            worktreePaths: (projectId, folder) => onProjectFs(projects.store.fsOf(projectId), () => git.placed.checkouts.paths(folder))
        },
        reachOpenProjects: () => machine.identity.reachOpenProjects
    };
}

export function peerLinksDeps({ machine, stores, projects, work, git }: AreaInput): PeerLinksDeps {
    return {
        links: projects.store.peers,
        lineage: stores.lineage,
        tasks: work.peerTasks,
        projects: projects.store,
        endSession: projects.endSession,
        worktreePaths: (folder) => git.checkouts.paths(folder),
        attestedUntil: (machineId) => machine.auth.attestedUntil(machineId)
    };
}

export function remoteDeps({ runtime, machine, stores, projects, work, remote }: AreaInput): RemoteDeps {
    const { identity } = machine;

    return {
        remote: projects.store.remote,
        projects: projects.store,
        status: remote.status,
        machineId: identity.id,
        machinePublicKey: identity.publicKey,
        peerPublicKey: () => machine.peerKey.publicKey(),
        pending: machine.pendingAdmissions,
        machines: remote.machines,
        connections: remote.connections,
        trustedKeys: trustedStatementKeys(process.env, runtime.compiled),
        accountBinding: () => machine.auth.accountBinding(),
        lapse: (machineId) => work.reconnect.lapse(machineId, (entryId) => stores.outbox.remove(entryId)),
        now: () => Date.now()
    };
}

export function fsDeps(input: AreaInput): FsDeps {
    return {
        watcher: input.git.folders,
        inside: wireInsidePlaces(input.environments.environments, input.projects.store),
        insideWatcher: new InsideWatcher(),
        copies: new InsideCopies(),
        boundaryOf: boundaryOf(input),
        machineHome: input.machine.machineHome,
        language: input.language.host,
        timers: realTimers
    };
}

export function archiveDeps(input: AreaInput): ArchiveDeps {
    return {
        boundaryOf: boundaryOf(input),
        machineHome: input.machine.machineHome,
        language: input.language.host,
        inside: wireInsidePlaces(input.environments.environments, input.projects.store)
    };
}

export function bytesDeps({ agents, projects, git, artifacts, machine, environments }: AreaInput): BytesDeps {
    return {
        inside: wireInsidePlaces(environments.environments, projects.store),
        sources: {
            attachment: (chatId, id) => agents.chatManager.findAttachment(chatId, id),
            projectIcon: (projectId, theme) => projects.store.iconFile(projectId, theme),
            // Read through the instance, as the icon route reads it: its path there is another file on the machine.
            projectIconInside: async (projectId, theme) => (projects.store.locationOf(projectId) === null ? null : projects.store.iconImage(projectId, theme)),
            viewIcon: (projectId, viewId, theme, version) => projects.store.viewIconBytes(projectId, viewId, theme, version),
            file: readServedFile,
            archiveEntry: readArchiveEntry,
            bundle: (id) => git.bundles.made(id),
            bundleRead: (id) => git.bundles.discard(id),
            artifact: async (artifactId, versionId, file) => artifacts.artifacts.file(artifactId, versionId, file),
            designPage: (clientId, pageId) => projects.designPages.bytesOf(clientId, pageId),
            designPageSent: (clientId, pageId, offset, length) => projects.designPages.sent(clientId, pageId, offset, length)
        },
        machineHome: machine.machineHome
    };
}

export function designDeps({ projects }: AreaInput): DesignDeps {
    const { store } = projects;

    return {
        projectOf: async (clientId, projectId) => {
            const folder = (await store.known()).find((project) => project.projectId === projectId)?.folder;
            // The Chats project too: it keeps no designs, but a chat there may start a design agent.
            if (folder === undefined || !store.holdsProject(clientId, projectId)) {
                return null;
            }
            const { views, shared } = await store.place(projectId);
            const agents = store.hiddenAgents.designFolders(projectId);
            const scratch = folder === store.scratchFolder;
            // A project inside an environment is read through its guest; one whose instance is not ready says so.
            return { folder, views, shared, agents, scratch, ...(store.locationOf(projectId) === null ? {} : { fs: store.fsOf(projectId) }) };
        },
        keep: (projectId, agentId, name) => keepAgentDesign(store, projectId, agentId, name),
        pages: projects.designPages
    };
}

export function gitDeps({ machine, providers, projects, git, agents, language, environments }: AreaInput): GitDeps {
    const store = projects.store;

    return {
        placeOf: gitPlaceOf(environments.environments),
        worktrees: git.placed.worktrees,
        sets: git.placed.sets,
        tests: git.tests,
        merges: git.placed.merges,
        origins: language.origins,
        statuses: git.placed.statuses,
        providers: providers.providers,
        machineHome: machine.machineHome,
        bundles: git.bundles,
        checkpoints: git.placed.checkpoints,
        ignoredCopies: git.placed.ignoredCopies,
        ports: git.ports,
        workingAgents: async (checkouts) => (await git.placed.workingIn(checkouts)).map((nodeId) => ({ nodeId, title: store.index.titleFor(nodeId) ?? '' })),
        folderOf: async (projectId) => (await store.known()).find((project) => project.projectId === projectId)?.folder ?? null,
        // A git request runs with git where its project lives, so the place of a path is that of the git in effect.
        untrusted: (path) => agents.untrusted.inFolder(path, storedPlace(currentGit().fs.place)),
        untrustFolder: (path, branch) => store.peers.untrustFolder(path, branch, storedPlace(currentGit().fs.place)),
        oneShotPlace: agents.oneShot,
        textModels: agents.textModels,
        inside: wireInsidePlaces(environments.environments, store)
    };
}
