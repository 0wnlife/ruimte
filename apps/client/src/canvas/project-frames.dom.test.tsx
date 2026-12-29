import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import { act } from 'react';
import { focusedCanvas } from '@/state/canvas';
import { windowWorkspace } from '@/workspace/window';
import { mount, until, type Mounted } from '../../testing/dom';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const BACKEND = { projectId: 'backend', name: 'Backend', folder: '/work/backend' };
const HERE: ProjectNode = { id: 'here', kind: 'terminal', title: 'Shell here', x: 0, y: 0, w: 560, h: 360 };
const THERE: ProjectNode = { id: 'there', kind: 'terminal', title: 'Shell there', x: 700, y: 0, w: 560, h: 360, runsIn: BACKEND };
const MAIN: ProjectCanvasView = { kind: 'canvas', id: 'main', name: 'Main', nodes: [HERE, THERE], texts: [], edges: [], layouts: [] };

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;

beforeEach(async () => {
    machine = new FakeMachine();
    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
    workspace = await openFakeWorkspace(machine, { views: [MAIN] }, { activeViewId: MAIN.id, views: {} });
    page = mount();
    await page.renderApp();
    await until(() => page.host.querySelector(`[data-node-id="${THERE.id}"]`) !== null);
});

afterEach(async () => {
    await page.unmount();
    workspace.close();
});

function pillOf(nodeId: string): Element | null {
    return page.host.querySelector(`[data-node-id="${nodeId}"] header .lucide-folder-git-2`)?.parentElement ?? null;
}

describe('a node that runs in another project', () => {
    test('says which project on its frame, and stands in a frame named after that project', () => {
        expect(pillOf(THERE.id)?.textContent).toBe('Backend');
        expect(pillOf(HERE.id)).toBeNull();
        const frames = page.host.querySelectorAll('[data-project-frame]');
        expect(frames).toHaveLength(1);
        expect(frames[0]!.getAttribute('aria-label')).toBe('Runs in Backend');
        expect(frames[0]!.textContent).toBe('Backend');
    });

    test('is named in the save that adds it, and joins the frame of its project', async () => {
        await act(async () => {
            focusedCanvas().getState().addNode('chat', { x: 700, y: 800 }, { runsIn: BACKEND });
        });
        // Past the save clock, which a fast run of the event loop would not wait out.
        await act(async () => windowWorkspace()!.connection.projects.flush());
        expect(
            machine
                .requests('project.save')
                .some((save) =>
                    save.content.views.some(
                        (view) => view.kind === 'canvas' && view.nodes.some((node) => node.kind === 'chat' && node.runsIn?.projectId === 'backend')
                    )
                )
        ).toBe(true);
        expect(page.host.querySelectorAll('[data-project-frame]')).toHaveLength(1);
        const frame = page.host.querySelector<HTMLElement>('[data-project-frame="backend"]')!;
        expect(Number.parseInt(frame.style.height, 10)).toBeGreaterThan(800);
    });
});
