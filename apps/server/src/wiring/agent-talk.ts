import type { MessageSenders } from '../agent-calls/message-senders.ts';
import type { TalkHost } from '../agent-calls/talk.ts';
import type { MainCanvasStore } from '../projects/main-canvas-store.ts';
import type { ProjectsBundle } from './projects.ts';

interface AgentTalkDeps {
    projects(): Pick<ProjectsBundle, 'store'> & { mainCanvases: Pick<MainCanvasStore, 'list'> };
    /* What a person pointed at in the thread of this chat, as the ids it holds: the chat may not read all of it. */
    referencedIds(chatId: string): string[];
    senders: Pick<MessageSenders, 'has'>;
}

/* What the rule about who may message whom asks of this machine. */
export function agentTalk({ projects, referencedIds, senders }: AgentTalkDeps): TalkHost {
    const isOpen = (projectId: string): boolean => projects().store.isOutsideRecent(projectId);

    return {
        projects: async () =>
            (await projects().store.list()).map(({ projectId, name, folder, closedAt }) => ({ projectId, name, folder, open: closedAt == null })),
        isOpen,
        standing: (nodeId) => {
            const places = projects().store.index.placesFor(nodeId);

            return places.find(({ projectId }) => isOpen(projectId)) ?? places[0] ?? null;
        },
        placing: (nodeId) => projects().store.index.projectsPlacing(nodeId),
        wroteTo: (senderId, receiverId) => senders.has(receiverId, senderId),
        pointedAt: (callerId, nodeId) => referencedIds(callerId).includes(nodeId),
        mainCanvasOf: (projectId, canvasId) =>
            projects()
                .mainCanvases.list()
                .find(({ members }) => members.some((member) => member.projectId === projectId && member.viewId === canvasId)) ?? null
    };
}
