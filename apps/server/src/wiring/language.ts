import { join } from 'node:path';
import type { AgentLineageStore } from '@adecore/agents/coordination';
import { bestEffort } from '../best-effort.ts';
import type { SqlAnalysis } from '../database/sql-analysis.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { SharedWatch } from '../disk/shared-watch.ts';
import { EditorAssistModel } from '../editor-assist/model.ts';
import type { Environments } from '../environments/environments.ts';
import { LanguageHost } from '../language/host.ts';
import { environmentLanguage } from '../language/inside-exec.ts';
import { NativePolicy, phpLanguageServerCheckout, sqlLanguageServerCheckout } from '../language/native.ts';
import { spawnLanguageProcess } from '../language/runtime.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { provenanceChat } from '../provenance/chat-facts.ts';
import { CommitOrigins } from '../provenance/commit-origins.ts';
import { ProvenanceService } from '../provenance/provenance-service.ts';
import type { AgentsBundle } from './agents.ts';
import type { GitBundle } from './git.ts';
import { projectGitOf } from './inside-places.ts';
import type { ProvidersBundle } from './providers.ts';
import type { DaemonSeams } from './seams.ts';

/* What the editor asks of the machine: the language servers, the editor model and who wrote which lines. */
export interface LanguageBundle {
    host: LanguageHost;
    editorAssist: EditorAssistModel;
    provenance: ProvenanceService;
    /* Which chat a commit came from. */
    origins: CommitOrigins;
}

interface LanguageInput {
    home: string;
    compiled: boolean;
    machineHome: MachineHome;
    watches: SharedWatch;
    projects: ProjectStore;
    environments: Pick<Environments, 'place' | 'processIn' | 'ready' | 'onInsideGrew' | 'projectsChanged'>;
    sqlAnalysis: SqlAnalysis;
    agents: AgentsBundle;
    providers: ProvidersBundle;
    lineage: Pick<AgentLineageStore, 'madeBy'>;
    seams: Pick<DaemonSeams, 'clock' | 'language' | 'git'>;
    git: Pick<GitBundle, 'worktrees' | 'placed' | 'checkouts' | 'merges'>;
}

export async function wireLanguage({
    home,
    compiled,
    machineHome,
    watches,
    projects,
    environments,
    sqlAnalysis,
    agents,
    providers,
    lineage,
    seams,
    git
}: LanguageInput): Promise<LanguageBundle> {
    const host = new LanguageHost({
        root: join(home, 'language-servers'),
        run: seams.language.run,
        findProgram: seams.language.findProgram,
        watch: { seams: watches },
        folderOf: (projectId) => projects.index.folderOf(projectId),
        holders: (projectId) => projects.holdersOf(projectId),
        machineHome,
        // A compiled daemon ignores local sources and installs the pinned native releases.
        native: new NativePolicy({ checkouts: { 'php-native': phpLanguageServerCheckout(compiled), 'sql-native': sqlLanguageServerCheckout(compiled) } }),
        sqlSettings: (projectId) => sqlAnalysis.settingsOf(projectId),
        untrusted: (path) => agents.untrusted.inFolder(path, null),
        agentWorktrees: (folder) => git.worktrees.agentWorktrees(folder),
        // A project that lives inside an environment runs its servers there, found on its PATH, with its files through its guest.
        inside: environmentLanguage({
            place: (start) => environments.place(start),
            processIn: (placement, id) => environments.processIn(placement, id),
            locationOf: (projectId) => projects.locationOf(projectId),
            fsOf: (projectId) => projects.fsOf(projectId),
            agentWorktrees: (folder) => git.placed.worktrees.agentWorktrees(folder),
            untrusted: agents.untrusted,
            spawn: spawnLanguageProcess,
            onReadyChange: (listener) => environments.ready.onReadyChange(listener)
        })
    });
    await host.load();
    // Here, where the projects are wired, since the environments are built before them and ask them for their folders.
    projects.onProjectsChanged(() => environments.projectsChanged());
    environments.onInsideGrew(() => void bestEffort('Stopping the language servers of a folder an environment shows', host.stopRefused()));
    const editorAssist = new EditorAssistModel({ home, registry: providers.providers, accounts: providers.accounts });
    const provenance = new ProvenanceService({
        home,
        repositoryOf: seams.git.repositoryOf,
        locate: (chatId) => projects.index.locate(chatId),
        folderOf: (projectId) => projects.index.folderOf(projectId),
        gitOf: (projectId) => projectGitOf(projects, projectId),
        projectIds: () => projects.index.projectIds(),
        holders: (projectId) => projects.holdersOf(projectId),
        chat: (chatId) => provenanceChat(agents.chats, chatId)
    });
    agents.chats.observe((event) => provenance.consume(event));
    const origins = new CommitOrigins({
        home,
        now: () => seams.clock.now(),
        checkoutOf: (folder) => git.checkouts.checkoutOf(folder),
        chat: (chatId) => provenanceChat(agents.chats, chatId),
        writersOf: (root, files) => provenance.writersOf(root, files),
        about: async (chatId) => {
            const info = await agents.chats.readChatInfo(chatId);

            if (info === null) {
                return null;
            }

            const opener = lineage.madeBy(chatId);
            const openedBy = opener === null ? null : projects.index.titleFor(opener);

            return {
                title: projects.index.titleFor(chatId) || info.suggestedTitle || '',
                provider: info.provider,
                ...(openedBy ? { openedBy } : {})
            };
        },
        projectOf: (chatId) => projects.index.locate(chatId)?.projectId ?? null,
        holders: (projectId) => projects.holdersOf(projectId)
    });
    agents.chats.observe((event) => origins.consume(event));
    git.merges.provideNotes(origins);
    return { host, editorAssist, provenance, origins };
}
