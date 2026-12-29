import { useChatRow } from '@adecore/agents-react/state';
import { ContextMenu, DisabledReason, Icon } from '@adecore/ui';
import type { NodeRunsIn } from '@ruimte/contracts';
import { FolderGit2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Point } from '@/canvas-model/math';
import { useCanvas, useCanvasStore, type CanvasNode } from '@/state/canvas';
import { isScratchProject, useProject } from '@/state/project';
import { useProjectList, type ProjectRow } from '@/state/project-list';
import { useSessionRow } from '@/state/sessions';
import { NODE_KIND_ICONS } from '@/surface/canvas/node-icons';
import { useWorkspace } from '@/workspace/connections';

const KINDS = ['chat', 'terminal'] as const;

/* The projects of the workspace's machine a node of this canvas may run in: not this one and not Chats. */
function otherProjectsOf(rows: readonly ProjectRow[], endpointId: string | null, projectId: string | null): ProjectRow[] {
    return rows.filter(
        (row) =>
            row.endpointId === endpointId &&
            row.summary.projectId !== projectId &&
            row.summary.scratch !== true &&
            row.summary.available &&
            row.summary.closedAt == null
    );
}

/*
 * "Run in project": a chat or terminal on this canvas that runs in another project of this machine, in that
 * project's folder, worktrees and environment. The daemon binds it on the save that adds the node, and the
 * node stays this canvas's: its lines, references and tasks work as for any other node.
 */
export function ProjectRunItems({ at }: { at: () => Point }) {
    const { t } = useTranslation('canvas');
    const canvasStore = useCanvasStore();
    const viewId = useCanvas((s) => s.viewId);
    const endpointId = useWorkspace()?.connection.endpointId ?? null;
    const projectId = useProject((s) => s.current?.projectId ?? null);
    const scratch = useProject((s) => isScratchProject(s.current));
    const rows = useProjectList((s) => s.projects);
    const others = otherProjectsOf(rows, endpointId, projectId);
    if (viewId === null || scratch) {
        return null;
    }
    return (
        <ContextMenu.SubmenuRoot>
            <ContextMenu.SubmenuTrigger>
                <Icon icon={FolderGit2} size={14} /> {t('runsIn.menu')}
            </ContextMenu.SubmenuTrigger>
            <ContextMenu.Popup className="min-w-52">
                {others.length === 0 && (
                    <DisabledReason reason={t('runsIn.noneTip')}>
                        <ContextMenu.Item disabled>{t('runsIn.none')}</ContextMenu.Item>
                    </DisabledReason>
                )}
                {others.map(({ summary }) => (
                    <ContextMenu.SubmenuRoot key={summary.projectId}>
                        <ContextMenu.SubmenuTrigger>
                            <span className="flex min-w-0 flex-col">
                                <span className="truncate">{summary.name}</span>
                                <span className="truncate text-xs text-text-muted">{summary.folder}</span>
                            </span>
                        </ContextMenu.SubmenuTrigger>
                        <ContextMenu.Popup>
                            {KINDS.map((kind) => (
                                <ContextMenu.Item
                                    key={kind}
                                    onClick={() =>
                                        canvasStore
                                            .getState()
                                            .addNode(kind, at(), { runsIn: { projectId: summary.projectId, name: summary.name, folder: summary.folder } })
                                    }
                                >
                                    <Icon icon={NODE_KIND_ICONS[kind]} size={14} /> {t(`kinds.${kind}`)}
                                </ContextMenu.Item>
                            ))}
                        </ContextMenu.Popup>
                    </ContextMenu.SubmenuRoot>
                ))}
            </ContextMenu.Popup>
        </ContextMenu.SubmenuRoot>
    );
}

/*
 * "Run in project" in the menu of a terminal or chat of this machine: moves it to another project of this
 * machine, or back to the canvas's own. The machine takes it only while the node started nothing, since its
 * work would stay behind in the folder it no longer shows, so a started node says why instead. A refusal
 * all the same (a lineage the client does not see) puts the node back where the last save had it.
 */
export function NodeProjectItems({ node, move }: { node: CanvasNode; move(runsIn: NodeRunsIn | null): void }) {
    const { t } = useTranslation('canvas');
    const endpointId = useWorkspace()?.connection.endpointId ?? null;
    const projectId = useProject((s) => s.current?.projectId ?? null);
    const scratch = useProject((s) => isScratchProject(s.current));
    const rows = useProjectList((s) => s.projects);
    const session = useSessionRow(node.id, (row) => row !== undefined);
    const chat = useChatRow(node.id, (row) => row !== undefined);
    if ((node.kind !== 'terminal' && node.kind !== 'chat') || node.machine !== undefined || scratch) {
        return null;
    }
    const started = session || chat;
    const placed = node.runsIn?.projectId ?? null;
    const others = otherProjectsOf(rows, endpointId, projectId);
    if (started) {
        return (
            <DisabledReason reason={t('runsIn.started')}>
                <ContextMenu.Item disabled>
                    <Icon icon={FolderGit2} size={14} /> {t('runsIn.menu')}
                </ContextMenu.Item>
            </DisabledReason>
        );
    }
    return (
        <ContextMenu.SubmenuRoot>
            <ContextMenu.SubmenuTrigger>
                <Icon icon={FolderGit2} size={14} /> {t('runsIn.menu')}
            </ContextMenu.SubmenuTrigger>
            <ContextMenu.Popup className="min-w-52">
                <ContextMenu.Item onClick={() => placed !== null && move(null)}>
                    <ContextMenu.Check kind="radio" checked={placed === null} /> {t('runsIn.canvasProject')}
                </ContextMenu.Item>
                <ContextMenu.Separator />
                {others.length === 0 && (
                    <DisabledReason reason={t('runsIn.noneTip')}>
                        <ContextMenu.Item disabled>{t('runsIn.none')}</ContextMenu.Item>
                    </DisabledReason>
                )}
                {others.map(({ summary }) => (
                    <ContextMenu.Item
                        key={summary.projectId}
                        onClick={() => placed !== summary.projectId && move({ projectId: summary.projectId, name: summary.name, folder: summary.folder })}
                    >
                        <ContextMenu.Check kind="radio" checked={placed === summary.projectId} />
                        <span className="flex min-w-0 flex-col">
                            <span className="truncate">{summary.name}</span>
                            <span className="truncate text-xs text-text-muted">{summary.folder}</span>
                        </span>
                    </ContextMenu.Item>
                ))}
            </ContextMenu.Popup>
        </ContextMenu.SubmenuRoot>
    );
}
