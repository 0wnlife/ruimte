import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ExtensionManifest } from '@ruimte/contracts';
import { act, useEffect, type ComponentType } from 'react';
import { clientApiFor, type LoadedExtension } from '@/extensions/host/client-api';
import { useHostDialog } from '@/extensions/host/host-dialog-state';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { windowCanvases } from '@/state/canvas';
import { defaultDocumentStore } from '@/state/document';
import { useContributions } from '@/state/extension-registry';
import { addGuest, bringToFront, ProjectStoresContext, removeGuest } from '@/state/front';
import { placesOnPage } from '@/state/places';
import { defaultProjectStore } from '@/state/project';
import { createWorkspaceStores, defaultWorkspaceStores } from '@/state/workspace';
import { CellViewContext, type WorkspaceStores } from '@/state/workspace-stores';
import { mount, until, type Mounted } from '../../../testing/dom';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { canvasOf, chatView, noteNode, projectDocument, projectSummary } from '../../../testing/project-fixtures';

const HOME = projectSummary('home', 'Home', '/work/home');
const GUEST = projectSummary('guest', 'Guest', '/work/guest');

let guest: WorkspaceStores;
let machine: FakeMachine;
let disconnect: () => void;
let mounted: Mounted | null = null;

beforeEach(() => {
    guest = createWorkspaceStores();
    machine = new FakeMachine();
    disconnect = connectFakeMachine(machine);
    defaultProjectStore.setState({ current: HOME });
    defaultDocumentStore.getState().load(projectDocument([canvasOf('main', [noteNode('own', 0, 0)])]), null);
    guest.project.setState({ current: GUEST });
    guest.document.getState().load(projectDocument([canvasOf('main', [noteNode('theirs', 0, 0)])]), null);
    addGuest(guest);
    // No text to write over, so a write makes the file.
    machine.answer('fs.read', () => ({ kind: 'binary' as const, mime: 'application/octet-stream', size: 1, mtime: 1 }));
    machine.answer('fs.create', () => ({ size: 2, mtime: 1 }));
});

afterEach(async () => {
    await mounted?.unmount();
    mounted = null;

    if (placesOnPage().includes(guest)) {
        removeGuest(guest);
    }

    forgetExtension('acme.probe');
    disconnect();
    defaultProjectStore.setState({ current: null });
});

type Api = ReturnType<typeof clientApiFor>;

function loaded(): Api {
    const manifest: ExtensionManifest = {
        id: 'acme.probe',
        name: 'Probe',
        version: '0.1.0',
        api: 1,
        permissions: { 'files.write': 'Writes notes', 'canvas.write': 'Changes nodes', 'agents.start': 'Starts a chat' }
    };
    const extension: LoadedExtension = { manifest, base: '/', disposers: [] };

    return clientApiFor(extension, registerExtension(extension));
}

function defineProbe(api: Api, Body: ComponentType): ComponentType<{ nodeId: string }> {
    api.defineNode({ id: 'probe', title: 'Probe', component: async () => ({ default: Body }) });

    return useContributions.getState().extensionNodes.find((each) => each.id === 'acme.probe/probe')!.component as ComponentType<{ nodeId: string }>;
}

/* Draws `Body` as a node of the extension on the canvas of the guest. */
async function drawInGuest(api: Api, Body: ComponentType): Promise<void> {
    const Probe = defineProbe(api, Body);

    mounted = mount();
    await mounted.render(
        <ProjectStoresContext value={guest}>
            <Probe nodeId="theirs" />
        </ProjectStoresContext>
    );
}

/* Draws it on the canvas of the window's own project and on that of the guest, as a main canvas with both does. */
async function drawInBoth(api: Api, Body: ComponentType): Promise<Mounted> {
    const Probe = defineProbe(api, Body);

    mounted = mount();
    await mounted.render(
        <>
            <ProjectStoresContext value={defaultWorkspaceStores}>
                <CellViewContext value="main">
                    <section aria-label="Home">
                        <Probe nodeId="own" />
                    </section>
                </CellViewContext>
            </ProjectStoresContext>
            <ProjectStoresContext value={guest}>
                <CellViewContext value="main">
                    <section aria-label="Guest">
                        <Probe nodeId="theirs" />
                    </section>
                </CellViewContext>
            </ProjectStoresContext>
        </>
    );

    return mounted;
}

const SIDES = [
    { drawn: 'Guest', inFront: 'Home', folder: '/work/guest' },
    { drawn: 'Home', inFront: 'Guest', folder: '/work/home' }
] as const;

function toFront(project: 'Home' | 'Guest'): void {
    bringToFront(project === 'Guest' ? guest : null);
}

function storesOf(project: 'Home' | 'Guest'): WorkspaceStores {
    return project === 'Guest' ? guest : defaultWorkspaceStores;
}

function viewTitles(stores: WorkspaceStores): (string | undefined)[] {
    return stores.document.getState().views.map((view) => view.name);
}

function written(): string[] {
    return machine.requests('fs.create').map(({ path }) => path);
}

function noteIn(stores: Pick<WorkspaceStores, 'canvases'>, id: string): string | undefined {
    return stores.canvases.peek('main')?.getState().nodes[id]?.body;
}

describe('a node of a project that is not in front', () => {
    test('writes nowhere with a call that names no project, once another one came to the front', async () => {
        const api = loaded();
        const waited = Promise.withResolvers<void>();
        const answered = Promise.withResolvers<unknown>();

        bringToFront(guest);
        await drawInGuest(api, function Probe() {
            useEffect(() => {
                void waited.promise.then(() => api.files.write('notes.md', 'Hi')).then(answered.resolve);
            }, []);

            return null;
        });
        bringToFront(null);
        waited.resolve();

        expect(await answered.promise).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(written()).toEqual([]);
        expect(api.canvas.createNote({ text: 'Hi' })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(Object.keys(windowCanvases.peek('main')!.getState().nodes)).toEqual(['own']);
    });

    test('writes in its own project through forProject, whatever is in front', async () => {
        const api = loaded();
        const answered = Promise.withResolvers<unknown>();

        await drawInGuest(api, function Probe() {
            const { id } = api.useProject();

            useEffect(() => {
                void api.forProject({ id }).files.write('notes.md', 'Hi').then(answered.resolve);
            }, [id]);

            return null;
        });

        expect(await answered.promise).toEqual({ ok: true, value: undefined });
        expect(written()).toEqual(['/work/guest/notes.md']);
    });

    test('makes a note beside itself on its own canvas while nobody works in its project', async () => {
        const api = loaded();

        guest.canvases.focus(null);

        const made = api.forProject({ id: 'guest' }).canvas.createNote({ text: 'Beside', near: [{ id: 'theirs' }] });

        expect(made.ok).toBe(true);
        expect(Object.keys(guest.canvases.peek('main')!.getState().nodes)).toHaveLength(2);
        expect(Object.keys(windowCanvases.peek('main')!.getState().nodes)).toEqual(['own']);
    });
});

describe('a press on a component drawn in two projects at once', () => {
    test.each(SIDES)('works in $drawn, where it is drawn, while $inFront is in front', async ({ drawn, inFront, folder }) => {
        const api = loaded();
        const answers: unknown[] = [];
        const view = api.defineView({ id: 'report', title: 'Report', component: async () => ({ default: () => null }) });
        const action = api.defineAction({
            id: 'save',
            title: 'Save',
            run: async () => {
                answers.push(await api.files.write('action.md', 'Hi'));
            }
        });
        const page = await drawInBoth(api, function Probe() {
            return (
                <button
                    type="button"
                    onClick={() => {
                        view.open();
                        void action.run();
                        void api.files.write('press.md', 'Hi').then((answer) => answers.push(answer));
                    }}
                >
                    Save
                </button>
            );
        });

        toFront(inFront);
        await act(async () => page.host.querySelector<HTMLButtonElement>(`[aria-label="${drawn}"] button`)!.click());

        expect(answers).toEqual([
            { ok: true, value: undefined },
            { ok: true, value: undefined }
        ]);
        expect(written().toSorted()).toEqual([`${folder}/action.md`, `${folder}/press.md`]);
        expect(viewTitles(storesOf(drawn))).toContain('Report');
        expect(viewTitles(storesOf(inFront))).not.toContain('Report');
    });

    test('names no project any more once the press is over', async () => {
        const api = loaded();
        const page = await drawInBoth(api, function Probe() {
            return (
                <button type="button" onClick={() => undefined}>
                    Nothing
                </button>
            );
        });

        await act(async () => page.host.querySelector<HTMLButtonElement>('[aria-label="Guest"] button')!.click());

        expect(await api.files.write('later.md', 'Hi')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(written()).toEqual([]);
    });
});

describe('a handle that is told the project', () => {
    test.each(SIDES)('opens a view and runs an action in $drawn while $inFront is in front', async ({ drawn, inFront, folder }) => {
        const api = loaded();
        const project = { id: drawn.toLowerCase() };
        const names: unknown[] = [];
        const view = api.defineView({ id: 'report', title: 'Report', component: async () => ({ default: () => null }) });
        const action = api.defineAction({
            id: 'save',
            title: 'Save',
            run: async (context: { project: { name: string } }) => {
                names.push(context.project.name);
                await api.files.write('action.md', 'Hi');
            }
        });

        toFront(inFront);
        await drawInBoth(api, () => null);
        view.open(undefined, { project });
        await action.run({ project });

        expect(viewTitles(storesOf(drawn))).toContain('Report');
        expect(viewTitles(storesOf(inFront))).not.toContain('Report');
        expect(names).toEqual([drawn]);
        expect(written()).toEqual([`${folder}/action.md`]);
    });

    test('does nothing in another project once its own left the window', async () => {
        const api = loaded();
        const view = api.defineView({ id: 'report', title: 'Report', component: async () => ({ default: () => null }) });
        const action = api.defineAction({ id: 'save', title: 'Save', run: async () => void (await api.files.write('action.md', 'Hi')) });

        removeGuest(guest);
        view.open(undefined, { project: { id: 'guest' } });
        await action.run({ project: { id: 'guest' } });

        expect(viewTitles(defaultWorkspaceStores)).not.toContain('Report');
        expect(written()).toEqual([]);
    });
});

describe('the canvas calls of forProject while another project is in front', () => {
    const named = { Home: 'own', Guest: 'theirs' } as const;

    beforeEach(() => {
        for (const stores of [defaultWorkspaceStores, guest]) {
            stores.canvases.peek('main')!.setState({ viewId: 'main' });
        }
    });

    function work(drawn: 'Home' | 'Guest', inFront: 'Home' | 'Guest') {
        toFront(inFront);
        storesOf(drawn).canvases.focus(null);

        return { canvas: loaded().forProject({ id: drawn.toLowerCase() }).canvas, store: storesOf(drawn).canvases.peek('main')! };
    }

    test.each(SIDES)('makes a node on the canvas of $drawn that is on screen, near none', ({ drawn, inFront }) => {
        const { canvas, store } = work(drawn, inFront);
        const made = canvas.createNote({ text: 'Hi' });

        expect(made.ok).toBe(true);
        expect(Object.keys(store.getState().nodes)).toHaveLength(2);
        expect(Object.keys(storesOf(inFront).canvases.peek('main')!.getState().nodes)).toEqual([named[inFront]]);
    });

    test.each(SIDES)('arranges, selects, groups and removes nodes of $drawn', async ({ drawn, inFront }) => {
        const { canvas, store } = work(drawn, inFront);
        const own = { id: named[drawn] };
        const made = canvas.createNote({ text: 'Hi' });
        const other = made.ok ? made.value : own;

        expect(canvas.arrange([own, other], 'row')).toEqual({ ok: true, value: undefined });
        expect(store.getState().nodes[other.id]!.x).toBeGreaterThan(store.getState().nodes[own.id]!.x);

        canvas.select([other]);
        expect(store.getState().selection).toEqual([other.id]);

        expect(canvas.group([own, other]).ok).toBe(true);
        expect(Object.values(store.getState().nodes).filter((node) => node.kind === 'group')).toHaveLength(1);

        const removed = canvas.remove([other]);

        await until(() => useHostDialog.getState().request !== null);
        useHostDialog.getState().request?.answer('');

        expect(await removed).toEqual({ ok: true, value: undefined });
        expect(store.getState().nodes[other.id]).toBeUndefined();
    });

    test('says no-canvas only for a project that shows none, and not-found for a node it has nowhere on screen', () => {
        const api = loaded();

        guest.document.getState().load(projectDocument([]), null);

        expect(api.forProject({ id: 'guest' }).canvas.createNote({ text: 'Hi' })).toMatchObject({ ok: false, error: { code: 'no-canvas' } });
        expect(api.forProject({ id: 'home' }).canvas.arrange([{ id: 'theirs' }], 'row')).toMatchObject({ ok: false, error: { code: 'not-found' } });
    });

    test.each(SIDES)('starts a chat on the canvas of $drawn that holds the node it names', async ({ drawn, inFront }) => {
        machine.answer('extension.agentStart', () => ({ nodeId: 'started' }));
        toFront(inFront);

        const { agents } = loaded().forProject({ id: drawn.toLowerCase() });

        expect(await agents.start({ prompt: 'Go', near: [{ id: named[drawn] }] })).toEqual({ ok: true, value: { id: 'started' } });
        expect(machine.requests('extension.agentStart')).toMatchObject([{ projectId: drawn.toLowerCase(), viewId: 'main', beside: named[drawn] }]);
    });

    test.each(SIDES)('starts a chat on the canvas of $drawn when it names a chat in a view of its own', async ({ drawn, inFront }) => {
        machine.answer('extension.agentStart', () => ({ nodeId: 'started' }));
        const place = drawn === 'Home' ? defaultWorkspaceStores : guest;
        place.document.setState(({ views }) => ({ views: [...views, chatView('talk')] }));
        toFront(inFront);

        const { agents } = loaded().forProject({ id: drawn.toLowerCase() });

        expect(await agents.start({ prompt: 'Go', near: [{ id: 'talk' }] })).toEqual({ ok: true, value: { id: 'started' } });
        expect(machine.requests('extension.agentStart')).toMatchObject([{ projectId: drawn.toLowerCase(), viewId: 'main' }]);
    });
});

test('a call that names a node changes that node, in whichever project it is', () => {
    const api = loaded();

    expect(api.canvas.writeNote({ id: 'theirs' }, 'Changed').ok).toBe(true);
    expect(noteIn(guest, 'theirs')).toBe('Changed');
});

test('a call through forProject leaves a node of another project alone', () => {
    const api = loaded();

    expect(api.forProject({ id: 'guest' }).canvas.writeNote({ id: 'own' }, 'Changed')).toMatchObject({ ok: false, error: { code: 'not-found' } });
    expect(noteIn({ canvases: windowCanvases }, 'own')).not.toBe('Changed');
});

test('an action works in the project it was started in, and writes nowhere without naming it once another came to the front', async () => {
    const api = loaded();
    const waited = Promise.withResolvers<void>();
    const answers: unknown[] = [];

    api.defineAction({
        id: 'save',
        title: 'Save',
        run: async (context: { project: { id: string } }) => {
            answers.push(await api.files.write('first.md', 'Hi'));
            await waited.promise;
            answers.push(await api.files.write('second.md', 'Hi'));
            answers.push(await api.forProject(context.project).files.write('third.md', 'Hi'));
        }
    });

    const entry = useContributions.getState().slotEntries.find((each) => each.id === 'acme.probe/save');
    const run = entry!.run!({ project: { id: 'guest', name: 'Guest', folder: '/work/guest' } });

    waited.resolve();
    await run;

    expect(answers).toMatchObject([{ ok: true }, { ok: false, error: { code: 'unavailable' } }, { ok: true }]);
    expect(written()).toEqual(['/work/guest/first.md', '/work/guest/third.md']);
});

test('forProject answers unavailable once its project left the window', async () => {
    const api = loaded();
    const theirs = api.forProject({ id: 'guest' });

    removeGuest(guest);

    expect(await theirs.files.write('notes.md', 'Hi')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(written()).toEqual([]);
});

test('an extension at work in the project in front alone needs to name none', async () => {
    const api = loaded();

    expect(await api.files.write('notes.md', 'Hi')).toEqual({ ok: true, value: undefined });
    expect(written()).toEqual(['/work/home/notes.md']);
});
