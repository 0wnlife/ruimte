import { afterEach, beforeEach, test } from 'bun:test';
import { useChats } from '@adecore/agents-react/state';
import { act } from 'react';
import { AgentChatDialog } from '@/nodes/AgentChatDialog';
import { focusChat } from '@/plan/plan-actions';
import { endpointKey } from '@/state/keys';
import { workInProject } from '@/state/places';
import { useTasks } from '@/state/tasks';
import { defaultWorkspaceStores } from '@/state/workspace';
import { agentChatDialog } from '@/surface/agent-chat-dialog';
import { chatInfoOf } from '../../testing/chat-info';
import { mount, until, type Mounted } from '../../testing/dom';
import { GUEST_MACHINE, GUEST_PROJECT, openGuestPage, showGuest, type GuestPage } from '../../testing/guest-page';

let page: GuestPage;
let mounted: Mounted | null = null;

beforeEach(async () => {
    page = await openGuestPage();
    page.machine.answer('chat.attach', ({ chatId }) => ({ info: chatInfoOf(chatId), items: [] }));
});

afterEach(async () => {
    await act(async () => agentChatDialog.set(null));
    await mounted?.unmount();
    mounted = null;
    useTasks.setState({ byEndpoint: {} });
    useChats.setState({ byKey: {}, statusByKey: {}, activityByKey: {} });
    await page.close();
});

test('shows a hidden agent of a project on the main canvas while the window has its own in front', async () => {
    const guest = await showGuest();
    useTasks.getState().setProjectTasks(GUEST_MACHINE, GUEST_PROJECT.projectId, [
        {
            id: 'task-writer',
            projectId: GUEST_PROJECT.projectId,
            parentId: 'theirs',
            childId: 'writer',
            title: 'Write the queue',
            prompt: 'Write the queue',
            status: 'open',
            result: null,
            createdAt: 1,
            settledAt: null,
            wake: 'pending'
        }
    ]);
    const statusByKey = { [endpointKey(GUEST_MACHINE, 'writer')]: { info: chatInfoOf('writer') } };
    useChats.setState({ statusByKey, activityByKey: statusByKey });
    workInProject(defaultWorkspaceStores);
    mounted = mount();
    await mounted.render(<AgentChatDialog />);

    await act(async () => focusChat('writer', guest));

    await until(() => document.querySelector('[role="dialog"] h2')?.textContent === 'Write the queue');
});
