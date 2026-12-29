import { PromptDialog, Dialog } from '@adecore/ui';
import { useTranslation } from 'react-i18next';
import { createViewAction, promoteNodeAction } from '@/action-port/person-actions';
import { viewDialog } from '@/project/dialogs';
import { useDocument } from '@/state/document';
import { ProjectStoresContext } from '@/state/front';
import { useViewNodes } from '@/state/view-nodes';
import { ViewSettingsDialog } from '@/views/ViewSettingsDialog';

/* Settings, promoting and a new page: everything a view asks before it happens. */
export function ViewDialogs() {
    const request = viewDialog.useRequest();

    return (
        <ProjectStoresContext value={request?.place ?? null}>
            <ViewQuestions />
        </ProjectStoresContext>
    );
}

function ViewQuestions() {
    const { t } = useTranslation(['shell', 'common']);
    const dialog = viewDialog.useRequest();
    const setDialog = viewDialog.set;
    const viewId = dialog && 'viewId' in dialog ? dialog.viewId : null;
    const view = useDocument((s) => s.views.find((each) => each.id === viewId) ?? null);
    const nodeTitle = useViewNodes((views, nodesOf) =>
        dialog?.kind === 'promote' ? (views.flatMap(nodesOf).find((node) => node.id === dialog.nodeId)?.title ?? null) : null
    );

    const close = (): void => setDialog(null);
    /* A dialog asked about a view that is gone in the meantime has nothing left to ask. */
    const present = dialog !== null && (viewId === null || view !== null);

    return (
        <>
            <PromptDialog
                open={present && dialog.kind === 'new-browser'}
                title={t('viewDialogs.newBrowser.title')}
                description={t('viewDialogs.newBrowser.description')}
                field={{ ariaLabel: t('viewDialogs.newBrowser.label'), placeholder: 'localhost:5173' }}
                confirmLabel={t('common:action.open')}
                onConfirm={(url) => {
                    if (dialog !== null) {
                        void createViewAction('browser', { url }, dialog.place);
                    }
                    close();
                }}
                onOpenChange={close}
            />

            <PromptDialog
                open={present && dialog.kind === 'promote' && nodeTitle !== null}
                title={t('viewDialogs.promote.title', { name: nodeTitle ?? '' })}
                description={t('viewDialogs.promote.description')}
                confirmLabel={t('viewDialogs.promote.confirm')}
                onConfirm={() => {
                    if (dialog?.kind === 'promote') {
                        promoteNodeAction(dialog.nodeId, dialog.place);
                    }
                    close();
                }}
                onOpenChange={close}
            />

            {/* Not a question: the settings dialog writes as it goes and carries its own way out. */}
            <Dialog.Root open={present && dialog.kind === 'settings'} onOpenChange={(next) => !next && close()}>
                <Dialog.Popup size="sm">{view && <ViewSettingsDialog view={view} onClose={close} />}</Dialog.Popup>
            </Dialog.Root>
        </>
    );
}
