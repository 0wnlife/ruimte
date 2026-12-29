import { createDialogState } from '@/registry/dialog-state';
import type { WorkspaceStores } from '@/state/workspace-stores';

interface AgentChatRequest {
    id: string;
    /* The project the agent works in, which may not be the one in front. */
    place: WorkspaceStores;
}

/* The hidden agent whose conversation is open over the window. It stands in no view, so this is where a person reads it and writes to it. */
export const agentChatDialog = createDialogState<AgentChatRequest>();
