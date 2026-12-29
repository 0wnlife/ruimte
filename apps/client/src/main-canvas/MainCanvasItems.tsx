import { Icon, Menu } from '@adecore/ui';
import type { MainCanvas } from '@ruimte/contracts';
import { Combine, PencilLine, SquareSplitHorizontal, Ungroup } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { combineCanvases, joinMainCanvas, leaveMainCanvas, takeMainCanvasApart } from '@/main-canvas/actions';
import { renameMainCanvasDialog } from '@/main-canvas/dialog';
import { useNameOfCanvas } from '@/main-canvas/names';
import { nameOfMainCanvas } from '@/main-canvas/rules';
import { combineTargetsOf } from '@/main-canvas/targets';
import { useMainCanvasList, useOffersMainCanvases, useProjectId } from '@/main-canvas/use-main-canvases';
import { useEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { mainCanvasHolding } from '@/state/main-canvases';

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

/* Combining a canvas with another one, and taking it off the main canvas it is on. Nothing where neither is possible. */
export function CombineItems({ viewId }: { viewId: string }) {
    const { t } = useTranslation('canvas');
    const offers = useOffersMainCanvases();
    const projectId = useProjectId();
    const mainCanvases = useMainCanvasList();
    const views = useDocument((state) => state.views);
    const nameOfCanvas = useNameOfCanvas(useEndpointId());

    if (!offers || projectId === null) {
        return null;
    }

    const targets = combineTargetsOf(viewId, projectId, views, mainCanvases);
    const holding = mainCanvasHolding(mainCanvases, projectId, viewId);

    if (targets.canvases.length === 0 && targets.mainCanvases.length === 0 && holding === null) {
        return null;
    }

    return (
        <>
            {(targets.canvases.length > 0 || targets.mainCanvases.length > 0) && (
                <Menu.SubmenuRoot>
                    <Menu.SubmenuTrigger>
                        <Icon icon={Combine} size={14} /> {t('mainCanvas.combineWith')}
                    </Menu.SubmenuTrigger>
                    <Menu.Popup>
                        {targets.canvases.map((target) => (
                            <Menu.Item key={target.id} onClick={() => void combineCanvases(viewId, target.id)}>
                                {target.name}
                            </Menu.Item>
                        ))}
                        {targets.canvases.length > 0 && targets.mainCanvases.length > 0 && <Menu.Separator />}
                        {targets.mainCanvases.map((target) => (
                            <Menu.Item key={target.id} onClick={() => void joinMainCanvas(target.id, viewId)}>
                                {nameOfMainCanvas(target, nameOfCanvas)}
                            </Menu.Item>
                        ))}
                    </Menu.Popup>
                </Menu.SubmenuRoot>
            )}
            {holding !== null && (
                <Menu.Item onClick={() => void leaveMainCanvas({ projectId, viewId })}>
                    <Icon icon={SquareSplitHorizontal} size={14} /> {t('mainCanvas.remove')}
                </Menu.Item>
            )}
        </>
    );
}
