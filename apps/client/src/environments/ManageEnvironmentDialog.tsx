import { PromptDialog } from '@adecore/ui';
import { Hammer, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { requestManage } from '@/environments/actions';
import { manageEnvironmentDialog } from '@/environments/dialogs';
import { manageWarning } from '@/environments/state';

/*
 * Asks before an environment's provider rebuilds it or deletes what its start created, since what was installed inside
 * goes with it. The machine answers `starting` or `stopping` at once; how it ends arrives as `environment.changed`.
 */
export function ManageEnvironmentDialog() {
    const { t } = useTranslation('shell');
    const request = manageEnvironmentDialog.useRequest();

    if (request === null) {
        return null;
    }

    const { owner, environment, title, action, accountsCopied } = request;

    return (
        <PromptDialog
            open
            title={t(`environment.${action}.title`, { environment: title })}
            description={manageWarning(action, accountsCopied)}
            confirmLabel={t(`environment.${action}.confirm`)}
            confirmIcon={action === 'remove' ? Trash2 : Hammer}
            danger
            fallbackMessage={t(`environment.${action}.failed`)}
            onConfirm={async () => {
                await requestManage(owner, environment, action);
                manageEnvironmentDialog.set(null);
            }}
            onOpenChange={(open) => {
                if (!open) {
                    manageEnvironmentDialog.set(null);
                }
            }}
        />
    );
}
