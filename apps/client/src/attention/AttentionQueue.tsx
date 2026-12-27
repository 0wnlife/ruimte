import { ChatScopeContext } from '@adecore/agents-react';
import { useChats } from '@adecore/agents-react/state';
import { Button, Dialog, Icon, IconButton, Pill, ScrollArea, Tooltip } from '@adecore/ui';
import { formatNumber, useFormatLocale } from '@adecore/ui/format';
import { isHiddenChatView } from '@ruimte/contracts';
import { Check, TriangleAlert, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { WaitingPrompt } from '@/attention/NeedsYouCard';
import { revealNode } from '@/project/views';
import { nodeWork } from '@/state/agent-work';
import { groupAttention, useAttention } from '@/state/attention';
import { useEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { endpointKey, endpointOfNode } from '@/state/keys';
import { nodeStop, type NodeStop } from '@/state/node-stop';
import { useProcessWarnings } from '@/state/processes';
import { useProject } from '@/state/project';
import { nodeProvider, nodeStatus, useSessions } from '@/state/sessions';
import { useSnoozes } from '@/state/snooze';
import { useTasks } from '@/state/tasks';
import { projectNodes, useProjectNodes, type ProjectNodeRef } from '@/state/view-nodes';
import { compareWaits, useWaitingSince, waitDetailsOf } from '@/state/waiting';
import { bringPromptToFront } from '@/surface/canvas/prompt-stack';
import type { SidebarNode } from '@/surface/sidebar-rows';
import { useMediaQuery } from '@/surface/useMediaQuery';
import { chatScopeOf } from '@/workspace/chat-scope';
import { BackgroundMark } from './BackgroundMark';
import { useCardWaits } from './card-waits';
import { closeAttentionQueue, useAttentionQueue } from './queue';
import { StopMark } from './StopMark';
import { WaitLabel } from './WaitLabel';
import { WorkingMark } from './WorkingMark';

function QueueGroup({ label, count, children }: { label: string; count: number; children: ReactNode }) {
    return (
        <>
            <p className="flex justify-between gap-2 px-3 py-2 text-xs font-medium text-text-muted">
                <span>{label}</span>
                <span className="tabular-nums">{formatNumber(count)}</span>
            </p>
            {children}
        </>
    );
}

/* A terminal, or a chat of an older machine, whose status is all that says it failed. */
const STATUS_ERROR: NodeStop = { state: 'failed', kind: 'error', at: 0 };

function SilentMark() {
    const { t } = useTranslation('shell');

    return (
        <Tooltip label={t('attention.silentTurn')}>
            <span role="img" aria-label={t('attention.silentTurn')} className="inline-flex shrink-0 text-status-needs-you">
                <Icon icon={TriangleAlert} size={12} />
            </span>
        </Tooltip>
    );
}

function QueueBody({
    projectName,
    initialFocus,
    fallbackFocus
}: {
    projectName: string;
    initialFocus: RefObject<HTMLButtonElement | null>;
    fallbackFocus: RefObject<HTMLButtonElement | null>;
}) {
    const { t } = useTranslation('shell');
    useFormatLocale();
    const endpointId = useEndpointId();
    const nodes = useProjectNodes();
    const sessions = useSessions((state) => state.byKey);
    const chats = useChats((state) => state.activityByKey);
    const unseen = useAttention((state) => state.unseen);
    const snoozes = useSnoozes((state) => state.byKey);
    const tasks = useTasks((state) => state.byEndpoint);
    const since = useWaitingSince((state) => state.byKey);
    const cardWaits = useCardWaits();
    const warnings = useProcessWarnings((state) => state.byEndpoint);
    const [selected, setSelected] = useState<string | null>(null);
    const [answered, setAnswered] = useState<string | null>(null);
    const views = useDocument((state) => state.views);
    const wide = useMediaQuery('(min-width: 768px)');
    const rows = useRef(new Map<string, HTMLButtonElement>());
    const back = useRef<HTMLButtonElement | null>(null);
    const detail = useRef<HTMLDivElement | null>(null);
    const detailRequested = useRef(false);
    const restoreRow = useRef<string | null>(null);
    const previous = useRef<{ id: string | null; wide: boolean }>({ id: null, wide });

    const groups = groupAttention(nodes, sessions, chats, endpointId, unseen, snoozes, tasks);
    const waiting = new Set(groups.needsYou);
    const details = new Map(nodes.map((node) => [node.id, waitDetailsOf(node, sessions, chats, since, endpointId, cardWaits)]));
    const asks = nodes.filter((node) => waiting.has(node.id)).sort((before, next) => compareWaits(details.get(before.id), details.get(next.id)));
    const isSilent = (node: ProjectNodeRef): boolean =>
        (warnings[endpointOfNode(node, endpointId)] ?? []).some((alert) => alert.kind === 'silent' && alert.nodeId === node.id);
    const among = (ids: readonly string[]): ProjectNodeRef[] => nodes.filter((node) => ids.includes(node.id));
    const stopped = new Set([...groups.failed, ...groups.paused]);
    const working = among(groups.working).filter((node) => !stopped.has(node.id));
    // The most urgent first, and every node in one group only.
    const sections = [
        { key: 'waiting', nodes: asks },
        { key: 'failed', nodes: among(groups.failed) },
        { key: 'silent', nodes: working.filter(isSilent) },
        { key: 'paused', nodes: among(groups.paused) },
        { key: 'working', nodes: working.filter((node) => !isSilent(node)) },
        { key: 'finished', nodes: among(groups.finished) }
    ] as const;
    const left = asks.length + groups.failed.length + groups.finished.length;
    const entries = sections.flatMap((section) => section.nodes);
    const active = entries.find((node) => node.id === selected) ?? entries[0] ?? null;
    const machine = active === null ? endpointId : endpointOfNode(active, endpointId);
    const hidden = active !== null && views.some((view) => view.id === active.id && isHiddenChatView(view));
    const preview: SidebarNode | null =
        active === null
            ? null
            : {
                  id: active.id,
                  title: active.title,
                  kind: active.kind,
                  provider: nodeProvider(active, chats, endpointId) ?? null,
                  status: nodeStatus(active, sessions, chats, endpointId) ?? null,
                  draft: false
              };

    useLayoutEffect(() => {
        const before = previous.current;
        const removed = before.id !== null && !rows.current.has(before.id);
        const layoutChanged = before.wide !== wide;
        const displaced = removed && (document.activeElement === document.body || detail.current?.contains(document.activeElement) === true);

        if (restoreRow.current !== null) {
            rows.current.get(restoreRow.current)?.focus();
            restoreRow.current = null;
        } else if (!wide && selected !== null && (detailRequested.current || layoutChanged || displaced)) {
            (active === null ? fallbackFocus.current : back.current)?.focus();
        } else if (displaced || (wide && layoutChanged && selected !== null)) {
            (active === null ? fallbackFocus.current : rows.current.get(active.id))?.focus();
        }

        detailRequested.current = false;
        previous.current = { id: active?.id ?? null, wide };
    }, [active, fallbackFocus, selected, wide]);

    const openSession = (): void => {
        if (active !== null && projectNodes().some((node) => node.id === active.id)) {
            closeAttentionQueue();
            revealNode(active.id);
            bringPromptToFront(active.id);
        }
    };

    const markOf = (node: ProjectNodeRef, section: (typeof sections)[number]['key']): ReactNode => {
        switch (section) {
            case 'waiting':
                return <WaitLabel detail={details.get(node.id)} />;
            case 'failed':
            case 'paused':
                return <StopMark stop={nodeStop(node, chats, endpointId) ?? STATUS_ERROR} />;
            case 'silent':
                return <SilentMark />;
            case 'working': {
                const work = nodeWork(node, sessions, chats, endpointId, tasks[endpointOfNode(node, endpointId)]);
                const chat = { chatId: node.kind === 'terminal' ? undefined : node.id, endpointId: endpointOfNode(node, endpointId) };

                return work === 'background' ? <BackgroundMark {...chat} /> : <WorkingMark plain delegating={work === 'delegating'} {...chat} />;
            }
            case 'finished':
                return (
                    <Pill size="sm" tone="muted" icon={<Icon icon={Check} size={12} />}>
                        <span className="sr-only">{t('attention.finished')}</span>
                    </Pill>
                );
        }
    };

    const row = (node: ProjectNodeRef, section: (typeof sections)[number]['key']) => {
        return (
            <Button
                key={node.id}
                ref={(element) => {
                    if (element === null) {
                        rows.current.delete(node.id);
                    } else {
                        rows.current.set(node.id, element);
                    }

                    if (active?.id === node.id) {
                        initialFocus.current = element;
                    }
                }}
                className={`h-auto w-full items-start justify-start gap-2 whitespace-normal px-3 py-2 text-left ${active?.id === node.id ? 'bg-surface-hover text-text' : ''}`}
                aria-pressed={active?.id === node.id}
                onClick={() => {
                    detailRequested.current = true;
                    setAnswered(null);
                    setSelected(node.id);
                }}
            >
                <span className="line-clamp-2 min-w-0 grow break-words">{node.title}</span>
                {markOf(node, section)}
            </Button>
        );
    };

    if (entries.length === 0) {
        return (
            <>
                <Dialog.Description className="px-5">{t('attention.project', { project: projectName })}</Dialog.Description>
                <p className="px-5 pb-5 pt-6 text-sm text-text-muted">{t('attention.empty')}</p>
            </>
        );
    }

    return (
        <>
            <Dialog.Description className="px-5 pb-4">
                {left === 0
                    ? t('attention.project', { project: projectName })
                    : t('attention.projectLeft', { project: projectName, count: formatNumber(left) })}
            </Dialog.Description>
            <div className="grid min-h-0 grow border-t border-border md:h-[28rem] md:grid-cols-[18rem_minmax(0,1fr)]">
                <ScrollArea className={`max-h-60 border-border md:max-h-none md:border-r ${selected === null ? '' : 'hidden md:flex'}`} viewportClassName="p-2">
                    {sections
                        .filter((section) => section.nodes.length > 0)
                        .map((section) => (
                            <QueueGroup key={section.key} label={t(`attention.${section.key}`)} count={section.nodes.length}>
                                {section.nodes.map((node) => row(node, section.key))}
                            </QueueGroup>
                        ))}
                    {answered !== null && (
                        <p role="status" className="px-3 py-2 text-xs text-text-muted">
                            {t('attention.answered', { title: answered })}
                        </p>
                    )}
                </ScrollArea>
                <ScrollArea viewportRef={detail} className={selected === null ? 'hidden md:flex' : ''}>
                    <Button
                        ref={back}
                        className="m-2 md:hidden"
                        onClick={() => {
                            restoreRow.current = active?.id ?? null;
                            setSelected(null);
                        }}
                    >
                        {t('attention.backToList')}
                    </Button>
                    {preview && (
                        <ChatScopeContext.Provider value={chatScopeOf(machine)}>
                            <WaitingPrompt
                                key={endpointKey(machine, preview.id)}
                                endpointId={machine}
                                node={preview}
                                onOpen={hidden ? undefined : openSession}
                                onFocusEmpty={() => {
                                    (wide ? rows.current.get(preview.id) : back.current)?.focus();
                                }}
                                onSent={() => setAnswered(preview.title)}
                                summary
                                completed={!waiting.has(preview.id)}
                                preferredKind={details.get(preview.id)?.kind}
                            />
                        </ChatScopeContext.Provider>
                    )}
                </ScrollArea>
            </div>
        </>
    );
}

export function AttentionQueue() {
    const { t } = useTranslation('shell');
    const projectKey = useAttentionQueue((state) => state.projectKey);
    const project = useProject((state) => state.current);
    const endpointId = useEndpointId();
    const initialFocus = useRef<HTMLButtonElement | null>(null);
    const closeButton = useRef<HTMLButtonElement | null>(null);
    const currentKey = project === null ? null : endpointKey(endpointId, project.projectId);
    const open = projectKey !== null && projectKey === currentKey;

    useEffect(() => {
        if (projectKey !== currentKey) {
            closeAttentionQueue();
        }
    }, [projectKey, currentKey]);

    return (
        <Dialog.Root open={open} onOpenChange={(next) => !next && closeAttentionQueue()}>
            <Dialog.Popup
                initialFocus={initialFocus}
                className="flex max-h-[calc(100dvh-2rem)] w-[800px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0"
            >
                <div className="flex items-center gap-3 px-5 pt-5">
                    <Dialog.Title size="lg" className="grow">
                        {t('attention.title')}
                    </Dialog.Title>
                    <IconButton ref={closeButton} icon={X} label={t('common:action.close')} onClick={closeAttentionQueue} />
                </div>
                {open && <QueueBody projectName={project?.name ?? ''} initialFocus={initialFocus} fallbackFocus={closeButton} />}
            </Dialog.Popup>
        </Dialog.Root>
    );
}
