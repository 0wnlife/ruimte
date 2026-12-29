import type { RuntimeMode } from '@ruimte/contracts';
import { startCwdGuard } from '../agent-calls/project-paths.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import type { WorktreeRootOf } from '../environments/location.ts';
import { openerOf } from '../opener.ts';
import type { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionError, type CommandGate } from '../sessions/manager.ts';

interface AgentBoundsDeps {
    commandApprovals: Pick<CommandApprovals, 'admit' | 'approve'>;
    /* The widest mode the lineage gives a node; null for no limit. */
    ceilingOf(nodeId: string): RuntimeMode | null;
    /* Who opened the node as an agent, as the lineage stores it; null for one no agent opened. */
    startedBy(nodeId: string): string | null;
    madeByAgent(nodeId: string): boolean;
    /* The folder of the project that places the node; null when no project this machine knows does. */
    folderOf(nodeId: string): string | null;
    /*
     * What the node's approvals are kept under (`approvalPlace`): its project's folder, or its instance and path for a
     * project inside an environment; null when no project this machine knows places it.
     */
    approvalPlaceOf(nodeId: string): string | null;
    worktreePaths(folder: string): Promise<string[]>;
    /*
     * For a node whose project lives inside an environment: its path there, that environment's files and where its
     * worktrees go there. Null for any other.
     */
    insideOf(nodeId: string): { folder: string; fs(): ProjectFs; worktreeRootOf: WorktreeRootOf } | null;
}

/* What a terminal or a chat may start with: an approved command, a mode under its parent's and a cwd in its project. */
export interface AgentBounds {
    commands: CommandGate;
    modeCeiling(nodeId: string): RuntimeMode | null;
    checkCwd(nodeId: string, cwd: string): Promise<void>;
}

/* The one place the daemon's terminals and chats take their bounds from, so neither can be built without them. */
export function agentBounds(deps: AgentBoundsDeps): AgentBounds {
    // A node in a project inside an environment is held to its path and worktree root there, read through that environment's files.
    const startCwd = startCwdGuard({ madeByAgent: deps.madeByAgent, folderOf: deps.folderOf, worktreePaths: deps.worktreePaths, insideOf: deps.insideOf });

    return {
        // A node no project places yet has no folder to approve against, so its command waits for the save that adds it.
        commands: {
            approved: (nodeId, command, cwd) => {
                const place = deps.approvalPlaceOf(nodeId);

                return place !== null && deps.commandApprovals.admit(place, nodeId, command, cwd);
            },
            approve: async (nodeId, command, cwd) => {
                const place = deps.approvalPlaceOf(nodeId);

                if (place === null) {
                    throw new SessionError('session-not-found', `No project this machine knows places ${nodeId}`);
                }

                await deps.commandApprovals.approve(place, nodeId, command, cwd);
            }
        },
        // A chat an extension opened before its ceiling was lifted still has supervised written down, which no longer holds.
        modeCeiling: (nodeId) => (openerOf(deps.startedBy(nodeId) ?? '').kind === 'extension' ? null : deps.ceilingOf(nodeId)),
        checkCwd: startCwd
    };
}
