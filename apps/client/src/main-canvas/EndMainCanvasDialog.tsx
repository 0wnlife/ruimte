import { Button, Dialog } from '@adecore/ui';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { endsAgentsWarning } from '@/agents/end-children';
import { endMainCanvasDialog } from '@/main-canvas/dialog';

/* Asked before a main canvas ends that holds something itself: what goes on in Chats, and what closes and does not come back. */
export function EndMainCanvasDialog() {
    const { t } = useTranslation(['canvas', 'common']);
    const request = endMainCanvasDialog.useRequest();
    // The last one asked, so its words stay drawn while the dialog closes.
    const [shown, setShown] = useState(request);

    if (request !== null && request !== shown) {
        setShown(request);
    }

    const answer = (yes: boolean): void => {
        endMainCanvasDialog.get()?.answer(yes);
        endMainCanvasDialog.set(null);
    };

    // The save waits for an answer, also when the workspace goes with the question still open.
    useEffect(
        () => () => {
            endMainCanvasDialog.get()?.answer(false);
            endMainCanvasDialog.set(null);
        },
        []
    );

    const { name = '', goesOn = [], closes = [], writing = false, agents = 0 } = shown ?? {};

    return (
        <Dialog.Root open={request !== null} onOpenChange={(next) => !next && answer(false)}>
            <Dialog.Popup size="sm">
                <Dialog.Title>{t('mainCanvas.end.title', { name })}</Dialog.Title>
                <div className="max-h-[50vh] overflow-y-auto">
                    {goesOn.length > 0 && (
                        <Dialog.Text className="mt-1">{t('mainCanvas.end.goesOn', { count: goesOn.length, names: goesOn.join(', ') })}</Dialog.Text>
                    )}
                    {closes.length > 0 && (
                        <>
                            <Dialog.Text className="mt-2">{t('mainCanvas.end.closes')}</Dialog.Text>
                            <ul className="mt-1 list-disc pl-5 text-sm text-text-muted">
                                {closes.map((node) => (
                                    <li key={node.id}>
                                        {node.programs.length === 0
                                            ? node.name
                                            : t('mainCanvas.end.running', { name: node.name, programs: node.programs.join(', ') })}
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                    {writing && <Dialog.Text className="mt-2">{t('mainCanvas.end.writing')}</Dialog.Text>}
                    {agents > 0 && <Dialog.Text className="mt-2">{endsAgentsWarning(agents)}</Dialog.Text>}
                    <Dialog.Text className="mt-2">{t('mainCanvas.end.undo')}</Dialog.Text>
                </div>
                <Dialog.Footer>
                    <Button onClick={() => answer(false)}>{t('common:action.cancel')}</Button>
                    <Button variant="danger" onClick={() => answer(true)}>
                        {t('mainCanvas.end.confirm')}
                    </Button>
                </Dialog.Footer>
            </Dialog.Popup>
        </Dialog.Root>
    );
}
