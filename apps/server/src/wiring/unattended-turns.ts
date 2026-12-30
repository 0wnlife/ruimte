import type { WakeChat } from '@adecore/agents/chat';
import type { AgentLineageStore, NoticeStore, TaskCoordinator, TaskStore } from '@adecore/agents/coordination';
import { notResumedNote } from '@ruimte/contracts';
import type { ChatManager } from '../chat/chat-manager.ts';
import type { OutboxEntry } from '../outbox/outbox.ts';
import type { TurnGate } from '../outbox/turn-worker.ts';
import type { HiddenAgentStore } from '../projects/hidden-agents.ts';
import type { Routines } from '../routines/routines.ts';

/* Who opened a node: the agent that made it, or what a hidden agent belongs to. A fork a person made has no opener, since it lives on its own. */
export function nodeOpener(lineage: Pick<AgentLineageStore, 'madeBy'>, hidden: Pick<HiddenAgentStore, 'get'>) {
    return (nodeId: string): string | null => lineage.madeBy(nodeId) ?? hidden.get(nodeId)?.openedBy ?? null;
}

interface UnattendedTurnsDeps {
    chats: Pick<ChatManager['core'], 'get' | 'abandonRun'>;
    openChat(chatId: string): Promise<WakeChat | null>;
    routines(): Pick<Routines, 'heldToPlace' | 'lookAtPlace' | 'turnRefused'>;
    notices: Pick<NoticeStore, 'waiting'>;
    tasks: Pick<TaskStore, 'pendingWake' | 'dropWake'>;
    coordinator: Pick<TaskCoordinator, 'agentEnded' | 'settled'>;
    /* Ends the CLI of an idle chat and keeps its conversation. */
    endProcess(chatId: string): Promise<void>;
}

/*
 * The one place that decides whether a chat may take a turn nobody sends. A routine is approved for
 * one place, and that holds for every turn of its run and of the agents its run opened, so each
 * unattended turn passes here: what the outbox owes (`gate`), a first prompt (`mayOpen`) and an
 * extension's message (`refusal`).
 */
export class UnattendedTurns {
    private readonly deps: UnattendedTurnsDeps;

    constructor(deps: UnattendedTurnsDeps) {
        this.deps = deps;
    }

    readonly gate: TurnGate = (handler) => async (entry) => {
        const { chats, openChat } = this.deps;
        const chatId = entry.target;

        if (!this.deps.routines().heldToPlace(chatId)) {
            return await handler(entry);
        }

        // A stored chat takes I/O to load, in which its project may move, so it loads before the look.
        await openChat(chatId);

        // The handler finds nothing to say either, and a run is not failed for work that is over.
        if (this.lapsed(entry)) {
            return await handler(entry);
        }

        const look = await this.deps.routines().lookAtPlace(chatId);

        if (look.kind === 'open') {
            return await handler(entry);
        }

        if (look.kind === 'busy') {
            return 'wait';
        }

        await this.refuse(chatId, look.reason, entry.kind === 'wake-parent' || entry.kind === 'deliver-lost-work');

        if (entry.kind === 'wake-parent') {
            await this.deps.tasks.dropWake(chatId);
        }

        if (entry.kind === 'resume-run') {
            chats.abandonRun(chatId, entry.payload.turnId, notResumedNote(look.reason));
        } else {
            chats.get(chatId)?.addNote('warning', look.reason);
        }

        // Last, since a chat counts as busy until its turn ended.
        await this.deps.endProcess(chatId);

        return undefined;
    };

    /* Why a message no person sends may not go to this chat; null when it may. Nothing else changes, since nothing was owed. */
    async refusal(chatId: string): Promise<string | null> {
        const look = await this.deps.routines().lookAtPlace(chatId);

        return look.kind === 'open' ? null : look.reason;
    }

    /* Whether the first prompt of an agent that is opening may still be sent. One that may not ends what waited for it. */
    async mayOpen(chatId: string): Promise<boolean> {
        const reason = await this.refusal(chatId);

        if (reason === null) {
            return true;
        }

        await this.refuse(chatId, reason, false);
        // The chat as it is in memory: asking for it would wait on the opening this is part of.
        this.deps.chats.get(chatId)?.addNote('warning', reason);

        return false;
    }

    /* Whether the work of this entry was done or dropped meanwhile. */
    private lapsed(entry: OutboxEntry): boolean {
        if (entry.kind === 'wake-parent') {
            return this.deps.tasks.pendingWake(entry.target).length === 0;
        }

        if (entry.kind === 'deliver-message') {
            return this.deps.notices.waiting(entry.target).length === 0;
        }

        return entry.kind === 'deliver-lost-work' && this.deps.chats.get(entry.target)?.owesRestartWake(entry.payload.noteId) !== true;
    }

    /*
     * Ends what waits for a turn that never comes: the run of the chat, or the task of a child, whose
     * failure goes to the chat that gave it. `unfinished` is work the run itself had out, without which a
     * run noted as done is not.
     */
    private async refuse(chatId: string, reason: string, unfinished: boolean): Promise<void> {
        // First, since a chat that stops waiting is read as a run that stopped on the limit alone.
        await this.deps.routines().turnRefused(chatId, reason, unfinished);
        this.deps.coordinator.agentEnded(chatId, reason);
        await this.deps.coordinator.settled();
        this.deps.chats.get(chatId)?.lapseResume();
    }
}
