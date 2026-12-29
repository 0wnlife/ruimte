import { EMPTY_DRAFT, joinDrafts, offerDraft, readDraft, setDraft } from '@adecore/agents-react/chat';
import type { Shortcut } from '@adecore/ui';
import type { AgentKind } from '@ruimte/contracts';
import i18next from 'i18next';
import { createNodeAction, linkNodesAction } from '@/action-port/person-actions';
import { useChatChooser } from '@/chat-offer/chat-chooser';
import { chatsLinkedTo } from '@/context/sources';
import { focusChat } from '@/plan/plan-actions';
import { showFileOnCanvas } from '@/project/on-canvas';
import { showInPlace } from '@/project/views';
import { canvasOfNode } from '@/state/canvas';
import { canvasInReach } from '@/state/canvas-target';
import { noteDraftChange } from '@/state/draft-sync';
import { chatWrittenTo, hiddenAgents } from '@/state/hidden-agents';
import { defaultNodeSize } from '@/state/node-size';
import { useToasts } from '@/state/toasts';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* Where the text came from, which decides what a new chat gets a line from. A folder is no node, so a new chat works in it instead. */
type SelectionSource = { readonly nodeId: string } | { readonly path: string } | { readonly folder: string };

/*
 * Text on its way to a chat's prompt. The block is what the draft receives, the label is what the
 * chooser says it adds. A file in a tab has no node, so it names its path and gets one when a new chat is asked for.
 */
export interface SelectionOffer {
    readonly block: string;
    readonly label: string;
    readonly source: SelectionSource;
    /* What the block names with `#`, so the chat reads it by id. */
    readonly reference?: { readonly id: string; readonly name: string };
    /* The key that opens the chooser, shown in its header. */
    readonly shortcut?: Shortcut;
    /* Called when the chooser closes without a pick, so the keyboard goes back to where the text was. */
    readonly returnFocus?: () => void;
    /* Called once the block is in a chat's prompt. */
    readonly onSent?: () => void;
}

/* A fence one backtick longer than any run in the text, so the text can never close its own block. */
function fenceOf(text: string): string {
    const longest = (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
    return '`'.repeat(Math.max(3, longest + 1));
}

/* `score.ts:24-31`, or `score.ts:24` for one line; lines count from 1. */
export function lineRangeLabel(path: string, startLine: number, endLine: number): string {
    return startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
}

/* A heading and the text under it as a fenced block, which stands on its own when the chat reads it. */
export function selectionBlock(heading: string, text: string, language: string | null): string {
    const body = text.replace(/\n+$/, '');
    const fence = fenceOf(body);
    return `${heading}\n${fence}${language ?? ''}\n${body}\n${fence}`;
}

/*
 * The chat whose draft gets text for `chatId`: itself, or for a hidden agent that takes no more work the chat that
 * opened it, with a line that says which agent it is about.
 */
function addressed(chatId: string, text: string, place: WorkspaceStores): { target: string; text: string } {
    const hidden = hiddenAgents(place);
    const target = chatWrittenTo(chatId, hidden);
    const agent = hidden.find((candidate) => candidate.id === chatId);

    return { target, text: target === chatId || agent === undefined ? text : `About the work of the agent "${agent.title}":\n\n${text}` };
}

/* Puts text in the draft of a chat and answers the chat that got it. */
export function offerToChat(chatId: string, text: string, place: WorkspaceStores): string {
    const { target, text: words } = addressed(chatId, text, place);

    offerDraft(target, words);

    return target;
}

/*
 * Puts a block in a chat's prompt, below what was typed, and brings that chat into view. It is never
 * sent: the person reads it and presses Enter. The blank line after the block is where they type.
 */
export function sendToChat(chatId: string, block: string, place: WorkspaceStores): void {
    focusChat(offerToChat(chatId, `${block}\n\n`, place), place);
}

/* `offerDraft` takes text alone, so a block with a `#` in it goes in with the whole draft, below what was typed. */
function sendReference(chatId: string, block: string, { id, name }: NonNullable<SelectionOffer['reference']>, place: WorkspaceStores): void {
    const { target, text } = addressed(chatId, `${block} `, place);

    setDraft(target, joinDrafts(readDraft(target), { ...EMPTY_DRAFT, text, references: [id], referenceNames: { [id]: name } }).draft);
    noteDraftChange(target);
    focusChat(target, place);
}

export function sendOffer(chatId: string, offer: SelectionOffer, place: WorkspaceStores): void {
    if (offer.reference === undefined) {
        sendToChat(chatId, offer.block, place);
    } else {
        sendReference(chatId, offer.block, offer.reference, place);
    }
    offer.onSent?.();
}

export function linkedChatsOfNode(nodeId: string, place: WorkspaceStores): string[] {
    const canvas = canvasOfNode(nodeId, place)?.getState();
    return canvas === undefined ? [] : chatsLinkedTo(canvas.nodes, canvas.texts, canvas.edges, nodeId);
}

async function startChatIn(folder: string, offer: SelectionOffer, provider: AgentKind | null, place: WorkspaceStores): Promise<string | null> {
    const viewId = canvasInReach(place.document.getState())?.id;

    if (viewId === undefined) {
        return null;
    }

    showInPlace(viewId, place);

    const chatId = await createNodeAction(
        'chat',
        {
            viewId,
            ...(folder === place.project.getState().current?.folder ? {} : { cwd: folder }),
            ...(provider === null ? {} : { provider })
        },
        place
    );

    if (chatId !== null) {
        sendOffer(chatId, offer, place);
    }

    return chatId;
}

/*
 * A new chat beside the node, with a line from it, and the block in its prompt. A file that is only a
 * tab becomes a node first, since a line needs something to start from. Null when no canvas could take it.
 */
export async function startLinkedChat(offer: SelectionOffer, provider: AgentKind | null, place: WorkspaceStores): Promise<string | null> {
    if ('folder' in offer.source) {
        return startChatIn(offer.source.folder, offer, provider, place);
    }

    const nodeId = 'nodeId' in offer.source ? offer.source.nodeId : await showFileOnCanvas(offer.source.path, place);
    const canvas = nodeId === null ? undefined : canvasOfNode(nodeId, place)?.getState();
    const box = nodeId === null ? undefined : canvas?.nodes[nodeId];
    if (nodeId === null || canvas === undefined || canvas.viewId === null || box === undefined) {
        return null;
    }
    const at = { x: box.x + box.w + 40 + defaultNodeSize('chat').w / 2, y: box.y + box.h / 2 };
    const chatId = await createNodeAction('chat', { viewId: canvas.viewId, at, ...(provider === null ? {} : { provider }) }, place);
    if (chatId === null) {
        return null;
    }
    await linkNodesAction(canvas.viewId, nodeId, chatId, place);
    sendOffer(chatId, offer, place);
    return chatId;
}

/* `startLinkedChat` with the failure said out loud, for the menus that have no place of their own to say it. */
export async function startLinkedChatOrTell(offer: SelectionOffer, provider: AgentKind | null, place: WorkspaceStores): Promise<void> {
    if ((await startLinkedChat(offer, provider, place)) === null) {
        useToasts.getState().show({ kind: 'error', title: i18next.t('chat:selection.noChat') });
    }
}

/*
 * What a command to add text to a chat does. One chat linked to the source is where it goes, with no
 * question asked; any other count opens the chooser at the point the caller names. `place` is the project the text is of.
 */
export function offerSelection(offer: SelectionOffer, at: { x: number; y: number }, place: WorkspaceStores): void {
    const linked = 'nodeId' in offer.source ? linkedChatsOfNode(offer.source.nodeId, place) : [];
    if (linked.length === 1) {
        sendOffer(linked[0]!, offer, place);
        return;
    }
    useChatChooser.getState().open(offer, at, place);
}
