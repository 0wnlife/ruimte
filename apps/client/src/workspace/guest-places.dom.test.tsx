import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ProjectDocument } from '@ruimte/contracts';
import { perform } from '@/action-port/perform';
import { openProjects } from '@/clients/project/open-projects';
import { useLeaveConflict } from '@/project/leave-conflict';
import { deleteProject } from '@/project/open';
import { closeProjectOn } from '@/project/windows';
import { defaultDocumentStore } from '@/state/document';
import { bringToFront, guestStores } from '@/state/front';
import { endpointKey } from '@/state/keys';
import { defaultProjectStore } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { defaultWorkspaceStores } from '@/state/workspace';
import { setViewImageAction } from '@/views/view-image';
import { clientsOf, leaveWorkspace } from '@/workspace/connections';
import { liveDraftLink } from '@/workspace/draft-link';
import { closeMemberProject, useGuests } from '@/workspace/guests';
import { windowWorkspace } from '@/workspace/window';
import { until } from '../../testing/dom';
import type { FakeMachine } from '../../testing/fake-machine';
import { FAKE_PROJECT } from '../../testing/fake-workspace';
import { GUEST_MACHINE, GUEST_PROJECT, openGuestPage, showGuest, type GuestPage } from '../../testing/guest-page';
import { canvasOf, projectDocument, terminalNode } from '../../testing/project-fixtures';
import { settleAll } from '../../testing/settle';

const API = GUEST_PROJECT.projectId;
const OWN = FAKE_PROJECT.projectId;

let machine: FakeMachine;
let page: GuestPage;

function kindOfApi(): string | null {
    return useGuests.getState().byProject[API]?.kind ?? null;
}

function savedNames(projectId: string): string[] {
    return machine
        .requests('project.save')
        .filter((save) => save.projectId === projectId)
        .map(({ content }) => content.name);
}

function refuseSaves(projectId: string): { stop(): void } {
    let refusing = true;
    machine.answer('project.save', (save) => {
        if (refusing && save.projectId === projectId) {
            throw new Error('The disk is full');
        }

        return { rev: save.baseRev + 1 } as never;
    });

    return { stop: () => void (refusing = false) };
}

beforeEach(async () => {
    localStorage.clear();
    useToasts.setState({ toasts: [] });
    page = await openGuestPage();
    ({ machine } = page);
});

afterEach(async () => {
    await page.close();
    useToasts.setState({ toasts: [] });
});

test('a new name for a project in front that is not the window its own goes in its own file', async () => {
    const guest = await showGuest();
    bringToFront(guest);

    await perform('project.setAppearance', { projectId: API, endpointId: GUEST_MACHINE, name: 'Orders', icon: null, color: null });
    await clientsOf(guest).projects.flush();
    await clientsOf(defaultWorkspaceStores).projects.flush();

    expect(savedNames(API)).toEqual(['Orders']);
    expect(savedNames(OWN)).toEqual([]);
    expect(defaultProjectStore.getState().current?.name).toBe(FAKE_PROJECT.name);
});

test('a project whose edits cannot be saved stays open on the main canvas when it is closed, and says so', async () => {
    const guest = await showGuest();
    const refusal = refuseSaves(API);
    guest.document.getState().renameView('main', 'Orders');

    expect(await closeMemberProject(API)).toBe(false);

    expect(kindOfApi()).toBe('open');
    expect(guestStores()).toEqual([guest]);
    expect(guest.document.getState().views[0]).toMatchObject({ name: 'Orders' });
    expect(machine.requests('project.close')).toEqual([]);
    expect(useToasts.getState().toasts.map(({ kind }) => kind)).toEqual(['error']);

    refusal.stop();
    expect(await closeMemberProject(API)).toBe(true);
    expect(machine.requests('project.close')).toEqual([{ projectId: API }]);
    expect(kindOfApi()).toBeNull();
});

test('a project with a conflict closes once the person agrees to drop the edits', async () => {
    const guest = await showGuest();
    guest.document.getState().renameView('main', 'Orders');
    const theirs: ProjectDocument = { ...projectDocument([canvasOf('main', [terminalNode('theirs')])]), rev: 9 };
    guest.project.getState().setConflict(theirs);

    const closed = closeProjectOn(GUEST_MACHINE, GUEST_PROJECT, () => Promise.resolve());
    await until(() => useLeaveConflict.getState().answer !== null);
    useLeaveConflict.getState().answer!(true);

    expect(await closed).toBe(true);
    expect(machine.requests('project.close')).toEqual([{ projectId: API }]);
    expect(machine.requests('project.save')).toEqual([]);
    expect(kindOfApi()).toBeNull();
    expect(useToasts.getState().toasts).toEqual([]);
});

test('a guest counts as open under an id of its own until it is let go of, and only the window as having a project', async () => {
    await showGuest();
    const first = (await openProjects()).guests;
    expect(first).toHaveLength(1);
    expect((await openProjects()).windows).toEqual([endpointKey(GUEST_MACHINE, OWN)]);

    defaultDocumentStore.getState().leavePlane();
    await until(() => guestStores().length === 0 && machine.requests('project.release').length === 1);
    expect((await openProjects()).guests).toEqual([]);

    await showGuest();
    const second = (await openProjects()).guests;
    expect(second).toHaveLength(1);
    expect(second).not.toEqual(first);
});

test('a workspace that could not be left has the projects of its main canvas again', async () => {
    await showGuest();
    const refusal = refuseSaves(OWN);
    defaultDocumentStore.getState().renameView('main', 'Shop');

    expect(await leaveWorkspace().catch((e: Error) => e.message)).toEqual(expect.any(String));
    await until(() => kindOfApi() === 'open');

    expect(guestStores()).toHaveLength(1);
    refusal.stop();
});

test('the undo of an image goes to the project of the view, though another one is in front by then', async () => {
    const guest = await showGuest();
    const image = { mime: 'image/png', path: 'views/main.png' };
    machine.answer('project.setViewImage', ({ rev }) => ({ rev: rev + 1, image: { light: image }, replaced: null }) as never);
    bringToFront(guest);
    await setViewImageAction('main', { mime: 'image/png', base64: 'AA==' }, guest);

    bringToFront(null);
    const asked = machine.requests('project.setViewImage').length;
    useToasts.getState().toasts.at(-1)!.action!.run();
    await until(() => machine.requests('project.setViewImage').length > asked);

    expect(machine.requests('project.setViewImage').map(({ projectId }) => projectId)).toEqual([API, API]);
});

test('a file waits for every project on the page to be open again after the link came back', async () => {
    await showGuest();
    const reopened = Promise.withResolvers<void>();
    machine.answer('project.open', async ({ projectId }) => {
        const summary = projectId === API ? GUEST_PROJECT : FAKE_PROJECT;

        if (projectId === API) {
            await reopened.promise;
        }

        return { summary, document: { ...projectDocument([canvasOf('main')]), name: summary.name }, local: { activeViewId: null, views: {} } } as never;
    });
    machine.drop();
    machine.reopen();

    let ready = false;
    const open = liveDraftLink(GUEST_MACHINE)!
        .projectOpen()
        .then(() => void (ready = true));
    await until(() => machine.requests('project.open').length === 4);
    await windowWorkspace()!.connection.projects.whenOpen();
    await settleAll();
    expect(ready).toBe(false);

    reopened.resolve();
    await open;
    expect(ready).toBe(true);
});

test('a project that is deleted closes on the main canvas first', async () => {
    await showGuest();

    await deleteProject(GUEST_MACHINE, API, false);

    const asked = machine.sent.map(({ type }) => type).filter((type) => type === 'project.close' || type === 'project.delete');
    expect(asked).toEqual(['project.close', 'project.delete']);
    expect(guestStores()).toEqual([]);
});

test('a project that cannot be saved is not deleted', async () => {
    const guest = await showGuest();
    const refusal = refuseSaves(API);
    guest.document.getState().renameView('main', 'Orders');

    expect(await deleteProject(GUEST_MACHINE, API, false).catch((e: Error) => e.message)).toEqual(expect.any(String));

    expect(machine.requests('project.delete')).toEqual([]);
    expect(guestStores()).toEqual([guest]);
    refusal.stop();
});
