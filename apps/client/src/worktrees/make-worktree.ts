import type { UncopiedFile, Worktree } from '@ruimte/contracts';
import { perform } from '@/action-port/perform';
import type { WorkspaceStores } from '@/state/workspace-stores';
import type { Transport } from '@/transport-api/transport';
import { setAsWorktree } from '@/worktree-rules/worktree-sets';

/* A set takes no base, since each of its repositories starts at its own HEAD. */
export type WorktreeWant = { scope: 'repository'; branch: string; base?: string; port?: number } | { scope: 'set'; branch: string; port?: number };

/* The project folder a set is made of, and the machine that has it. */
export interface WorktreePlace {
    transport: Transport;
    folder: string;
    projectId: string;
    /* The stores of that project. */
    place: WorkspaceStores;
}

export interface MadeWorktree {
    worktree: Worktree;
    /* The ignored files of the project that did not arrive in it. */
    uncopied: UncopiedFile[];
    /* The repositories of the project a set was made without; empty for a worktree of one repository. */
    skipped: string[];
}

/* Makes what a person asked for, a set as one worktree, or answers the one the branch already has. */
export async function makeWorktree(want: WorktreeWant, { transport, folder, projectId, place }: WorktreePlace): Promise<MadeWorktree> {
    if (want.scope === 'repository') {
        const { scope: _scope, ...asked } = want;
        const { worktree, uncopied = [] } = await perform('worktree.create', asked, { place });

        return { worktree, uncopied, skipped: [] };
    }

    const { scope: _scope, ...asked } = want;
    const { set, uncopied = [] } = await transport.request('git.worktreeSetAdd', { folder, projectId, ...asked });

    return { worktree: setAsWorktree(set), uncopied, skipped: set.skipped };
}
