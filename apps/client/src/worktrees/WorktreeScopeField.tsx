import { FieldHint, Segmented } from '@adecore/ui';
import { useTranslation } from 'react-i18next';
import type { WorktreeScope, WorktreeScopeChoice } from '@/worktrees/worktree-scope';

/* Picks between a worktree of the folder's own repository and one of every repository; without a choice only what a set is, or why there is none. */
export function WorktreeScopeField({ choice }: { choice: WorktreeScopeChoice }) {
    const { t } = useTranslation('shell');
    const { scopes, scope, setScope, repos, tooMany } = choice;
    const labels: Record<WorktreeScope, string> = {
        repository: t('worktreeScope.own', { name: repos.find((repo) => repo.kind === 'root')?.label ?? '' }),
        set: t('worktreeScope.every', { count: repos.length })
    };

    if (tooMany) {
        return (
            <div className="mt-3">
                <FieldHint>{t('worktreeScope.tooMany')}</FieldHint>
            </div>
        );
    }

    if (scopes.length < 2 && scope !== 'set') {
        return null;
    }

    return (
        <div className="mt-3">
            {scopes.length > 1 && scope !== null && (
                <Segmented
                    label={t('worktreeScope.label')}
                    value={scope}
                    onValueChange={setScope}
                    options={scopes.map((id) => ({ id, label: labels[id] }))}
                    orientation="vertical"
                />
            )}
            {scope === 'set' && <FieldHint>{t('worktreeScope.everyHint')}</FieldHint>}
        </div>
    );
}
