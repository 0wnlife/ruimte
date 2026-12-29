import { PromptDialog } from '@adecore/ui';
import { MAX_TITLE_LENGTH } from '@ruimte/actions';
import { useTranslation } from 'react-i18next';
import { renameMainCanvas } from '@/main-canvas/actions';
import { renameMainCanvasDialog } from '@/main-canvas/dialog';
import { useNameOfCanvas } from '@/main-canvas/names';
import { nameOfMainCanvas } from '@/main-canvas/rules';
import { useMainCanvasList } from '@/main-canvas/use-main-canvases';
import { useEndpointId } from '@/state/current-endpoint';

export function RenameMainCanvasDialog() {
    const { t } = useTranslation('canvas');
    const id = renameMainCanvasDialog.useRequest();
    const mainCanvas = useMainCanvasList().find((candidate) => candidate.id === id);
    const nameOfCanvas = useNameOfCanvas(useEndpointId());
    const close = (): void => renameMainCanvasDialog.set(null);

    return (
        <PromptDialog
            open={mainCanvas !== undefined}
            title={t('mainCanvas.renameTitle')}
            description={t('mainCanvas.renameDescription')}
            field={{
                ariaLabel: t('mainCanvas.renameLabel'),
                initial: mainCanvas?.name ?? '',
                placeholder: mainCanvas === undefined ? '' : nameOfMainCanvas({ members: mainCanvas.members }, nameOfCanvas),
                maxLength: MAX_TITLE_LENGTH
            }}
            confirmLabel={t('mainCanvas.renameConfirm')}
            onConfirm={(name) => {
                if (mainCanvas !== undefined) {
                    void renameMainCanvas(mainCanvas.id, name);
                }

                close();
            }}
            onOpenChange={close}
        />
    );
}
