import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { MainCanvas, ProjectSummary } from '@ruimte/contracts';
import { readLastProject } from '@/clients/project/last-project';
import { foldList } from '@/clients/project/list';
import { useDocument, defaultDocumentStore } from '@/state/document';
import { bringToFront, frontStores, guestStores } from '@/state/front';
import { useMainCanvases } from '@/state/main-canvases';
import { browserStorage } from '@/state/stored-json';
import { enterWorkspace, projectClient } from '@/workspace/connections';
import { closeMemberProject, openMemberProject, startGuests, useGuests } from '@/workspace/guests';
import { until } from '../../testing/dom';
import { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT, openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';
import { canvasOf, projectSummary, terminalNode } from '../../testing/project-fixtures';

const MACHINE = 'fake-machine';
const API = projectSummary('project-api', 'Api', '/work/api');
const BOTH: MainCanvas = {
    id: 'both',
    rev: 1,
    members: [
        { projectId: FAKE_PROJECT.projectId, viewId: 'main', x: 0, y: 0 },
        { projectId: API.projectId, viewId: 'main', x: 1000, y: 0 }
    ]
};

let machine: FakeMachine;
let workspace: FakeWorkspace;
let stop: () => void;

/* The other project as the machine lists it, and the main canvas on screen. */
function show(api: ProjectSummary): void {
    foldList(MACHINE, [FAKE_PROJECT, api]);
    useMainCanvases.getState().receive(MACHINE, [BOTH]);
    defaultDocumentStore.getState().showPlane('both', ['main']);
}

function kindOfApi(): string | null {
    return useGuests.getState().byProject[API.projectId]?.kind ?? null;
}

function opened(): string[] {
    return machine.requests('project.open').map((payload) => ('projectId' in payload ? (payload.projectId ?? '') : ''));
}

beforeEach(async () => {
    localStorage.clear();
    machine = new FakeMachine();
    workspace = await openFakeWorkspace(
        machine,
        { views: [canvasOf('main', [terminalNode('own', 0, 0)]), canvasOf('notes')] },
        { activeViewId: 'main', views: {} }
    );
    machine.answer('project.open', ({ projectId }) => {
        const summary = projectId === API.projectId ? API : FAKE_PROJECT;

        return {
            summary,
            document: { version: 3, rev: 1, name: summary.name, color: summary.color, views: [canvasOf('main', [terminalNode('theirs', 0, 0)])] },
            local: { activeViewId: null, views: {} }
        } as never;
    });
    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
    stop = startGuests();
});

afterEach(async () => {
    stop();
    await until(() => guestStores().length === 0);
    workspace.close();
    useMainCanvases.setState({ byEndpoint: {} });
});

test('a project on the main canvas opens beside the window its own, and is let go of without closing it', async () => {
    show(API);
    await until(() => kindOfApi() === 'open');

    expect(guestStores()[0]!.document.getState().views[0]).toMatchObject({ id: 'main', nodes: [{ id: 'theirs' }] });
    expect(defaultDocumentStore.getState().views).toHaveLength(2);
    expect(readLastProject(browserStorage())?.projectId).toBe(FAKE_PROJECT.projectId);

    defaultDocumentStore.getState().leavePlane();
    await until(() => machine.requests('project.release').length === 1);

    expect(machine.requests('project.release')).toEqual([{ projectId: API.projectId }]);
    expect(machine.requests('project.close')).toEqual([]);
    expect(kindOfApi()).toBeNull();
});

test('a closed project waits until the person opens it', async () => {
    show({ ...API, closedAt: 5 });
    await Promise.resolve();
    expect(kindOfApi()).toBeNull();
    expect(opened()).toEqual([FAKE_PROJECT.projectId]);

    openMemberProject(MACHINE, API.projectId);
    await until(() => kindOfApi() === 'open');
    await closeMemberProject(API.projectId);

    expect(machine.requests('project.close')).toEqual([{ projectId: API.projectId }]);
    expect(kindOfApi()).toBeNull();
    expect(defaultDocumentStore.getState().plane?.id).toBe('both');
});

test('a project that does not open says why, and is tried again when asked', async () => {
    const answer = { fail: true };
    machine.answer('project.open', () => {
        if (answer.fail) {
            throw new Error('The environment is not ready');
        }

        return {
            summary: API,
            document: { version: 3, rev: 1, name: 'Api', color: API.color, views: [] },
            local: { activeViewId: null, views: {} }
        } as never;
    });
    show(API);
    await until(() => kindOfApi() === 'failed');
    expect(useGuests.getState().byProject[API.projectId]).toEqual({ kind: 'failed', reason: 'The environment is not ready' });

    answer.fail = false;
    openMemberProject(MACHINE, API.projectId);
    await until(() => kindOfApi() === 'open');
});

test('an edit in front is saved in the file of its own project, also when the project leaves right after it', async () => {
    show(API);
    await until(() => kindOfApi() === 'open');
    bringToFront(guestStores()[0]!);
    useDocument.getState().renameView('main', 'Orders');
    await projectClient.flush();
    useDocument.getState().renameView('main', 'Invoices');

    defaultDocumentStore.getState().leavePlane();
    await until(() => machine.requests('project.release').length === 1);

    expect(machine.requests('project.save').map(({ projectId, content }) => [projectId, content.views[0]!.name])).toEqual([
        [API.projectId, 'Orders'],
        [API.projectId, 'Invoices']
    ]);
    expect(frontStores()).toBeNull();
});

test('the machine keeps a project that goes from the main canvas to the window itself', async () => {
    show(API);
    await until(() => kindOfApi() === 'open');

    await enterWorkspace(MACHINE, { projectId: API.projectId });

    // Let go of first and opened after, since the machine counts the page once.
    const order = machine.sent.filter(({ type, payload }) => type.startsWith('project.') && (payload as { projectId?: string }).projectId === API.projectId);
    expect(order.map(({ type }) => type).filter((type) => type === 'project.open' || type === 'project.release')).toEqual([
        'project.open',
        'project.release',
        'project.open'
    ]);
    expect(guestStores()).toEqual([]);
});
