import { afterEach, describe, expect, test } from 'bun:test';
import type { FsEntry } from '@ruimte/contracts';
import { act } from 'react';
import { useFilesRoot } from '@/state/files-root';
import { useUi } from '@/state/ui';
import { httpUrlFor } from '@/transport/machine-url';
import { mount, until, type Mounted } from '../../testing/dom';
import { menuItem } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';
import { emptyCanvas } from '../../testing/project-fixtures';

const FOLDER = '/workspaces/atlas';
const MAIN = emptyCanvas();
const LOCATION = { environment: 'box/containers', instance: 'atlas-dev', title: 'atlas-dev' };

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;

function entry(path: string, kind: FsEntry['kind']): FsEntry {
    return { name: path.slice(path.lastIndexOf('/') + 1), path, kind, size: kind === 'file' ? 0 : null, mtime: 0, hidden: false, ignored: false };
}

/* The tree draws its rows in a shadow root of its own. */
function row(path: string): HTMLElement | null {
    const host = page.host.querySelector('.adecore-file-tree-host');
    return (host?.shadowRoot ?? host)?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null;
}

async function open(location?: typeof LOCATION): Promise<void> {
    machine = new FakeMachine();
    machine.answer('fs.list', ({ path }) => ({
        path,
        entries: path === FOLDER ? [entry(`${FOLDER}/src`, 'directory'), entry(`${FOLDER}/README.md`, 'file')] : [],
        truncated: false
    }));
    workspace = await openFakeWorkspace(
        machine,
        { views: [MAIN] },
        { activeViewId: MAIN.id, views: {} },
        { folder: FOLDER, ...(location === undefined ? {} : { location }) }
    );
    page = mount();
    await page.renderApp();
    await act(async () => useUi.getState().setPanel({ open: true, kind: 'files' }));
    await until(() => row('README.md') !== null);
}

/* A right click on a row, which the page's DOM does not carry out of the tree's shadow root, so its path rides along as a browser's would. */
async function menuOn(path: string): Promise<void> {
    const host = page.host.querySelector<HTMLElement>('.adecore-file-tree-host')!;
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 2 });
    const through = event.composedPath.bind(event);
    Object.defineProperty(event, 'composedPath', { value: () => [row(path), ...through()] });
    await act(async () => {
        host.dispatchEvent(event);
    });
    await until(() => menuItem('Rename…') !== null);
}

afterEach(async () => {
    await act(async () => useUi.getState().setPanel({ open: false, kind: 'files' }));
    await page.unmount();
    workspace.close();
    useFilesRoot.setState({ picked: {} });
});

describe('the files panel of a project inside an environment', () => {
    test('lists through the machine with the project id, and offers nothing of the machine’s own disk', async () => {
        await open(LOCATION);
        const listed = machine.requests('fs.list').filter((payload) => payload.path === FOLDER);
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.every((payload) => payload.projectId === 'project-atlas')).toBe(true);
        expect(machine.requests('git.repos').every((payload) => payload.projectId === 'project-atlas')).toBe(true);

        await menuOn('src/');
        expect(menuItem('Rename…')).not.toBeNull();
        expect([...document.body.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.includes('Reveal in'))).toBe(false);

        // A file's bytes come from inside it too.
        const url = httpUrlFor('fake-machine', { kind: 'file', path: `${FOLDER}/logo.png`, mtime: 1, size: 2 });
        expect(new URL(url!).searchParams.get('projectId')).toBe('project-atlas');
    });

    test('a project on the machine sends what it always sent and still reveals a folder', async () => {
        await open();
        const listed = machine.requests('fs.list').filter((payload) => payload.path === FOLDER);
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.some((payload) => 'projectId' in payload)).toBe(false);

        await menuOn('src/');
        expect([...document.body.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.includes('Reveal in'))).toBe(true);
    });
});
