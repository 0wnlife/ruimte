import type { GitCompareMode, GitRef } from '@ruimte/contracts';
import { create } from 'zustand';
import { openCompareTab, openSnapshotTab, useFiles } from '@/state/files';
import { placeInFront, projectIdIn } from '@/state/places';
import { useSettings } from '@/state/settings';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* What the comparison dialog starts from; whatever is left out the dialog chooses itself. */
export interface BranchCompareSeed {
    cwd?: string;
    from?: string;
    to?: string;
    mode?: GitCompareMode;
}

export interface BranchCompareRequest extends BranchCompareSeed {
    /* Goes up on every ask, so the dialog starts over from a new seed. */
    key: number;
    /* The project it was asked in; a dialog never outlives a switch to another. */
    projectId: string;
    place: WorkspaceStores;
}

export const useBranchCompare = create<{ request: BranchCompareRequest | null }>(() => ({ request: null }));

let asked = 0;

export function showBranchCompare(seed: BranchCompareSeed = {}): void {
    const place = placeInFront();
    const projectId = projectIdIn(place);

    if (projectId === null) {
        return;
    }

    useBranchCompare.setState({ request: { ...seed, key: (asked += 1), projectId, place } });
}

export function closeBranchCompare(): void {
    useBranchCompare.setState({ request: null });
}

/* Opens the comparison as a tab of this session. Nothing is stored. */
export function openComparison(place: WorkspaceStores, cwd: string, from: string, to: string, mode: GitCompareMode): void {
    useFiles.getState().show(place, openCompareTab(useFiles.getState(), cwd, from, to, mode), useSettings.getState().filesTabLimit);
}

export function openSnapshot(place: WorkspaceStores, cwd: string, commit: string, branch: string, path: string): void {
    useFiles.getState().show(place, openSnapshotTab(useFiles.getState(), cwd, commit, branch, path), useSettings.getState().filesTabLimit);
}

/* The name that picks this ref and no other, which a local branch and a remote one with the same short name need. */
export function fullRefName(ref: GitRef): string {
    return ref.fullName ?? `refs/${ref.kind === 'local' ? 'heads' : 'remotes'}/${ref.name}`;
}
