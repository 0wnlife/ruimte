import { Button, ChoiceCards, FormError, PromptDialog, type Choice } from '@adecore/ui';
import type { EnvironmentInfo, EnvironmentStatus } from '@ruimte/contracts';
import { Container, Monitor } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { bindEnvironment, installEnvironmentCli, listEnvironments, machineInstallsClis, type EnvironmentOwner } from '@/environments/actions';
import { useCopiesOffered } from '@/environments/copies';
import { copiesDialog, environmentDialog } from '@/environments/dialogs';
import { orderedEnvironments, useEnvironments } from '@/environments/state';
import { endpointKey } from '@/state/keys';
import { isThisMachine } from '@/state/local-machine';
import { isScratchProject, useProject } from '@/state/project';

/* The choice that runs the project on the machine; an environment id is always `<extension>/<id>`, so it never meets one. */
const ON_MACHINE = '@machine';

type Listed = { key: string; environments: EnvironmentInfo[]; fitting: string[] } | { key: string; failed: true };

/* Asked each time the dialog opens, since an extension may have come or gone since; a list shown before stays until the new one arrives. */
function useEnvironmentList(open: boolean, endpointId: string | null, projectId: string | null): Listed | null {
    const [listed, setListed] = useState<Listed | null>(null);
    const key = endpointId === null || projectId === null ? null : endpointKey(endpointId, projectId);

    useEffect(() => {
        if (!open || endpointId === null || projectId === null) {
            return;
        }
        const asked = endpointKey(endpointId, projectId);
        let cancelled = false;
        listEnvironments({ endpointId, projectId }).then(
            (result) => {
                if (!cancelled) {
                    setListed({ key: asked, environments: result.environments, fitting: result.fitting });
                }
            },
            () => {
                if (!cancelled) {
                    setListed({ key: asked, failed: true });
                }
            }
        );
        return () => {
            cancelled = true;
        };
    }, [open, endpointId, projectId]);

    return listed !== null && listed.key === key ? listed : null;
}

/* The agent CLIs a ready environment has inside, with an install for the ones it lacks where Ruimte knows how. */
function EnvironmentClis({ owner, status }: { owner: EnvironmentOwner; status: EnvironmentStatus }) {
    const { t } = useTranslation('shell');
    const installing = status.install?.state === 'installing' ? status.install.kind : null;
    const failed = status.install?.state === 'failed' ? status.install : null;
    const canInstall = machineInstallsClis(owner.endpointId);

    const { environment } = status;

    if (environment === null || status.clis === undefined || status.clis.length === 0) {
        return null;
    }

    return (
        <section className="mt-4" aria-label={t('environment.clis')}>
            <h3 className="text-sm font-medium text-text">{t('environment.clis')}</h3>
            <ul className="mt-2 flex flex-col gap-2">
                {status.clis.map((cli) => (
                    <li key={cli.kind} className="flex min-h-8 items-center justify-between gap-3">
                        <span className="text-sm text-text">{cli.title}</span>
                        {cli.installed ? (
                            <span className="text-sm text-text-muted">{t('environment.installed')}</span>
                        ) : cli.installable && canInstall ? (
                            <Button
                                variant="secondary"
                                disabled={installing !== null}
                                onClick={() => void installEnvironmentCli(owner, environment, cli.kind, cli.title)}
                            >
                                {installing === cli.kind ? t('environment.installing') : t('environment.install')}
                            </Button>
                        ) : (
                            <span className="text-sm text-text-muted">{t('environment.installInImage')}</span>
                        )}
                    </li>
                ))}
            </ul>
            {failed !== null && (
                <FormError className="mt-2 break-words">
                    {t('environment.installFailed', { cli: status.clis.find((cli) => cli.kind === failed.kind)?.title ?? failed.kind })}
                    {failed.detail !== undefined && `: ${failed.detail}`}
                </FormError>
            )}
        </section>
    );
}

/* Where the terminals and agents of the project on screen start from now on; those that already run stay where they are. */
export function EnvironmentDialog() {
    const { t } = useTranslation('shell');
    const open = environmentDialog.useOpen();
    const current = useProject((s) => s.current);
    const endpointId = useProject((s) => (isScratchProject(s.current) ? null : s.currentEndpointId));
    const projectId = endpointId === null ? null : (current?.projectId ?? null);
    const owner = endpointId === null || projectId === null ? null : { endpointId, projectId };
    const status = useEnvironments((s) => (endpointId === null || projectId === null ? null : (s.statuses[endpointKey(endpointId, projectId)] ?? null)));
    const copiesOffered = useCopiesOffered() && endpointId !== null && isThisMachine(endpointId);
    const listed = useEnvironmentList(open, endpointId, projectId);
    const bound = status?.environment ?? ON_MACHINE;
    const [picked, setPicked] = useState<{ token: string; value: string } | null>(null);
    const token = `${open}:${endpointId}:${projectId}:${bound}`;
    const value = picked !== null && picked.token === token ? picked.value : bound;

    const fitting = listed !== null && 'fitting' in listed ? new Set(listed.fitting) : new Set<string>();
    const choices: Choice<string>[] =
        listed !== null && 'environments' in listed
            ? [
                  ...orderedEnvironments(listed.environments, listed.fitting).map((environment) => ({
                      value: environment.id,
                      title: environment.title,
                      description: fitting.has(environment.id) ? t('environment.fits', { description: environment.description }) : environment.description,
                      icon: Container
                  })),
                  { value: ON_MACHINE, title: t('environment.onMachine'), description: t('environment.onMachineDescription'), icon: Monitor }
              ]
            : [];

    const confirm = async (): Promise<void> => {
        if (owner === null) {
            return;
        }
        await bindEnvironment(owner, value === ON_MACHINE ? null : value);
        environmentDialog.set(false);
    };

    return (
        <PromptDialog
            open={open}
            title={t('environment.title')}
            titleIcon={Container}
            description={t('environment.description')}
            confirmLabel={t('environment.use')}
            confirmBusyLabel={t('environment.using')}
            confirmDisabled={owner === null || choices.length === 0 || value === bound}
            fallbackMessage={t('environment.bindFailed')}
            onConfirm={confirm}
            onOpenChange={() => environmentDialog.set(false)}
        >
            <div className="mt-4">
                {listed === null && <p className="text-sm text-text-muted">{t('environment.loading')}</p>}
                {listed !== null && 'failed' in listed && <p className="text-sm text-text-muted">{t('environment.listFailed')}</p>}
                {choices.length > 0 && (
                    <ChoiceCards
                        label={t('environment.title')}
                        orientation="vertical"
                        choices={choices}
                        value={value}
                        onValueChange={(next) => setPicked({ token, value: next })}
                    />
                )}
                {status !== null && status.ready && status.notice !== undefined && value === bound && (
                    <p role="status" className="mt-3 text-sm break-words whitespace-pre-line text-text-muted">
                        {status.notice}
                    </p>
                )}
                {owner !== null && status !== null && status.ready && value === bound && <EnvironmentClis owner={owner} status={status} />}
                {owner !== null && copiesOffered && value !== ON_MACHINE && (
                    <Button
                        variant="secondary"
                        className="mt-4"
                        onClick={() => {
                            environmentDialog.set(false);
                            copiesDialog.set(owner);
                        }}
                    >
                        {t('environment.copies.open')}
                    </Button>
                )}
                {bound !== ON_MACHINE && value === ON_MACHINE && (
                    <p role="status" className="mt-3 text-sm text-text-muted">
                        {t('environment.leaving')}
                    </p>
                )}
            </div>
        </PromptDialog>
    );
}
