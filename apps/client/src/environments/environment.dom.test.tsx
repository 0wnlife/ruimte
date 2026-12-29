import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { EnvironmentStatus, RequestType } from '@ruimte/contracts';
import { REQUEST_SCHEMAS } from '@ruimte/contracts';
import { act } from 'react';
import { environmentDialog, manageEnvironmentDialog } from '@/environments/dialogs';
import { useEnvironments } from '@/environments/state';
import { useToasts } from '@/state/toasts';
import { useUi } from '@/state/ui';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { buttonWithText } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const PROJECT = 'project-atlas';
const CANVAS = { kind: 'canvas' as const, id: 'main', name: 'Main', nodes: [], edges: [], texts: [], layouts: [] };

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;
let status: EnvironmentStatus;

function field(): HTMLInputElement | null {
    return document.querySelector('input[role="combobox"]');
}

function labels(): string[] {
    return [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => row.textContent ?? '');
}

function option(text: string): HTMLElement | null {
    return [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((row) => row.textContent?.startsWith(text) === true) ?? null;
}

function radios(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
}

async function type(text: string): Promise<void> {
    await act(async () => {
        const input = field()!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    });
}

/* The palette searched for the environment's rows, as a person types it. */
async function searchPalette(): Promise<void> {
    await act(async () => useUi.getState().setPaletteOpen(true));
    await until(() => field() !== null);
    await type('Environment');
}

async function closePalette(): Promise<void> {
    await act(async () => useUi.getState().setPaletteOpen(false));
}

async function open(): Promise<void> {
    workspace = await openFakeWorkspace(machine, { views: [CANVAS] }, { activeViewId: CANVAS.id, views: {} });
    page = mount();
    await page.renderApp();
}

beforeEach(() => {
    localStorage.clear();
    machine = new FakeMachine();
    status = { projectId: PROJECT, environment: null, state: 'stopped', ready: false };
    machine.answer('environment.status', () => status);
    machine.answer('environment.list', () => ({
        environments: [
            { id: 'docker/container', title: 'Docker container', description: 'A container from an image.' },
            { id: 'devcontainer/main', title: 'Devcontainer', description: 'The devcontainer of the project.' }
        ],
        fitting: ['devcontainer/main']
    }));
    machine.answer('environment.bind', ({ environment }) => {
        status = { projectId: PROJECT, environment, state: 'stopped', ready: false };
        return status;
    });
    machine.answer('environment.control', ({ action }) => {
        status = { ...status, state: action === 'stop' ? 'stopping' : 'starting' };
        return status;
    });
    machine.answer('environment.manage', ({ action }) => {
        status = { ...status, state: action === 'remove' ? 'stopping' : 'starting' };
        return status;
    });
});

afterEach(async () => {
    await closePalette();
    // A dialog's state outlives the page, so one a test left open would stand over the next file's window.
    await act(async () => {
        environmentDialog.set(false);
        manageEnvironmentDialog.set(null);
    });
    await act(async () => useToasts.setState({ toasts: [] }));
    await page.unmount();
    workspace.close();
});

test('a project on the machine chooses an environment, the fitting one first, and may then start it', async () => {
    await open();
    await until(() => machine.requests('environment.status').length > 0);
    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Choose…')));
    // Not bound yet, so there is nothing to start.
    expect(labels().some((label) => label.startsWith('Environment: Start'))).toBe(false);

    await clickOn(option('Environment: Choose…'));
    await until(() => radios().length === 3);
    expect(radios().map((radio) => radio.textContent)).toEqual([
        'DevcontainerFits this project. The devcontainer of the project.',
        'Docker containerA container from an image.',
        'Run on this machineTerminals and agents start on the machine itself.'
    ]);
    expect(buttonWithText('Use')?.disabled).toBe(true);

    await clickOn(radios()[0]!);
    await until(() => buttonWithText('Use')?.disabled === false);
    await clickOn(buttonWithText('Use'));
    await until(() => machine.requests('environment.bind').length === 1);
    expect(machine.requests('environment.bind')[0]).toEqual({ projectId: PROJECT, environment: 'devcontainer/main' });
    await until(() => radios().length === 0);

    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Start')));
    expect(labels().some((label) => label.startsWith('Environment: Stop'))).toBe(false);
    await clickOn(option('Environment: Start'));
    await until(() => machine.requests('environment.control').length === 1);
    expect(machine.requests('environment.control')[0]).toEqual({ projectId: PROJECT, action: 'start' });
});

test('going back to the machine warns that git runs there again with the settings in the folder', async () => {
    status = { projectId: PROJECT, environment: 'docker/container', state: 'stopped', ready: false };
    await open();
    await until(() => machine.requests('environment.status').length > 0);
    await act(async () => environmentDialog.set(true));
    await until(() => radios().length === 3);
    expect(document.body.textContent).not.toContain('Git runs on this machine again');

    await clickOn(radios()[2]!);
    await until(() => document.body.textContent?.includes('Git runs on this machine again') === true);
    await clickOn(buttonWithText('Use'));
    await until(() => machine.requests('environment.bind').length === 1);
    expect(machine.requests('environment.bind')[0]).toEqual({ projectId: PROJECT, environment: null });
});

test('an environment that fails says why', async () => {
    status = { projectId: PROJECT, environment: 'docker/container', state: 'starting', ready: false };
    await open();
    await until(() => machine.requests('environment.status').length > 0);
    await act(async () =>
        machine.emit('environment.changed', {
            projectId: PROJECT,
            environment: 'docker/container',
            state: 'failed',
            ready: false,
            detail: 'The image would not build.'
        })
    );
    await until(() => useToasts.getState().toasts.length > 0);
    expect(useToasts.getState().toasts.map((toast) => [toast.title, toast.description])).toContainEqual([
        'The environment failed',
        'The image would not build.'
    ]);
});

test('a machine without environments is never asked and offers none', async () => {
    machine.answersOnly((Object.keys(REQUEST_SCHEMAS) as RequestType[]).filter((type) => !type.startsWith('environment.')));
    await open();
    // Every row the palette offers, before any word narrows them.
    await act(async () => useUi.getState().setPaletteOpen(true));
    await until(() => labels().length > 0);
    expect(labels().some((label) => label.startsWith('Environment:'))).toBe(false);
    expect(machine.sent.filter((request) => request.type.startsWith('environment.'))).toEqual([]);
});

test('a ready environment lists its agent CLIs, installs a missing one and says when the install failed', async () => {
    status = {
        projectId: PROJECT,
        environment: 'docker/container',
        state: 'running',
        ready: true,
        clis: [
            { kind: 'claude', title: 'Claude Code', installed: true, installable: true },
            { kind: 'codex', title: 'Codex', installed: false, installable: true },
            { kind: 'grok', title: 'Grok', installed: false, installable: false }
        ]
    };
    machine.answer('environment.install', ({ kind }) => {
        status = { ...status, install: { kind, state: 'installing' } };
        return status;
    });
    await open();
    await until(() => machine.requests('environment.status').length > 0);
    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Choose…')));
    await clickOn(option('Environment: Choose…'));
    await until(() => document.querySelector('section[aria-label="Agent CLIs inside"]') !== null);

    const rows = () => [...document.querySelectorAll('section[aria-label="Agent CLIs inside"] li')].map((row) => row.textContent);
    expect(rows()).toEqual(['Claude CodeInstalled', 'CodexInstall', 'GrokNot installed. Add it to the image.']);

    await clickOn(buttonWithText('Install'));
    await until(() => machine.requests('environment.install').length === 1);
    expect(machine.requests('environment.install')[0]).toEqual({ projectId: PROJECT, environment: 'docker/container', kind: 'codex' });
    await until(() => buttonWithText('Installing…')?.disabled === true);

    await act(async () => machine.emit('environment.changed', { ...status, install: { kind: 'codex', state: 'failed', detail: 'npm is not installed' } }));
    await until(() => useToasts.getState().toasts.length > 0);
    expect(useToasts.getState().toasts.map((toast) => [toast.title, toast.description])).toContainEqual([
        'Codex could not be installed',
        'npm is not installed'
    ]);
    await until(() => document.querySelector('section[aria-label="Agent CLIs inside"]')?.textContent?.includes('npm is not installed') === true);
});

test('a failed install that was there before is shown in the dialog and told by no toast', async () => {
    const clis = [{ kind: 'codex', title: 'Codex', installed: false, installable: true }];
    const base = { projectId: PROJECT, environment: 'docker/container', state: 'running' as const, ready: true, clis };
    status = { ...base, install: { kind: 'codex', state: 'failed', detail: 'npm is not installed' } };
    await open();
    await until(() => Object.keys(useEnvironments.getState().statuses).length === 1);
    await act(async () => environmentDialog.set(true));
    await until(
        () =>
            document.querySelector('section[aria-label="Agent CLIs inside"]')?.textContent?.includes('Codex could not be installed: npm is not installed') ===
            true
    );
    expect(useToasts.getState().toasts).toEqual([]);

    // Two that fail while this client looks on leave one toast, the last.
    for (const detail of ['no space left', 'no network']) {
        await act(async () => machine.emit('environment.changed', { ...base, install: { kind: 'codex', state: 'installing' } }));
        await act(async () => machine.emit('environment.changed', { ...base, install: { kind: 'codex', state: 'failed', detail } }));
    }
    expect(useToasts.getState().toasts.map((toast) => toast.description)).toEqual(['no network']);
});

test.each([
    { row: 'Environment: Rebuild…', action: 'rebuild' as const, confirm: 'Rebuild', copied: true },
    { row: 'Environment: Remove…', action: 'remove' as const, confirm: 'Remove', copied: true },
    { row: 'Environment: Remove…', action: 'remove' as const, confirm: 'Remove', copied: false }
])(
    '$action of an environment whose provider can asks first, and names the environment the person was asked about',
    async ({ row, action, confirm, copied }) => {
        status = { projectId: PROJECT, environment: 'docker/container', state: 'running', ready: true, ...(copied ? { accountsCopied: true } : {}) };
        machine.answer('environment.list', () => ({
            environments: [{ id: 'docker/container', title: 'Docker container', description: '', actions: ['rebuild' as const, 'remove' as const] }],
            fitting: []
        }));
        await open();
        await until(() => machine.requests('environment.list').length > 0);
        await searchPalette();
        await until(() => labels().some((label) => label.startsWith(row)));

        await clickOn(option(row));
        await until(() => buttonWithText(confirm) !== null);
        expect(document.body.textContent).toContain(`${confirm} Docker container?`);
        expect(document.body.textContent).toContain('The terminals and agents running inside end');
        expect(document.body.textContent?.includes('lose the conversations they keep inside')).toBe(copied);
        // Nothing goes before the person confirms.
        expect(machine.requests('environment.manage')).toEqual([]);

        // Bound to another by another client while the question stands: the answer is still about the first.
        await act(async () => machine.emit('environment.changed', { ...status, environment: 'devcontainer/main' }));
        await clickOn(buttonWithText(confirm));
        await until(() => machine.requests('environment.manage').length === 1);
        expect(machine.requests('environment.manage')[0]).toEqual({ projectId: PROJECT, environment: 'docker/container', action });
        await until(() => buttonWithText(confirm) === null);
    }
);

test('names the worktrees that exist only inside before a removal, as the machine reads them then', async () => {
    const inside = (name: string) => `/.ruimte-inside/0123456789ab/workspaces/app.worktrees/${name}`;
    status = { projectId: PROJECT, environment: 'docker/container', state: 'running', ready: true };
    machine.answer('environment.list', () => ({
        environments: [{ id: 'docker/container', title: 'Docker container', description: '', actions: ['remove' as const] }],
        fitting: []
    }));
    await open();
    await until(() => machine.requests('environment.list').length > 0);
    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Remove…')));

    // Made with git inside since the status this client has.
    status = { ...status, worktreesInside: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(inside) };
    await clickOn(option('Environment: Remove…'));
    await until(() => buttonWithText('Remove') !== null);

    expect(machine.requests('environment.status').at(-1)).toEqual({ projectId: PROJECT, worktrees: true });
    expect(document.body.textContent).toContain('exist only inside and go too: /workspaces/app.worktrees/a, /workspaces/app.worktrees/b');
    expect(document.body.textContent).toContain('/workspaces/app.worktrees/e and 2 more.');
    expect(document.body.textContent).not.toContain('.ruimte-inside');
});

test('says why instead of asking when the machine refuses a removal', async () => {
    status = { projectId: PROJECT, environment: 'docker/container', state: 'running', ready: true };
    machine.answer('environment.list', () => ({
        environments: [{ id: 'docker/container', title: 'Docker container', description: '', actions: ['remove' as const] }],
        fitting: []
    }));
    await open();
    await until(() => machine.requests('environment.list').length > 0);
    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Remove…')));

    status = { ...status, discardRefused: 'Work inside would be lost.' };
    await clickOn(option('Environment: Remove…'));
    await until(() => useToasts.getState().toasts.length > 0);

    expect(useToasts.getState().toasts.map(({ title, description }) => [title, description])).toEqual([
        ['The environment could not be removed.', 'Work inside would be lost.']
    ]);
    expect(buttonWithText('Remove')).toBeNull();
    expect(machine.requests('environment.manage')).toEqual([]);
});

test('a provider without a rebuild or removal offers neither', async () => {
    status = { projectId: PROJECT, environment: 'docker/container', state: 'running', ready: true };
    await open();
    await until(() => machine.requests('environment.list').length > 0);
    await searchPalette();
    await until(() => labels().some((label) => label.startsWith('Environment: Restart')));
    expect(labels().some((label) => label.startsWith('Environment: Rebuild') || label.startsWith('Environment: Remove'))).toBe(false);
});

test('what a machine said of its environments goes with the machine', async () => {
    status = { projectId: PROJECT, environment: 'docker/container', state: 'running', ready: true };
    await open();
    await until(() => Object.keys(useEnvironments.getState().statuses).length === 1);

    await act(async () => workspace.close());

    expect(useEnvironments.getState().statuses).toEqual({});
});
