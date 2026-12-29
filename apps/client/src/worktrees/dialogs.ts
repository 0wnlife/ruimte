import { lazyDialog } from '@adecore/ui';
import { createDialogState, createFlagState } from '@/registry/dialog-state';
import type { DialogContribution } from '@/registry/dialogs';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { MergeWorktreeDialog } from '@/worktrees/MergeWorktreeDialog';
import { RemoveWorktreeDialog } from '@/worktrees/RemoveWorktreeDialog';
import { WorktreeDialog } from '@/worktrees/WorktreeDialog';

export interface WorktreeMergeRequest {
    /* The project it is asked in, which a person may have left by the time a toast opens the question. */
    place: WorkspaceStores;
    /* The project folder whose repository holds the worktrees. */
    folder: string;
    /* In the order they are merged; a group's are in the order of its members. */
    paths: string[];
    /* Whether "remove afterwards" starts ticked; removing a worktree with work asks to merge first with it on. */
    remove?: boolean;
}

/* One worktree set of a project folder, by the folder of the set as `git.worktreeSets` answers it. */
export interface WorktreeSetRequest {
    place: WorkspaceStores;
    folder: string;
    path: string;
}

export const worktreeBindDialog = createDialogState<string>();

export const worktreeSetMergeDialog = createDialogState<WorktreeSetRequest>();

export const worktreeSetRemovalDialog = createDialogState<WorktreeSetRequest>();

export const worktreeRemovalDialog = createDialogState<Omit<WorktreeMergeRequest, 'remove'>>();

export const worktreeMergeDialog = createDialogState<WorktreeMergeRequest>();

export const newWorktreeChatDialog = createFlagState();

const NewWorktreeChatDialog = lazyDialog(
    () => import('@/worktrees/NewWorktreeChatDialog'),
    'NewWorktreeChatDialog',
    newWorktreeChatDialog.store,
    (state) => state.open
);

const MergeWorktreeSetDialog = lazyDialog(
    () => import('@/worktrees/WorktreeSetDialogs'),
    'MergeWorktreeSetDialog',
    worktreeSetMergeDialog.store,
    (state) => state.request !== null
);

const RemoveWorktreeSetDialog = lazyDialog(
    () => import('@/worktrees/WorktreeSetDialogs'),
    'RemoveWorktreeSetDialog',
    worktreeSetRemovalDialog.store,
    (state) => state.request !== null
);

export const WORKTREE_DIALOGS: readonly DialogContribution[] = [
    { id: 'worktree-bind', surface: 'dialog', component: WorktreeDialog },
    { id: 'worktree-remove', surface: 'dialog', component: RemoveWorktreeDialog },
    { id: 'worktree-merge', surface: 'dialog', component: MergeWorktreeDialog },
    { id: 'worktree-new-chat', surface: 'dialog', component: NewWorktreeChatDialog },
    { id: 'worktree-set-merge', surface: 'dialog', component: MergeWorktreeSetDialog },
    { id: 'worktree-set-remove', surface: 'dialog', component: RemoveWorktreeSetDialog }
];

interface ConflictRequest {
    cwd: string;
    path?: string;
}

/* The checkout whose conflicts are open in the overlay; null while it is closed. A merge that stops on conflicts opens it, so it sits beside the merge. */
export const conflictsDialog = createDialogState<ConflictRequest>();
