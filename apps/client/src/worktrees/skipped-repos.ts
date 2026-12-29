import i18next from 'i18next';
import { useToasts } from '@/state/toasts';

/* "api, web are not in this worktree, ..." for the repositories a set was made without. */
export function skippedSentence(repos: readonly string[]): string {
    return i18next.t('shell:worktreeScope.skipped', { count: repos.length, repos: repos.join(', ') });
}

/* Names those repositories once no dialog is left to say it in. */
export function toastSkipped(repos: readonly string[]): void {
    if (repos.length === 0) {
        return;
    }

    useToasts.getState().show({ kind: 'error', title: i18next.t('shell:worktreeScope.skippedToast'), description: skippedSentence(repos) });
}
