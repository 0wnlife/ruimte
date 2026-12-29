import { PromptDialog } from '@adecore/ui';
import type { GitRepo } from '@ruimte/contracts';
import { GitBranch } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toastUncopied } from '@/controllers/uncopied-toast';
import { focusedCanvas, useCanvas } from '@/state/canvas';
import { placeInFront } from '@/state/places';
import { useProject } from '@/state/project';
import { useTransport } from '@/workspace/context';
import { worktreeBindDialog } from '@/worktrees/dialogs';
import { makeWorktree } from '@/worktrees/make-worktree';
import { branchFromTitle } from '@/worktrees/new-worktree-chat';
import { toastSkipped } from '@/worktrees/skipped-repos';
import { useWorktreeScope } from '@/worktrees/worktree-scope';
import { WorktreeScopeField } from '@/worktrees/WorktreeScopeField';

/* A folder inside a repository is bound to a worktree of the whole of it. */
function holdsFolder(repo: GitRepo): boolean {
    return repo.kind === 'root';
}

/* Binds a group to a worktree of the project's repository, or to a worktree set; every node made inside it starts there. */
export function WorktreeDialog() {
    const { t } = useTranslation('shell');
    const groupId = worktreeBindDialog.useRequest();
    const group = useCanvas((s) => (groupId ? s.nodes[groupId] : undefined));
    const project = useProject((s) => s.current);
    const folder = project?.folder ?? null;
    const transport = useTransport();
    const scope = useWorktreeScope(groupId === null ? null : folder, holdsFolder);
    // The dialog stays mounted, so a pick would still stand for the next group.
    const close = (): void => {
        worktreeBindDialog.set(null);
        scope.setScope(null);
    };

    const submit = async (branch: string): Promise<void> => {
        if (!groupId || !project || !folder) {
            return;
        }
        // The group is on the canvas in use as the person confirms, and another may be by the time the worktree is there.
        const canvas = focusedCanvas();
        const result = await makeWorktree(
            { scope: scope.scope ?? 'repository', branch },
            { transport, folder, projectId: project.projectId, place: placeInFront() }
        );
        canvas.getState().setGroupWorktree(groupId, result.worktree);
        toastUncopied(result.uncopied);
        toastSkipped(result.skipped);
        close();
    };

    return (
        <PromptDialog
            open={groupId !== null}
            title={t('worktreeDialog.title')}
            titleIcon={GitBranch}
            description={folder ? t('worktreeDialog.description') : t('worktreeDialog.noFolder')}
            {...(folder
                ? {
                      field: {
                          ariaLabel: t('worktreeDialog.branchLabel'),
                          placeholder: t('worktreeDialog.branchPlaceholder'),
                          initial: group ? branchFromTitle(group.title) : '',
                          mono: true
                      }
                  }
                : {})}
            confirmLabel={t('worktreeDialog.bind')}
            confirmBusyLabel={t('worktreeDialog.creating')}
            confirmDisabled={!folder}
            fallbackMessage={t('worktreeDialog.failed')}
            onConfirm={submit}
            onOpenChange={close}
        >
            <WorktreeScopeField choice={scope} />
        </PromptDialog>
    );
}
