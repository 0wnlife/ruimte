import { Button, Dialog, ScrollArea } from '@adecore/ui';
import { useTranslation } from 'react-i18next';
import { CopiesList } from '@/environments/CopiesList';
import { copiesDialog } from '@/environments/dialogs';
import { environmentStatusOf, useEnvironments } from '@/environments/state';

/* What one project has copied into its environment, against the list of the machine. */
export function CopiesDialog() {
    const { t } = useTranslation(['shell', 'common']);
    const owner = copiesDialog.useRequest();
    const listed = useEnvironments((s) => (owner === null ? undefined : s.listed[owner.endpointId]));

    if (owner === null) {
        return null;
    }

    const bound = environmentStatusOf(owner.endpointId, owner.projectId)?.environment ?? null;
    const environment = listed?.find((each) => each.id === bound);
    const close = (): void => copiesDialog.set(null);

    return (
        <Dialog.Root open onOpenChange={(open) => !open && close()}>
            <Dialog.Popup className="flex w-[640px] flex-col p-5">
                <Dialog.Title>{t('shell:environment.copies.title')}</Dialog.Title>
                <Dialog.Description className="mt-1">{t('shell:environment.copies.description')}</Dialog.Description>
                {environment !== undefined && environment.copiesHome !== true && (
                    <p role="status" className="mt-2 text-sm text-text-muted">
                        {t('shell:environment.copies.accountsOnly', { environment: environment.title })}
                    </p>
                )}
                <ScrollArea className="mt-4 -mx-5" viewportClassName="flex flex-col gap-6 px-5 pb-1">
                    <CopiesList key={owner.projectId} projectId={owner.projectId} />
                </ScrollArea>
                <Dialog.Footer>
                    <Button onClick={close}>{t('common:action.done')}</Button>
                </Dialog.Footer>
            </Dialog.Popup>
        </Dialog.Root>
    );
}
