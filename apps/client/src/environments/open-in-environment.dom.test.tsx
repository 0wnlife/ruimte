import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { EnvironmentStatus, ProjectDocument, ProjectSummary } from '@ruimte/contracts';
import { act } from 'react';
import { forgetCachedList } from '@/clients/project/list';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { useProjectList } from '@/state/project-list';
import { TransportError } from '@/transport-api/transport';
import { dropMachine, showStart } from '@/workspace/connections';
import { useWindow } from '@/workspace/window';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { buttonWithText, everything, installDesktop, removeDesktop, typeInto } from '../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../testing/fake-machine';
import { machineBridge } from '../../testing/machine-bridge';

const LOCATION = { environment: 'containers/box', instance: 'c1' };

const SUMMARY: ProjectSummary = {
    projectId: 'project-inside',
    name: 'Atlas',
    color: '#000',
    folder: '/workspaces/atlas',
    lastOpenedAt: 1,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen',
    location: { ...LOCATION, title: 'atlas-dev' }
};

let machine: FakeMachine;
let release: () => void;
let page: Mounted;
let running: boolean;

function radio(text: string): HTMLElement | null {
    return [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((element) => element.textContent?.includes(text)) ?? null;
}

function folderButton(name: string): HTMLButtonElement | null {
    const list = document.querySelector('[aria-label="Folders inside"]');
    return list === null ? null : buttonWithText(name, list);
}

function statusOf(): EnvironmentStatus {
    return { projectId: SUMMARY.projectId, environment: LOCATION.environment, state: running ? 'running' : 'stopped', ready: running, location: LOCATION };
}

beforeEach(async () => {
    installDesktop({ machine: machineBridge('local') });
    useWindow.getState().setBooting(false);
    running = false;
    machine = new FakeMachine();
    machine.answer('environment.list', () => ({
        environments: [
            { id: 'containers/box', title: 'Containers', description: 'Containers on this machine.', instances: true },
            { id: 'remote/ssh', title: 'Remote host', description: 'Mounted folders only.', instances: false }
        ],
        fitting: []
    }));
    machine.answer('environment.instances', () => ({ instances: [{ id: 'c1', title: 'atlas-dev', detail: 'node:22' }] }));
    machine.answer('environment.status', () => statusOf());
    machine.answer('environment.control', () => {
        running = true;
        return { ...statusOf(), state: 'starting' as const, ready: false };
    });
    machine.answer('environment.browse', ({ path }) => {
        if (!running) {
            throw new TransportError('environment-not-ready', 'The instance is stopped');
        }
        return path === '/workspaces'
            ? { path: '/workspaces', parent: '/', folders: [{ name: 'atlas', path: '/workspaces/atlas' }], truncated: false }
            : path === '/workspaces/atlas'
              ? { path: '/workspaces/atlas', parent: '/workspaces', folders: [], truncated: false }
              : { path: '/root', parent: '/', folders: [{ name: 'workspaces', path: '/workspaces' }], truncated: false };
    });
    machine.answer('project.register', () => ({ summary: { ...SUMMARY, available: false, closedAt: 1 } }));
    machine.answer('project.open', () => ({
        summary: SUMMARY,
        document: { version: 3, rev: 1, name: 'Atlas', color: '#000', views: [] } as unknown as ProjectDocument,
        local: { activeViewId: null, views: {} }
    }));
    release = connectFakeMachine(machine);
    page = mount();
    await page.renderApp();
});

afterEach(async () => {
    await act(async () => showStart());
    await page.unmount();
    dropMachine(LOCAL_ENDPOINT_ID);
    release();
    useProjectList.getState().setProjects(LOCAL_ENDPOINT_ID, []);
    forgetCachedList(LOCAL_ENDPOINT_ID);
    removeDesktop();
});

async function pickTheInstance(): Promise<void> {
    await until(() => everything().includes('Open in environment'));
    const tile = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Open in environment')) ?? null;
    await clickOn(tile);

    // Only the environment that lists instances is offered, so there is no choice to make.
    await until(() => radio('atlas-dev') !== null);
    expect(everything()).not.toContain('Remote host');
    await clickOn(radio('atlas-dev'));
}

function pathInput(): HTMLInputElement | null {
    return document.querySelector<HTMLInputElement>('input[aria-label="Path inside"]');
}

test('a folder picked inside a running instance opens with its location on the wire', async () => {
    running = true;
    await pickTheInstance();

    await until(() => folderButton('workspaces') !== null);
    expect(machine.requests('environment.browse')[0]).toEqual({ ...LOCATION, path: '' });
    await clickOn(folderButton('workspaces'));
    await until(() => folderButton('atlas') !== null);
    await clickOn(folderButton('atlas'));
    await until(() => everything().includes('No folders here'));
    expect(pathInput()?.value).toBe('/workspaces/atlas');

    await clickOn(buttonWithText('Open'));
    await until(() => machine.requests('project.open').length === 1);
    expect(machine.requests('project.open')[0]).toEqual({
        folder: '/workspaces/atlas',
        createFolder: false,
        location: { ...LOCATION, title: 'atlas-dev' }
    });
    expect(machine.requests('environment.control')).toEqual([]);
});

test('a typed folder inside a stopped instance is registered, started by its project and opened by its id', async () => {
    await pickTheInstance();

    await until(() => buttonWithText('Start and open') !== null);
    expect(everything()).toContain('This instance is not running.');
    expect(folderButton('workspaces')).toBeNull();
    expect(pathInput()?.value).toBe('/workspaces/atlas-dev');
    await typeInto(pathInput()!, '/workspaces/atlas');

    await clickOn(buttonWithText('Start and open'));
    await until(() => machine.requests('project.open').length === 1);
    expect(machine.requests('project.register')).toEqual([{ location: { ...LOCATION, title: 'atlas-dev' }, folder: '/workspaces/atlas' }]);
    expect(machine.requests('environment.control')).toEqual([{ projectId: SUMMARY.projectId, action: 'start' }]);
    expect(machine.requests('environment.status').every((payload) => payload.projectId === SUMMARY.projectId)).toBe(true);
    expect(machine.requests('project.open')[0]).toEqual({ projectId: SUMMARY.projectId });
});

test('a recent project inside an instance that is not running offers Start, then opens', async () => {
    machine.answer('project.list', () => ({ projects: [{ ...SUMMARY, available: false }] }));
    await act(async () => useProjectList.getState().setProjects(LOCAL_ENDPOINT_ID, [{ ...SUMMARY, available: false }]));
    await until(() => everything().includes('atlas-dev · not running'));

    await clickOn(buttonWithText('Start'));
    await until(() => machine.requests('project.open').length === 1);
    expect(machine.requests('environment.control')[0]).toEqual({ projectId: SUMMARY.projectId, action: 'start' });
    expect(machine.requests('project.open')[0]).toEqual({ projectId: SUMMARY.projectId });
});
