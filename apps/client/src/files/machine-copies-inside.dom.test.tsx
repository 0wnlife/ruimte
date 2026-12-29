import { afterEach, describe, expect, test } from 'bun:test';
import type { FsEntry } from '@ruimte/contracts';
import { act } from 'react';
import { useFilesRoot } from '@/state/files-root';
import { useUi } from '@/state/ui';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { installDesktop, menuItem, removeDesktop } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';
import { emptyCanvas } from '../../testing/project-fixtures';

const FOLDER = '/workspaces/atlas';
const MAIN = emptyCanvas();
const LOCATION = { environment: 'box/containers', instance: 'atlas-dev', title: 'atlas-dev' };
const COPY = '/tmp/ruimte-inside-1/README.md';

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;
let copied: string[][];

function entry(path: string, kind: FsEntry['kind']): FsEntry {
    return { name: path.slice(path.lastIndexOf('/') + 1), path, kind, size: kind === 'file' ? 0 : null, mtime: 0, hidden: false, ignored: false };
}

/* The tree draws its rows in a shadow root of its own. */
function row(path: string): HTMLElement | null {
    const host = page.host.querySelector('.adecore-file-tree-host');
    return (host?.shadowRoot ?? host)?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null;
}

async function open(location?: typeof LOCATION): Promise<void> {
    copied = [];
    installDesktop({
        copyFiles: async (paths: string[]) => {
            copied.push(paths);
            return true;
        }
    });
    machine = new FakeMachine();
    machine.answer('fs.list', ({ path }) => ({
        path,
        entries: path === FOLDER ? [entry(`${FOLDER}/src`, 'directory'), entry(`${FOLDER}/README.md`, 'file')] : [],
        truncated: false
    }));
    machine.answer('fs.reveal', (payload) => (payload.projectId === undefined ? {} : { copy: COPY }));
    workspace = await openFakeWorkspace(
        machine,
        { views: [MAIN] },
        { activeViewId: MAIN.id, views: {} },
        { folder: FOLDER, ...(location === undefined ? {} : { location }) },
        { thisMachine: true }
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
    removeDesktop();
    useFilesRoot.setState({ picked: {} });
});

describe('a file of a project inside an environment, where the machine needs a file of its own', () => {
    test('reveals a copy in the file manager, the request naming the project', async () => {
        await open(LOCATION);
        await menuOn('README.md');
        await clickOn(menuItem('Reveal a copy in'));

        await until(() => machine.requests('fs.reveal').length > 0);
        expect(machine.requests('fs.reveal')).toEqual([{ path: `${FOLDER}/README.md`, projectId: 'project-atlas' }]);
    });

    test('puts the copy the machine made on the clipboard', async () => {
        await open(LOCATION);
        await menuOn('README.md');
        await clickOn(document.querySelector('[role="menuitem"][aria-label="More ways to copy"]'));
        await until(() => [...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.trim() === 'Copy'));
        await clickOn([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Copy')!);

        await until(() => copied.length > 0);
        expect(machine.requests('fs.reveal')).toEqual([{ path: `${FOLDER}/README.md`, copyOnly: true, projectId: 'project-atlas' }]);
        expect(copied).toEqual([[COPY]]);
    });
});

test('a file of a project on the machine goes to the clipboard as itself, with nothing copied out', async () => {
    await open();
    await menuOn('README.md');
    expect(menuItem('Reveal a copy in')).toBeNull();
    await clickOn(document.querySelector('[role="menuitem"][aria-label="More ways to copy"]'));
    await until(() => [...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent?.trim() === 'Copy'));
    await clickOn([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Copy')!);

    await until(() => copied.length > 0);
    expect(machine.requests('fs.reveal')).toEqual([]);
    expect(copied).toEqual([[`${FOLDER}/README.md`]]);
});
