import { ContextMenu, Icon, ListRow, SectionLabel } from '@adecore/ui';
import type { MainCanvas } from '@ruimte/contracts';
import clsx from 'clsx';
import { Layers } from 'lucide-react';
import { useState, type DragEvent as ReactDragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { joinMainCanvas } from '@/main-canvas/actions';
import { canvasJoining } from '@/main-canvas/drop';
import { MainCanvasItems } from '@/main-canvas/MainCanvasItems';
import { useNameOfCanvas } from '@/main-canvas/names';
import { openMainCanvas } from '@/main-canvas/open';
import { nameOfMainCanvas } from '@/main-canvas/rules';
import { useEndpointId } from '@/state/current-endpoint';
import { defaultDocumentStore } from '@/state/document';
import { mayCarryCanvas } from '@/surface/view-drag';
import { ICON_SLOT } from './AgentRow';
import { mainCanvasRowId } from './main-canvas-row-id';

/* The main canvases of the machine, above its projects, since each holds canvases and is part of no project. */
export function MainCanvasRows({ mainCanvases, roving }: { mainCanvases: readonly MainCanvas[]; roving: string | null }) {
    const { t } = useTranslation('canvas');

    if (mainCanvases.length === 0) {
        return null;
    }

    return (
        <div className="mb-3 flex flex-col gap-px">
            <SectionLabel render={<div />} className="px-2 py-1">
                {t('mainCanvas.heading')}
            </SectionLabel>
            {mainCanvases.map((mainCanvas) => (
                <MainCanvasRow key={mainCanvas.id} mainCanvas={mainCanvas} tabbable={roving === mainCanvasRowId(mainCanvas.id)} />
            ))}
        </div>
    );
}

function MainCanvasRow({ mainCanvas, tabbable }: { mainCanvas: MainCanvas; tabbable: boolean }) {
    const { t } = useTranslation('canvas');
    const endpointId = useEndpointId();
    const nameOfCanvas = useNameOfCanvas(endpointId);
    const shown = useStore(defaultDocumentStore, (state) => state.plane?.id === mainCanvas.id);
    const [dropping, setDropping] = useState(false);

    const onDragOver = (event: ReactDragEvent<HTMLElement>): void => {
        if (mayCarryCanvas(event.dataTransfer) && canvasJoining(mainCanvas) !== null) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setDropping(true);
        }
    };

    const onDrop = (event: ReactDragEvent<HTMLElement>): void => {
        const canvas = canvasJoining(mainCanvas);
        setDropping(false);

        if (canvas !== null) {
            event.preventDefault();
            void joinMainCanvas(mainCanvas.id, canvas);
        }
    };

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<ListRow variant="inset" selected={shown} render={<button />} />}
                data-sidebar-row={mainCanvasRowId(mainCanvas.id)}
                tabIndex={tabbable ? 0 : -1}
                className={clsx(
                    'w-full gap-2 text-left text-sm',
                    dropping && 'bg-accent/10',
                    shown ? 'font-medium text-text' : dropping ? 'text-text' : 'text-text-muted hover:text-text'
                )}
                onClick={() => void openMainCanvas(mainCanvas, endpointId)}
                onDragOver={onDragOver}
                onDragLeave={() => setDropping(false)}
                onDrop={onDrop}
            >
                <span className={ICON_SLOT}>
                    <Icon icon={Layers} size={14} />
                </span>
                <span className="min-w-0 truncate">{nameOfMainCanvas(mainCanvas, nameOfCanvas)}</span>
                <span className="grow" />
                <span className="shrink-0 text-xs text-text-faint tabular-nums" aria-label={t('mainCanvas.canvases', { count: mainCanvas.members.length })}>
                    {mainCanvas.members.length}
                </span>
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                <MainCanvasItems mainCanvas={mainCanvas} />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}
