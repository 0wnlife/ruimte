import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ExtensionManifest } from '@ruimte/contracts';
import { createElement, useEffect, type ComponentType } from 'react';
import { clientApiFor, type LoadedExtension } from '@/extensions/host/client-api';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { windowCanvases } from '@/state/canvas';
import { defaultDocumentStore } from '@/state/document';
import { useContributions } from '@/state/extension-registry';
import { addGuest, bringToFront, ProjectStoresContext, removeGuest } from '@/state/front';
import { placesOnPage } from '@/state/places';
import { defaultProjectStore } from '@/state/project';
import { createWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { mount, type Mounted } from '../../../testing/dom';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { canvasOf, noteNode, projectDocument, projectSummary } from '../../../testing/project-fixtures';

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
        permissions: { 'files.write': 'Writes notes', 'canvas.write': 'Changes nodes' }
    };
    const extension: LoadedExtension = { manifest, base: '/', disposers: [] };

    return clientApiFor(extension, registerExtension(extension));
}

/* Draws `Body` as a node of the extension on the canvas of the guest. */
async function drawInGuest(api: Api, Body: ComponentType): Promise<void> {
    api.defineNode({ id: 'probe', title: 'Probe', component: async () => ({ default: Body }) });

    const node = useContributions.getState().extensionNodes.find((each) => each.id === 'acme.probe/probe');

    mounted = mount();
    await mounted.render(<ProjectStoresContext value={guest}>{createElement(node!.component, { nodeId: 'theirs' })}</ProjectStoresContext>);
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
