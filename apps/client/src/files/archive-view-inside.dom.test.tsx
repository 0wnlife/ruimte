import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ArchiveListResult } from '@ruimte/contracts';
import { act } from 'react';
import { useFiles } from '@/state/files';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';
import { emptyCanvas } from '../../testing/project-fixtures';

const FOLDER = '/workspaces/atlas';
const ARCHIVE = `${FOLDER}/site.zip`;
const MAIN = emptyCanvas();
const LOCATION = { environment: 'box/containers', instance: 'atlas-dev', title: 'atlas-dev' };
const README = '# Read me\n';

const LISTING: ArchiveListResult = {
    format: 'zip',
    entries: [
        { path: 'docs', kind: 'directory', size: 0, readable: true },
        { path: 'docs/readme.md', kind: 'file', size: README.length, compressedSize: 9, readable: true }
    ],
    truncated: false,
    unsafe: 0
};

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;

/* The tree draws its rows in a shadow root of its own. */
function row(path: string): HTMLElement | null {
    const host = page.host.querySelector('.adecore-file-tree-host');
    return (host?.shadowRoot ?? host)?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null;
}

beforeEach(async () => {
    machine = new FakeMachine();
    machine.answer('fs.read', () => ({ kind: 'binary' as const, mime: 'application/zip', size: 120, mtime: 7 }));
    machine.answer('archive.list', () => LISTING);
    machine.answer('bytes.read', (payload) => ({
        mime: 'text/plain; charset=utf-8',
        size: README.length,
        version: '7-120',
        offset: payload.offset,
        data: Buffer.from(README.slice(payload.offset, payload.offset + payload.length)).toString('base64'),
        language: 'markdown'
    }));
    machine.answer('fs.list', ({ path }) => ({ path, entries: [], truncated: false }));
    workspace = await openFakeWorkspace(machine, { views: [MAIN] }, { activeViewId: MAIN.id, views: {} }, { folder: FOLDER, location: LOCATION });
    page = mount();
    await page.renderApp();
    await act(async () => useFiles.getState().open(ARCHIVE, 10));
});

afterEach(async () => {
    await page.unmount();
    workspace.close();
});

describe('an archive of a project inside an environment', () => {
    test('lists and previews it inside, with the project id', async () => {
        await until(() => machine.requests('archive.list').length > 0);
        expect(machine.requests('archive.list')).toEqual([{ path: ARCHIVE, projectId: 'project-atlas' }]);
        await until(() => row('docs/readme.md') !== null);
        await clickOn(row('docs/readme.md'));
        await until(() => machine.requests('bytes.read').length > 0);
        expect(machine.requests('bytes.read')[0]!.resource).toEqual({ kind: 'file', path: ARCHIVE, entry: 'docs/readme.md', projectId: 'project-atlas' });
        await until(() => page.host.textContent?.includes('# Read me') === true);
    });
});
