import { afterEach, beforeEach, expect, test } from 'bun:test';
import { PROMPT_SAMPLES } from '@adecore/agents-react/testing';
import type { ChatApprovalItem, MainCanvas, ProjectCanvasView } from '@ruimte/contracts';
import { menuContext } from '@/shell/menu/context';
import { usePromptFold } from '@/surface/canvas/prompt-stack';
import { openCanvasPage, type CanvasPage } from '../../testing/canvas-page';
import { chatInfoOf } from '../../testing/chat-info';
import { clickOn, until } from '../../testing/dom';
import { button, buttonWithText } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { keepMainCanvases } from '../../testing/main-canvases';

const SAMPLE = PROMPT_SAMPLES.find((sample) => sample.label === 'Permission · Command')!.items[0] as ChatApprovalItem;

function canvasWithChat(id: string, title: string): ProjectCanvasView {
    const chat = { kind: 'chat' as const, id: `${id}-chat`, title, x: 40, y: 40, w: 480, h: 520 };

    return { kind: 'canvas', id, name: id, nodes: [chat], texts: [], edges: [], layouts: [] };
}

/* What each chat asks; the oldest is in front. */
function asks(chatId: string): ChatApprovalItem {
    return { ...SAMPLE, id: `item-${chatId}`, requestId: `request-${chatId}`, decision: 'pending', createdAt: chatId === 'shop-chat' ? 50 : 100 };
}

const BOTH: MainCanvas = {
    id: 'both',
    rev: 1,
    members: ['shop', 'api'].map((viewId, index) => ({ projectId: FAKE_PROJECT.projectId, viewId, x: index * 1000, y: 0 }))
};

let canvas: CanvasPage;

function stacks(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>('[data-prompt-stack]')];
}

function row(host: HTMLElement): HTMLElement | null {
    return host.querySelector<HTMLElement>('[data-sidebar-row^="main-canvas:"]');
}

function focusedMember(): string | null {
    return canvas.page.host.querySelector<HTMLElement>('[data-split-cell].z-10')?.dataset.viewId ?? null;
}

beforeEach(async () => {
    localStorage.clear();
    const machine = new FakeMachine();
    keepMainCanvases(machine, [BOTH]);
    machine.answer('chat.attach', ({ chatId }) => {
        const { id, requestId, createdAt } = asks(chatId);

        return { info: chatInfoOf(chatId, { status: 'needs-you', requests: [{ requestId, itemId: id, kind: 'approval', createdAt }] }), items: [asks(chatId)] };
    });
    canvas = await openCanvasPage(machine, [canvasWithChat('shop', 'Seller'), canvasWithChat('api', 'Builder')], (host) => row(host) !== null);
    await clickOn(row(canvas.page.host));
    await until(() => stacks()[0]?.textContent?.includes('1 of 2') === true);
});

afterEach(async () => {
    await canvas.close();
    usePromptFold.setState({ folded: new Set() });
});

test('what waits on every canvas of a main canvas stands in one stack', async () => {
    expect(stacks()).toHaveLength(1);
    expect(stacks()[0]!.textContent).toContain('Seller');
    expect(menuContext('station').promptStack).toBe(true);

    await clickOn(button('Next prompt', stacks()[0]));
    expect(stacks()[0]!.textContent).toContain('Builder');
});

test('the name on a card goes to the node on the canvas it stands on', async () => {
    await clickOn(button('Next prompt', stacks()[0]));
    await clickOn(buttonWithText('Builder', stacks()[0]));

    expect(focusedMember()).toBe('api');
    expect(stacks()).toHaveLength(1);
});
