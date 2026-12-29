import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ProjectSummary } from '@ruimte/contracts';
import { readLastProject } from '@/clients/project/last-project';
import { foldList } from '@/clients/project/list';
import { defaultDocumentStore, useDocument } from '@/state/document';
import { bringToFront, frontStores, guestStores } from '@/state/front';
import { useMainCanvases } from '@/state/main-canvases';
import { browserStorage } from '@/state/stored-json';
import { enterWorkspace, projectClient } from '@/workspace/connections';
import { closeMemberProject, openMemberProject, useGuests } from '@/workspace/guests';
import { until } from '../../testing/dom';
import type { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { GUEST_MACHINE as MACHINE, GUEST_PROJECT as API, openGuestPage, SHARED_MAIN_CANVAS, type GuestPage } from '../../testing/guest-page';

let machine: FakeMachine;
let page: GuestPage;

/* The other project as the machine lists it, and the main canvas on screen. */
function show(api: ProjectSummary): void {
    foldList(MACHINE, [FAKE_PROJECT, api]);
    useMainCanvases.getState().receive(MACHINE, [SHARED_MAIN_CANVAS]);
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
    page = await openGuestPage();
    ({ machine } = page);
});

afterEach(() => page.close());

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
