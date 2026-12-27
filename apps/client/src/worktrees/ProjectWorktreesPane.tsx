import { Button, FormError, Switch, useAsyncAction } from '@adecore/ui';
import { SettingsRow, SettingsSection } from '@adecore/ui/settings';
import { useTranslation } from 'react-i18next';
import { useProjectSettingsSubject } from '@/project/project-settings-subject';
import { presentFiles, useWorktreeFiles } from '@/worktrees/use-worktree-files';
import { WorktreeFilesPicker } from '@/worktrees/WorktreeFilesPicker';

/* What a new worktree of the project starts with on its machine. */
export function ProjectWorktreesPane() {
    const { t } = useTranslation(['shell', 'common']);
    const { project, endpointId } = useProjectSettingsSubject();
    const files = useWorktreeFiles(endpointId, project.projectId);
    const { busy, failure, run } = useAsyncAction(t('worktreeFiles.failed'));

    if (files === null) {
        return (
            <SettingsSection>
                <SettingsRow muted label={t('projectSettings.worktrees.unsupported')} />
            </SettingsSection>
        );
    }

    const { result } = files;
    const chosen = result?.choice?.files ?? [];
    const present = result === null ? [] : presentFiles(result);
    const nothing = result !== null && result.files.length === 0 && chosen.length === 0;

    return (
        <SettingsSection>
            {failure !== null && <FormError className="break-words">{failure}</FormError>}
            {files.unread !== null && <FormError className="break-words">{files.unread}</FormError>}
            {nothing ? (
                <SettingsRow muted label={t('worktreeFiles.none')} />
            ) : (
                <SettingsRow
                    searchId="worktrees.files"
                    label={t('projectSettings.worktrees.files')}
                    description={
                        present.length === 0
                            ? t('worktreeFiles.copiesNone')
                            : t('projectSettings.worktrees.chosen', { count: present.length, files: present.join(', ') })
                    }
                    control={
                        files.editing ? undefined : (
                            <Button size="sm" variant="secondary" disabled={busy || result === null} onClick={files.edit}>
                                {t('projectSettings.worktrees.choose')}
                            </Button>
                        )
                    }
                />
            )}
            {files.editing && result !== null && (
                <div>
                    <WorktreeFilesPicker files={files} result={result} />
                    <div className="mt-2 flex justify-end gap-2">
                        <Button size="sm" disabled={busy} onClick={files.cancel}>
                            {t('common:action.cancel')}
                        </Button>
                        <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(files.save)}>
                            {t('common:action.save')}
                        </Button>
                    </div>
                </div>
            )}
            <SettingsRow
                searchId="worktrees.peers"
                label={t('projectSettings.worktrees.peers')}
                description={t('projectSettings.worktrees.peersNote')}
                control={
                    <Switch
                        checked={result?.choice?.peers ?? false}
                        disabled={busy || chosen.length === 0}
                        label={t('projectSettings.worktrees.peers')}
                        onCheckedChange={(on) => void run(() => files.setPeers(on))}
                    />
                }
            />
        </SettingsSection>
    );
}
