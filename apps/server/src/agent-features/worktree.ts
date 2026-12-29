import { worktreeActions } from '../actions/worktree-actions.ts';
import { folderService } from '../git/folder-place.ts';
import { worktreeHost, type WorktreeHost } from '../git/worktree-host.ts';
import { worktreeToolkit } from '../tools/worktree-tools.ts';
import { defineAgentFeature } from './feature.ts';

declare module '../agent-calls/host.ts' {
    interface AgentHost {
        /* Reading and merging the worktrees of the project's repository; a host without git has none. */
        worktrees?: WorktreeHost;
    }
}

export const worktreeFeature = defineAgentFeature({
    name: 'worktree',
    toolkit: worktreeToolkit,
    actions: worktreeActions,
    host: ({ git }) => ({
        worktrees: folderService(worktreeHost(git.worktrees, git.merges, git.mergeProposals, git.sets, git.tests), {
            byFolder: ['list', 'diff', 'setOf'],
            // They only ask services that run by their folder themselves.
            onMachine: ['merge', 'hooks', 'predict', 'propose']
        })
    })
});
