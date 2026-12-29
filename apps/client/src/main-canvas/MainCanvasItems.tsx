import { Icon, Menu } from '@adecore/ui';
import type { MainCanvas } from '@ruimte/contracts';
import { Combine, PencilLine, SquareSplitHorizontal, Ungroup } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { combineCanvases, joinMainCanvas, leaveMainCanvas, takeMainCanvasApart } from '@/main-canvas/actions';
import { renameMainCanvasDialog } from '@/main-canvas/dialog';
import { canvasKeyOf, isCanvasElsewhere } from '@/main-canvas/members';
import { useNameOfCanvas } from '@/main-canvas/names';
import { nameOfMainCanvas, type CanvasRef } from '@/main-canvas/rules';
import { canvasesListed, canvasesOnPage, combineTargetsOf, type NamedCanvas } from '@/main-canvas/targets';
import { useMainCanvasList, useOffersMainCanvases, useProjectId } from '@/main-canvas/use-main-canvases';
import { useSidebarMachines } from '@/project/sidebar-projects';
import { useEndpointId } from '@/state/current-endpoint';
import { mainCanvasHolding } from '@/state/main-canvases';
import { useViewsByProject } from '@/state/places';
import { useProjectList } from '@/state/project-list';

/* What a main canvas as a whole can be asked, in its bar, on its ground and in the sidebar. */
export function MainCanvasItems({ mainCanvas }: { mainCanvas: MainCanvas }) {
    const { t } = useTranslation('canvas');

    return (
        <>
            <Menu.Item onClick={() => renameMainCanvasDialog.set(mainCanvas.id)}>
                <Icon icon={PencilLine} size={14} /> {t('mainCanvas.rename')}
            </Menu.Item>
            <Menu.Item onClick={() => void takeMainCanvasApart(mainCanvas.id)}>
                <Icon icon={Ungroup} size={14} /> {t('mainCanvas.takeApart')}
            </Menu.Item>
        </>
    );
}

/* What a canvas can be combined with, asked of the machine once the submenu opens, since the window knows only the projects it has open. */
function CombineTargetItems({ canvas }: { canvas: CanvasRef }) {
    const { t } = useTranslation('canvas');
    const endpointId = useEndpointId();
    const mainCanvases = useMainCanvasList();
    const views = useViewsByProject();
    const nameOfCanvas = useNameOfCanvas(endpointId);
    const projects = useProjectList((state) => state.projects);
    const listed = useSidebarMachines(true, [endpointId], false)[endpointId]?.projects ?? [];
    const targets = combineTargetsOf(canvas, [...canvasesOnPage(views), ...canvasesListed(listed, views)], mainCanvases);
    const own = targets.canvases.filter(({ projectId }) => projectId === canvas.projectId);
    const others = targets.canvases.filter(({ projectId }) => projectId !== canvas.projectId);
    const otherProjects = [...new Set(others.map(({ projectId }) => projectId))];
    const row = (target: NamedCanvas): ReactNode => (
        <Menu.Item key={canvasKeyOf(target)} onClick={() => void combineCanvases(canvas, target)}>
            {target.name}
        </Menu.Item>
    );

    if (targets.canvases.length === 0 && targets.mainCanvases.length === 0) {
        return <Menu.Item disabled>{t('mainCanvas.noTargets')}</Menu.Item>;
    }

    return (
        <>
            {own.map(row)}
            {otherProjects.map((projectId) => (
                <Menu.Group key={projectId}>
                    <Menu.GroupLabel>
                        {projects.find((project) => project.endpointId === endpointId && project.summary.projectId === projectId)?.summary.name}
                    </Menu.GroupLabel>
                    {others.filter((target) => target.projectId === projectId).map(row)}
                </Menu.Group>
            ))}
            {targets.canvases.length > 0 && targets.mainCanvases.length > 0 && <Menu.Separator />}
            {targets.mainCanvases.map((target) => (
                <Menu.Item key={target.id} onClick={() => void joinMainCanvas(target.id, canvas)}>
                    {nameOfMainCanvas(target, nameOfCanvas)}
                </Menu.Item>
            ))}
        </>
    );
}

/* Combining a canvas with another one, and taking it off the main canvas it is on. Nothing in a window that makes no main canvases. */
export function CombineItems({ viewId }: { viewId: string }) {
    const { t } = useTranslation('canvas');
    const offers = useOffersMainCanvases();
    const projectId = useProjectId();
    const mainCanvases = useMainCanvasList();

    if (!offers || projectId === null) {
        return null;
    }

    const canvas = { projectId, viewId };

    return (
        <>
            {!isCanvasElsewhere(canvas) && (
                <Menu.SubmenuRoot>
                    <Menu.SubmenuTrigger>
                        <Icon icon={Combine} size={14} /> {t('mainCanvas.combineWith')}
                    </Menu.SubmenuTrigger>
                    <Menu.Popup>
                        <CombineTargetItems canvas={canvas} />
                    </Menu.Popup>
                </Menu.SubmenuRoot>
            )}
            {mainCanvasHolding(mainCanvases, projectId, viewId) !== null && (
                <Menu.Item onClick={() => void leaveMainCanvas(canvas)}>
                    <Icon icon={SquareSplitHorizontal} size={14} /> {t('mainCanvas.remove')}
                </Menu.Item>
            )}
        </>
    );
}
