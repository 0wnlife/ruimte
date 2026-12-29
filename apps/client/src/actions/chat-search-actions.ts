import { ActionRefusal, type ActionHandlers } from '@ruimte/actions';
import { connectedTo, refusing, type Requester } from '@/actions/refusal';
import { currentEndpointId } from '@/state/current-endpoint';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { machineFor } from '@/workspace/connections';

/* What the chat search reaches outside the document; a test hands in a fake. */
export interface ChatSearchMachine {
    transport(): Requester | null;
    projectId(): string | null;
}

function liveMachine({ project }: WorkspaceStores): ChatSearchMachine {
    return {
        transport: () => machineFor(currentEndpointId())?.transport ?? null,
        projectId: () => project.getState().current?.projectId ?? null
    };
}

export function chatSearchActions(stores: WorkspaceStores, overrides: Partial<ChatSearchMachine> = {}): ActionHandlers<void> {
    const machine: ChatSearchMachine = { ...liveMachine(stores), ...overrides };

    const reach = (): { transport: Requester; projectId: string } => {
        const transport = connectedTo(machine.transport());
        const projectId = machine.projectId();
        if (projectId === null) {
            throw new ActionRefusal('no-project', 'Open a project to search it.');
        }
        return { transport, projectId };
    };

    return {
        'chat.search': async ({ query, searchId }) => {
            const { transport, projectId } = reach();
            return { output: await refusing(transport.request('chat.search', { projectId, query, searchId })) };
        },
        'project.search': async ({ query, kind, searchId }) => {
            const { transport, projectId } = reach();
            return { output: await refusing(transport.request('project.search', { projectId, query, kind, searchId })) };
        },
        'chat.external': async () => {
            const { transport, projectId } = reach();
            return { output: await refusing(transport.request('chat.external', { projectId })) };
        }
    };
}
