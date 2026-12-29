import { useChatHost } from '@adecore/agents-react';
import { pageKey, answerPrompt, promptCreatedAt, useFocusAfterAnswer, usePromptSession, PROMPT_SURFACE, PromptView } from '@adecore/agents-react/prompts';
import { useProviders } from '@adecore/agents-react/state';
import { ButtonGroup, ErrorBoundary, Icon, IconButton, Menu, Pill, Tooltip, isApplePlatform } from '@adecore/ui';
import { formatClock, formatMoment } from '@adecore/ui/format';
import clsx from 'clsx';
import { AlarmClock, AlarmClockOff, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { StoreApi } from 'zustand';
import { focusNodeAction, PERSON_PROMPT_CLIENTS } from '@/action-port/person-actions';
import { idOfPrompt, stackFront, type CanvasPrompt } from '@/attention/canvas-prompts';
import { ABOVE_DOCK_CLASS, CANVAS_FLOOR_ATTRIBUTE } from '@/canvas/overlay-attributes';
import { useCanvasPrompts } from '@/canvas/use-canvas-prompts';
import { showLaunchOutput } from '@/launches/actions';
import { agentName } from '@/processes/format';
import { designChatInFront } from '@/project/views';
import { promptHeadline } from '@/prompts/prompt-headline';
import { isRuimtePrompt } from '@/prompts/ruimte-prompts';
import type { CanvasNode, CanvasState } from '@/state/canvas';
import { useNodeStatus } from '@/state/chats';
import { useEndpointId } from '@/state/current-endpoint';
import { useEndpointOfNode } from '@/state/keys';
import { placeOf, placeOfNode, useCanvasesOf, useViewsByProject, workInProject, type PlacedView } from '@/state/places';
import { snoozeOf, useSnoozes } from '@/state/snooze';
import {
    bringPromptToFront,
    leavePromptStack,
    PROMPT_STACK_ATTRIBUTE,
    registerPromptStack,
    usePromptFold,
    usePromptFront,
    useSnoozedList
} from '@/surface/canvas/prompt-stack';
import { isTypingTarget } from '@/surface/canvas/typing-target';
import { SnoozeButton } from '@/surface/Snooze';
import { StatusDot } from '@/surface/StatusDot';
import { useTransportStatus } from '@/transport/status';

/* Marks the chevron that folds or opens the stack, which keeps the keyboard across the change. */
const FOLD_ATTRIBUTE = 'data-prompt-fold';

/* Names the node of a row in the snoozed list, so a request for that node can put the keyboard on it. */
const SNOOZED_OWNER_ATTRIBUTE = 'data-snoozed-owner';

/* Whether a prompt is the one a request to bring `nodeId` (a node, an owner without one, or the prompt itself) to the front means. */
function asks(prompt: CanvasPrompt, nodeId: string): boolean {
    // A child's card stands under its parent's node, and comes to the front for either.
    return prompt.sourceNodeId === nodeId || prompt.subject.nodeId === nodeId || prompt.ownerId === nodeId || prompt.id === nodeId;
}

/* A card of the project stands for no node: it has no status, no snooze and no node to go to. */
function isNodeless(prompt: CanvasPrompt): boolean {
    return prompt.surface === 'project';
}

/* Where a card of the project leads instead of to a node: the launches panel on the launch it asks about. */
function showProjectOwner(prompt: CanvasPrompt): void {
    const { subject } = prompt;
    const data = subject.kind === 'host' && isRuimtePrompt(subject.prompt) ? subject.prompt.data : null;
    const place = data?.kind === 'launch-approval' && data.approval.projectId !== undefined ? placeOf(data.approval.projectId) : null;

    // The panel is of the project in front.
    if (place !== null) {
        workInProject(place);
    }

    showLaunchOutput(data?.kind === 'launch-approval' ? data.approval.launchId : undefined);
}

type Canvases = readonly StoreApi<CanvasState>[];

function canvasWith(canvases: Canvases, nodeId: string): StoreApi<CanvasState> | undefined {
    return canvases.find((canvas) => canvas.getState().nodes[nodeId] !== undefined);
}

/* A node on whichever of the canvases holds it. */
function useNodeOn(canvases: Canvases, nodeId: string): CanvasNode | undefined {
    const subscribe = (listener: () => void): (() => void) => {
        // A camera that moves changes no node, and it moves on every frame of a pan.
        const offs = canvases.map((canvas) => canvas.subscribe((state, previous) => state.nodes !== previous.nodes && listener()));

        return () => {
            for (const off of offs) {
                off();
            }
        };
    };

    return useSyncExternalStore(subscribe, () => canvasWith(canvases, nodeId)?.getState().nodes[nodeId]);
}

/* The machine a prompt's owner runs on, which is where its snooze is kept. */
function useOwnerMachine(canvases: Canvases, ownerId: string): string {
    const endpointId = useEndpointId();
    const node = useNodeOn(canvases, ownerId);
    return useEndpointOfNode(node, endpointId);
}

/* Where the stack stands: bottom center, above the dock while it shows. */
function StackPlace({ stackId, dockShown, children }: { stackId: string; dockShown: boolean; children: ReactNode }) {
    return (
        <div
            {...{ [PROMPT_STACK_ATTRIBUTE]: stackId }}
            className={clsx(
                'pointer-events-none absolute inset-x-0 flex justify-center px-4 transition-[bottom] duration-200',
                dockShown ? ABOVE_DOCK_CLASS : 'bottom-4'
            )}
        >
            {children}
        </div>
    );
}

/* A snoozed node in the list, which ends its snooze. */
function SnoozedRow({ prompt, count, canvases }: { prompt: CanvasPrompt; count: number; canvases: Canvases }) {
    const { t } = useTranslation(['canvas', 'shell']);
    const { ownerId } = prompt;
    const node = useNodeOn(canvases, ownerId);
    const machine = useOwnerMachine(canvases, ownerId);
    const until = useSnoozes((s) => snoozeOf(s.byKey, machine, ownerId));
    const unsnooze = (): void => {
        useSnoozes.getState().unsnooze(machine, ownerId);
        bringPromptToFront(ownerId);
    };

    return (
        <Menu.Item {...{ [SNOOZED_OWNER_ATTRIBUTE]: ownerId }} onClick={unsnooze}>
            <Icon icon={AlarmClockOff} size={14} />
            {/* Read as part of the row, so its name says what a press does and the count and time stay in it. */}
            <span className="sr-only">{`${t('shell:snooze.unsnooze')} `}</span>
            <span className="truncate">{node?.title ?? prompt.title}</span>
            <span className="shrink-0 text-text-muted tabular-nums">{t('promptStack.prompts', { count })}</span>
            {until !== null && <Menu.Hint>{formatMoment(until)}</Menu.Hint>}
        </Menu.Item>
    );
}

/* One row per snoozed node, each ending its snooze early. The snooze clock takes a row out by itself once its time runs out. */
function SnoozedMenu({
    snoozed,
    canvases,
    open,
    focusOwner,
    onOpenChange
}: {
    snoozed: readonly CanvasPrompt[];
    canvases: Canvases;
    open: boolean;
    focusOwner: string | null;
    onOpenChange(open: boolean): void;
}) {
    const { t } = useTranslation('canvas');
    const owners = snoozed.filter((prompt, index) => snoozed.findIndex((other) => other.ownerId === prompt.ownerId) === index);
    // After the menu put the keyboard on its list, so the row asked for is the one that is highlighted.
    useEffect(() => {
        if (!open || focusOwner === null) {
            return;
        }
        const frame = requestAnimationFrame(() => {
            document.querySelector<HTMLElement>(`[${SNOOZED_OWNER_ATTRIBUTE}="${CSS.escape(focusOwner)}"]`)?.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [open, focusOwner]);
    return (
        <Menu.Root open={open} onOpenChange={onOpenChange}>
            <Menu.Trigger className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-raised px-2.5 py-0.5 text-xs text-text-muted shadow-float hover:text-text">
                <Icon icon={AlarmClock} size={12} />
                {t('promptStack.snoozed', { count: owners.length })}
            </Menu.Trigger>
            <Menu.Popup align="end" className="min-w-56">
                <Menu.Group>
                    <Menu.GroupLabel>{t('promptStack.snoozedList')}</Menu.GroupLabel>
                    {owners.map((owner) => (
                        <SnoozedRow
                            key={owner.ownerId}
                            prompt={owner}
                            count={snoozed.filter((prompt) => prompt.ownerId === owner.ownerId).length}
                            canvases={canvases}
                        />
                    ))}
                </Menu.Group>
            </Menu.Popup>
        </Menu.Root>
    );
}

function useAskingStatus(canvases: Canvases, prompt: CanvasPrompt) {
    const node = useNodeOn(canvases, prompt.sourceNodeId ?? prompt.subject.nodeId);
    const status = useNodeStatus(node ?? { id: prompt.sourceNodeId ?? prompt.subject.nodeId, kind: prompt.surface === 'terminal' ? 'terminal' : 'chat' });
    return isNodeless(prompt) ? undefined : status;
}

/* Which node is asking, and the way through the stack. Drawn only in the stack, never in a chat. */
function SourceRow({
    prompt,
    canvases,
    index,
    count,
    onStep,
    onGoTo,
    onFold
}: {
    prompt: CanvasPrompt;
    canvases: Canvases;
    index: number;
    count: number;
    onStep(delta: number): void;
    onGoTo(): void;
    onFold(): void;
}) {
    const { t } = useTranslation('canvas');
    const status = useAskingStatus(canvases, prompt);
    const machine = useOwnerMachine(canvases, prompt.ownerId);
    return (
        <div className="flex min-w-0 items-center gap-2 border-b border-dashed border-border px-3 py-1.5 text-xs text-text-muted">
            {status && <StatusDot status={status} />}
            <Tooltip label={t(isNodeless(prompt) ? 'promptStack.goToLaunches' : 'promptStack.goToNode')}>
                <button type="button" className="min-w-0 truncate font-medium text-text hover:underline" onClick={onGoTo}>
                    {prompt.title}
                </button>
            </Tooltip>
            <span className="min-w-0 shrink-0 truncate">
                {[
                    prompt.provider === null ? null : agentName(prompt.provider),
                    isNodeless(prompt) ? null : prompt.surface,
                    formatClock(promptCreatedAt(prompt.subject))
                ]
                    .filter((part) => part !== null)
                    .join(' · ')}
            </span>
            <span className="grow" />
            {count > 1 && (
                <ButtonGroup render={<span />} className="shrink-0">
                    <IconButton icon={ChevronLeft} size="xs" label={t('promptStack.previous')} disabled={index === 0} onClick={() => onStep(-1)} />
                    <span className="px-1 tabular-nums">{t('promptStack.position', { index: index + 1, count })}</span>
                    <IconButton icon={ChevronRight} size="xs" label={t('promptStack.next')} disabled={index === count - 1} onClick={() => onStep(1)} />
                </ButtonGroup>
            )}
            {!isNodeless(prompt) && <SnoozeButton endpointId={machine} nodeId={prompt.ownerId} />}
            <IconButton {...{ [FOLD_ATTRIBUTE]: '' }} icon={ChevronDown} size="xs" label={t('promptStack.fold')} aria-expanded onClick={onFold} />
        </div>
    );
}

/*
 * The stack folded into one line: who asks, how many wait, and the first words of the front prompt.
 * The prompt still waits and still needs you; only the card is out of the way.
 */
function FoldedBar({ prompt, canvases, count, onGoTo, onOpen }: { prompt: CanvasPrompt; canvases: Canvases; count: number; onGoTo(): void; onOpen(): void }) {
    const { t } = useTranslation('canvas');
    const status = useAskingStatus(canvases, prompt);
    const machine = useOwnerMachine(canvases, prompt.ownerId);
    return (
        <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-text-muted">
            {status && <StatusDot status={status} />}
            <Tooltip label={t(isNodeless(prompt) ? 'promptStack.goToLaunches' : 'promptStack.goToNode')}>
                <button type="button" className="max-w-40 shrink-0 truncate font-medium text-text hover:underline" onClick={onGoTo}>
                    {prompt.title}
                </button>
            </Tooltip>
            {count > 1 && (
                <Pill size="sm" className="shrink-0 tabular-nums">
                    {t('promptStack.waiting', { count })}
                </Pill>
            )}
            {/* The chevron is the keyboard's way in; this is the wide target for a pointer. */}
            <button type="button" tabIndex={-1} className="min-w-0 grow truncate text-left" onClick={onOpen}>
                {promptHeadline(prompt.subject)}
            </button>
            {!isNodeless(prompt) && <SnoozeButton endpointId={machine} nodeId={prompt.ownerId} />}
            <IconButton {...{ [FOLD_ATTRIBUTE]: '' }} icon={ChevronUp} size="xs" label={t('promptStack.open')} aria-expanded={false} onClick={onOpen} />
        </div>
    );
}

/*
 * What the chats and terminals on these canvases are asking, as a stack of cards above the dock: one canvas in a cell, or
 * all of a main canvas. `stackId` is the view or the main canvas, under which its fold and its snoozed list are kept. The
 * front card is the whole prompt; at most two edges behind it say more are waiting. It never takes
 * the keyboard by itself, so typing in a terminal goes on while a card arrives.
 */
export function PromptStack({ stackId, views, dockShown }: { stackId: string; views: readonly PlacedView[]; dockShown: boolean }) {
    const { t } = useTranslation('canvas');
    const canvases = useCanvasesOf(views);
    const byProject = useViewsByProject();
    const { prompts, snoozed } = useCanvasPrompts(canvases, [...byProject.keys()]);
    const snoozedOpen = useSnoozedList((s) => s.openFor === stackId);
    const focusOwner = useSnoozedList((s) => (s.openFor === stackId ? s.focusOwner : null));
    const setSnoozedOpen = (open: boolean): void => useSnoozedList.getState().setOpen(stackId, open);
    const disabled = useTransportStatus() !== 'open';
    const chatHost = useChatHost();
    const providers = useProviders((row) => row.providers);
    const session = usePromptSession({
        prompts,
        idOf: idOfPrompt,
        pick: stackFront,
        disabled
    });
    const { active, waiting, index } = session;
    const hasPrompt = active !== null;

    useEffect(() => (hasPrompt ? registerPromptStack(stackId) : undefined), [hasPrompt, stackId]);

    const container = useRef<HTMLDivElement>(null);
    // With no card left the keyboard goes back to where Mod+Shift+P took it from, or to the canvas.
    const refocus = useFocusAfterAnswer(active?.id ?? null, container, leavePromptStack);

    const front = usePromptFront((s) => s.request);
    const { setActive } = session;
    useEffect(() => {
        if (front === null) {
            return;
        }
        const target = waiting.find((prompt) => asks(prompt, front.nodeId));
        if (target) {
            setActive(target.id);
            usePromptFold.getState().open(stackId);
            usePromptFront.getState().consume(front.seq);
            return;
        }
        // A snoozed node stays snoozed; the list says why its prompt is not in front, with the way back.
        const asleep = snoozed.find((prompt) => asks(prompt, front.nodeId));
        if (asleep) {
            useSnoozedList.getState().setOpen(stackId, true, asleep.ownerId);
            usePromptFront.getState().consume(front.seq);
        }
    }, [front, waiting, snoozed, setActive, stackId]);

    const folded = usePromptFold((s) => s.folded.has(stackId));
    const empty = waiting.length === 0;
    /* Whether this stack has shown a prompt; a stack that mounts reads nothing at first, which is no quiet moment. */
    const seenWaiting = useRef(false);
    // A fold lasts while something waits: what asks after a quiet moment is new, and arrives open.
    useEffect(() => {
        if (!empty) {
            seenWaiting.current = true;
            return;
        }
        if (seenWaiting.current) {
            seenWaiting.current = false;
            usePromptFold.getState().open(stackId);
        }
    }, [empty, stackId]);

    const noneSnoozed = snoozed.length === 0;
    // A list whose last row woke is gone, and stays closed for the next snooze.
    useEffect(() => {
        if (noneSnoozed) {
            useSnoozedList.getState().setOpen(stackId, false);
        }
    }, [noneSnoozed, stackId]);

    const snoozedMenu = !noneSnoozed && (
        <SnoozedMenu snoozed={snoozed} canvases={canvases} open={snoozedOpen} focusOwner={focusOwner} onOpenChange={setSnoozedOpen} />
    );

    if (active === null) {
        return snoozedMenu ? (
            <StackPlace stackId={stackId} dockShown={dockShown}>
                <div {...{ [CANVAS_FLOOR_ATTRIBUTE]: 'wall' }} className="pointer-events-auto">
                    {snoozedMenu}
                </div>
            </StackPlace>
        ) : null;
    }

    const chatOrNodeId = active.sourceNodeId ?? active.subject.nodeId;
    // A later chat of a design asks from the design's node, which goes in front on that chat.
    const goTo = (): void => {
        if (isNodeless(active)) {
            showProjectOwner(active);

            return;
        }

        const owner = placeOfNode(chatOrNodeId);
        const nodeId = designChatInFront(chatOrNodeId, owner);
        const place = views.find(({ stores, viewId }) => stores === owner && stores.canvases.peek(viewId)?.getState().nodes[nodeId] !== undefined);

        if (place !== undefined) {
            // On a main canvas this brings the project of the canvas to the front, which the action after it means.
            place.stores.document.getState().focusMember(place.viewId);
            focusNodeAction(place.viewId, nodeId, owner);
        }
    };
    const reveal = (): void => {
        goTo();

        if (!isNodeless(active)) {
            const nodeId = designChatInFront(chatOrNodeId, placeOfNode(chatOrNodeId));
            canvasWith(canvases, nodeId)?.getState().activateNode(nodeId);
        }
    };
    const denyReason = active.subject.kind === 'chat' && providers.find((provider) => provider.kind === active.provider)?.capabilities.denyReason === true;
    const edges = Math.min(waiting.length - 1, 2);
    const step = (delta: number): void => {
        const next = waiting[index + delta];
        if (next) {
            // Folded, the keyboard stays on the bar's chevron, which outlives the change; there is no card to take it.
            if (!folded) {
                refocus.hold();
            }
            setActive(next.id);
        }
    };
    // Drawn at once, so the chevron of the other state is there to keep the keyboard.
    const setFolded = (next: boolean): void => {
        flushSync(() => {
            const fold = usePromptFold.getState();
            if (next) {
                fold.fold(stackId);
            } else {
                fold.open(stackId);
            }
        });
        container.current?.querySelector<HTMLElement>(`[${FOLD_ATTRIBUTE}]`)?.focus({ preventScroll: true });
    };

    return (
        <StackPlace stackId={stackId} dockShown={dockShown}>
            <div
                ref={container}
                // A card at the bottom of the canvas, which what an extension draws over the canvas walks up to (`overlay-attributes.ts`).
                {...{ [CANVAS_FLOOR_ATTRIBUTE]: 'wall' }}
                className="pointer-events-auto relative w-full max-w-xl"
                onPointerDownCapture={session.onPointerDownCapture}
                onClickCapture={session.onClickCapture}
                onKeyDown={(event) => {
                    const delta = pageKey(event.nativeEvent, isApplePlatform(), isTypingTarget(event.target));
                    if (delta !== null) {
                        event.preventDefault();
                        event.stopPropagation();
                        step(delta);
                    }
                }}
            >
                {folded ? (
                    <div className={`${PROMPT_SURFACE} focus-ring-within relative`}>
                        <FoldedBar prompt={active} canvases={canvases} count={waiting.length} onGoTo={goTo} onOpen={() => setFolded(false)} />
                    </div>
                ) : (
                    <>
                        {edges >= 2 && <div aria-hidden className={`${PROMPT_SURFACE} absolute inset-x-6 -top-3 h-4`} />}
                        {edges >= 1 && <div aria-hidden className={`${PROMPT_SURFACE} absolute inset-x-3 -top-1.5 h-4`} />}
                        <div className={`${PROMPT_SURFACE} focus-ring-within relative`}>
                            <ErrorBoundary label={t('promptStack.failed')} resetKeys={[active.id]} className="relative p-3">
                                <PromptView
                                    key={active.id}
                                    subject={active.subject}
                                    draft={session.draftOf(active.id)}
                                    onDraft={(draft) => session.setDraft(active.id, draft)}
                                    onAction={(action) => {
                                        refocus.hold();
                                        void session
                                            .act(active, () => answerPrompt(active.subject, action, PERSON_PROMPT_CLIENTS, chatHost))
                                            .then((result) => {
                                                if (result === 'failed') {
                                                    refocus.release();
                                                }
                                            });
                                    }}
                                    onReveal={reveal}
                                    more={0}
                                    hasDraft={false}
                                    denyReason={denyReason}
                                    disabled={disabled}
                                    sending={session.sending}
                                    error={session.errorOf(active.id)}
                                    top={
                                        <SourceRow
                                            prompt={active}
                                            canvases={canvases}
                                            index={index}
                                            count={waiting.length}
                                            onStep={step}
                                            onGoTo={goTo}
                                            onFold={() => setFolded(true)}
                                        />
                                    }
                                />
                            </ErrorBoundary>
                        </div>
                    </>
                )}
                {snoozedMenu && <div className="absolute right-0 bottom-full mb-4">{snoozedMenu}</div>}
            </div>
        </StackPlace>
    );
}
