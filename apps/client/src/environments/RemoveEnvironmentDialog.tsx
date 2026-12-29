import { PromptDialog } from '@adecore/ui';
import { Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { requestControl } from '@/environments/actions';
import { removeEnvironmentDialog } from '@/environments/dialogs';

/*
 * Asks before an environment's provider deletes what its start created, since what was installed inside goes with it.
 * The machine answers `stopping` at once; how the removal ends arrives as `environment.changed`.
 */
export function RemoveEnvironmentDialog() {
    const { t } = useTranslation('shell');
    const request = removeEnvironmentDialog.useRequest();

    if (request === null) {
        return null;
    }

    return (
        <PromptDialog
            open
            title={t('environment.remove.title', { environment: request.title })}
            description={t('environment.remove.description')}
            confirmLabel={t('environment.remove.confirm')}
            confirmIcon={Trash2}
            danger
            fallbackMessage={t('environment.remove.failed')}
            onConfirm={async () => {
                await requestControl(request.owner, 'remove');
                removeEnvironmentDialog.set(null);
            }}
            onOpenChange={(open) => {
                if (!open) {
                    removeEnvironmentDialog.set(null);
                }
            }}
        />
    );
}
