import { offerDraft } from '@adecore/agents-react/chat';
import { planToMarkdown } from '@adecore/plan';
import { copyText, messageOf } from '@adecore/ui';
import { isCanvasView, isChatHostView, type Plan, type PlanStepState } from '@ruimte/contracts';
import i18next from 'i18next';
import { create } from 'zustand';
import { perform } from '@/action-port/perform';
import { focusNodeAction } from '@/action-port/person-actions';
import { foldableIds, resultsText, revealOptions, type PlanFilter } from '@/plan/plan-view';
import { revealNode, showInPlace, showView } from '@/project/views';
import { openViewIds } from '@/state/document';
import { hiddenAgents } from '@/state/hidden-agents';
import { endpointKey } from '@/state/keys';
import { placeOfNode } from '@/state/places';
import { useToasts } from '@/state/toasts';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { agentChatDialog } from '@/surface/agent-chat-dialog';

interface PlanViewPrefs {
    filter: PlanFilter;
    collapseDone: boolean;
    /* Folded sections and parent steps, by `endpointKey` of the chat and the plan id. */
    collapsed: Readonly<Record<string, readonly string[]>>;
    setFilter(filter: PlanFilter): void;
    setCollapseDone(on: boolean): void;
    toggleCollapsed(planKey: string, itemId: string): void;
    setCollapsed(planKey: string, itemIds: readonly string[]): void;
}

const NO_IDS: readonly string[] = [];

/* How this client looks at plans. It stays in this window and never goes into a plan. */
export const usePlanViewPrefs = create<PlanViewPrefs>((set, get) => ({
    filter: 'all',
    collapseDone: false,
    collapsed: {},
    setFilter(filter) {
        set({ filter });
    },
    setCollapseDone(on) {
        set({ collapseDone: on });
    },
    toggleCollapsed(planKey, itemId) {
        const current = get().collapsed[planKey] ?? NO_IDS;
        const next = current.includes(itemId) ? current.filter((id) => id !== itemId) : [...current, itemId];
        set({ collapsed: { ...get().collapsed, [planKey]: next } });
    },
    setCollapsed(planKey, itemIds) {
        set({ collapsed: { ...get().collapsed, [planKey]: itemIds } });
    }
}));

export function planViewKey(endpointId: string, chatId: string, planId: string): string {
    return `${endpointKey(endpointId, chatId)}:${planId}`;
}

export function collapseAll(planKey: string, plan: Pick<Plan, 'items'>): void {
    usePlanViewPrefs.getState().setCollapsed(planKey, foldableIds(plan));
}

/* Collapse done would keep finished groups folded, and "all" has to mean all. */
export function expandAll(planKey: string): void {
    usePlanViewPrefs.getState().setCollapsed(planKey, NO_IDS);
    usePlanViewPrefs.getState().setCollapseDone(false);
}

interface PlanReveal {
    /* The step the list scrolls to and lights up; the nonce makes a second click on the same step count. */
    target: { planKey: string; stepId: string; nonce: number } | null;
    reveal(planKey: string, stepId: string): void;
}

export const usePlanReveal = create<PlanReveal>((set, get) => ({
    target: null,
    reveal(planKey, stepId) {
        set({ target: { planKey, stepId, nonce: (get().target?.nonce ?? 0) + 1 } });
    }
}));

export function revealPlanStep(planKey: string, plan: Pick<Plan, 'items'>, stepId: string): void {
    const prefs = usePlanViewPrefs.getState();
    const current = { filter: prefs.filter, collapseDone: prefs.collapseDone, collapsed: new Set(collapsedOf(prefs.collapsed, planKey)) };
    const next = revealOptions(plan, current, stepId);
    if (next.filter !== current.filter) {
        prefs.setFilter(next.filter);
    }
    if (next.collapseDone !== current.collapseDone) {
        prefs.setCollapseDone(next.collapseDone);
    }
    if (next.collapsed.size !== current.collapsed.size) {
        prefs.setCollapsed(planKey, [...next.collapsed]);
    }
    usePlanReveal.getState().reveal(planKey, stepId);
}

export function collapsedOf(collapsed: PlanViewPrefs['collapsed'], planKey: string): readonly string[] {
    return collapsed[planKey] ?? NO_IDS;
}

/* Brings a chat into view. A hidden agent opens over the window, and one in a terminal has nothing to open, so that brings the chat that opened it. */
export function focusChat(chatId: string, place: WorkspaceStores = placeOfNode(chatId)): void {
    const agent = hiddenAgents(place).find((candidate) => candidate.id === chatId);

    if (agent !== undefined) {
        if (agent.kind === 'chat') {
            agentChatDialog.set(agent.id);
        } else {
            revealNode(agent.openedBy, place);
        }

        return;
    }

    const document = place.document.getState();
    const { views } = document;
    if (views.some((view) => isChatHostView(view) && view.id === chatId)) {
        showView(chatId, {}, place);
        return;
    }
    const open = new Set(openViewIds(document));
    const holding = views.find((view) => isCanvasView(view) && open.has(view.id) && place.canvases.peek(view.id)?.getState().nodes[chatId] !== undefined);
    if (holding) {
        showInPlace(holding.id, place);
        focusNodeAction(holding.id, chatId, place);
        return;
    }
    revealNode(chatId, place);
}

export function copyPlanMarkdown(plan: Plan): void {
    copyText(planToMarkdown(plan));
    useToasts.getState().show({ kind: 'success', title: i18next.t('plan:toast.copied') });
}

/*
 * Puts the failed and blocked steps in the chat's prompt, and never sends it: the person does. The
 * chat comes into focus as well, so the text is in front of them.
 */
export function sendResultsToChat(chatId: string, plan: Plan): void {
    const text = resultsText(plan);
    if (text === null) {
        return;
    }
    offerDraft(chatId, text);
    focusChat(chatId);
}

/* The tick already showed; a refusal put the plan back, and this says why. */
function notChanged(error: unknown): void {
    useToasts.getState().show({ kind: 'error', title: i18next.t('plan:toast.notChanged'), description: messageOf(error) });
}

export function setPlanStepsAction(chatId: string, planId: string, stepIds: string[], state: PlanStepState): void {
    perform('plan.setStepState', { chatId, planId, stepIds, state, note: null }).catch(notChanged);
}

export function notePlanStepAction(chatId: string, planId: string, stepId: string, text: string): void {
    perform('plan.addNote', { chatId, planId, stepId, text }).catch(notChanged);
}

/* Null lifts the lock of every step of the plan. */
export function unlockPlanStepsAction(chatId: string, planId: string, stepIds: string[] | null): void {
    perform('plan.unlock', { chatId, planId, stepIds }).catch(notChanged);
}
