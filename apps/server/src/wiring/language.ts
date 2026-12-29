import { join } from 'node:path';
import type { AgentLineageStore } from '@adecore/agents/coordination';
import { bestEffort } from '../best-effort.ts';
import type { SqlAnalysis } from '../database/sql-analysis.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { SharedWatch } from '../disk/shared-watch.ts';
import { EditorAssistModel } from '../editor-assist/model.ts';
import type { Environments } from '../environments/environments.ts';
import { LanguageHost } from '../language/host.ts';
import { NativePolicy, phpLanguageServerCheckout, sqlLanguageServerCheckout } from '../language/native.ts';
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
    sqlAnalysis: SqlAnalysis;
    agents: AgentsBundle;
    providers: ProvidersBundle;
    lineage: Pick<AgentLineageStore, 'madeBy'>;
    seams: Pick<DaemonSeams, 'clock' | 'language' | 'git'>;
    git: Pick<GitBundle, 'worktrees' | 'placed' | 'merges'>;
    environments: Pick<Environments, 'onInsideGrew' | 'projectsChanged'>;
}

export async function wireLanguage({
    home,
    compiled,
    machineHome,
    watches,
    projects,
    sqlAnalysis,
    agents,
    providers,
    lineage,
    seams,
    git,
    environments
}: LanguageInput): Promise<LanguageBundle> {
    const host = new LanguageHost({
        root: join(home, 'language-servers'),
        run: seams.language.run,
        findProgram: seams.language.findProgram,
        watch: { seams: watches },
        // The servers run on the machine, so a project inside an environment has none yet; its path there is no folder here.
        folderOf: (projectId) => projects.machineFolderOf(projectId),
        holders: (projectId) => projects.holdersOf(projectId),
        machineHome,
        // A compiled daemon ignores local sources and installs the pinned native releases.
        native: new NativePolicy({ checkouts: { 'php-native': phpLanguageServerCheckout(compiled), 'sql-native': sqlLanguageServerCheckout(compiled) } }),
        sqlSettings: (projectId) => sqlAnalysis.settingsOf(projectId),
        untrusted: (path) => agents.untrusted.inFolder(path),
        agentWorktrees: (folder) => git.worktrees.agentWorktrees(folder)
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
        checkoutOf: (folder) => git.placed.checkouts.checkoutOf(folder),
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
