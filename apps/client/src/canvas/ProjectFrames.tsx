import { useTranslation } from 'react-i18next';
import { useCanvas } from '@/state/canvas';
import type { CanvasNode } from '@/state/canvas-model';

/* How far a frame stands out from the nodes it holds, and the room its name takes above them. */
const FRAME_PAD = 24;
const LABEL_ROOM = 24;

interface ProjectFrame {
    projectId: string;
    name: string;
    x: number;
    y: number;
    w: number;
    h: number;
}

/*
 * One frame per other project the nodes of this canvas run in, around the nodes that run there. Drawn from
 * the nodes alone: no frame is stored, and a node moves in and out of one by its `runsIn`, never by a drag.
 */
function projectFramesOf(nodes: readonly CanvasNode[], hidden: ReadonlySet<string>): ProjectFrame[] {
    const byProject = new Map<string, { name: string; nodes: CanvasNode[] }>();
    for (const node of nodes) {
        if (node.runsIn == null || hidden.has(node.id)) {
            continue;
        }
        const held = byProject.get(node.runsIn.projectId) ?? { name: node.runsIn.name ?? node.runsIn.projectId, nodes: [] };
        held.nodes.push(node);
        byProject.set(node.runsIn.projectId, held);
    }
    return [...byProject].map(([projectId, held]) => {
        const left = Math.min(...held.nodes.map((node) => node.x));
        const top = Math.min(...held.nodes.map((node) => node.y));
        const right = Math.max(...held.nodes.map((node) => node.x + node.w));
        const bottom = Math.max(...held.nodes.map((node) => node.y + node.h));
        return {
            projectId,
            name: held.name,
            x: Math.round(left - FRAME_PAD),
            y: Math.round(top - FRAME_PAD - LABEL_ROOM),
            w: Math.round(right - left + FRAME_PAD * 2),
            h: Math.round(bottom - top + FRAME_PAD * 2 + LABEL_ROOM)
        };
    });
}

/* Under every node and line, and never in the way of a press: a frame only says where its nodes run. */
export function ProjectFrames() {
    const { t } = useTranslation('canvas');
    const nodes = useCanvas((s) => s.nodes);
    const hidden = useCanvas((s) => s.hidden);
    const frames = projectFramesOf(Object.values(nodes), hidden);
    return frames.map((frame) => (
        <div
            key={frame.projectId}
            data-project-frame={frame.projectId}
            aria-label={t('runsIn.frame', { project: frame.name })}
            className="pointer-events-none absolute rounded-lg border border-dashed border-text/30"
            style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h, zIndex: 0 }}
        >
            <span className="absolute left-3 top-1 max-w-full truncate text-xs text-text-muted">{frame.name}</span>
        </div>
    ));
}
