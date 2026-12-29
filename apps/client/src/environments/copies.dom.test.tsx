import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { EnvironmentCopies, EnvironmentCopy, EnvironmentStatus } from '@ruimte/contracts';
import { act } from 'react';
import { CopiesSection } from '@/environments/CopiesSection';
import { copiesDialog, environmentDialog } from '@/environments/dialogs';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { button, buttonWithText, everything, installDesktop, removeDesktop, switchNamed, typeInto } from '../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const PROJECT = 'project-atlas';
const CANVAS = { kind: 'canvas' as const, id: 'main', name: 'Main', nodes: [], edges: [], texts: [], layouts: [] };
const HOME = '/Users/ada';

function home(id: string, group: string, path: string, on: boolean, more: Partial<EnvironmentCopy> = {}): EnvironmentCopy {
    return { id, kind: 'home', group, on, paths: [{ path: `${HOME}/${path}`, there: true }], ...more };
}

let machine: FakeMachine;
let page: Mounted;
let items: EnvironmentCopy[];
let close: () => void;

/* Answers a change as the machine does: with the whole list as it is afterwards. */
function changed(next: EnvironmentCopy[]): EnvironmentCopies {
    items = next;

    return { items };
}

beforeEach(() => {
    localStorage.clear();
    items = [
        { id: 'accounts', kind: 'accounts', on: true, paths: [] },
        { id: 'account:1', kind: 'account', title: 'Claude Code', on: true, paths: [{ path: `${HOME}/.claude`, there: true }] },
        home('git', 'usual', '.gitconfig', true, {
            notes: [
                { code: 'helper', detail: 'osxkeychain' },
                { code: 'written', detail: `${HOME}/dotfiles` },
                { code: 'from-a-newer-machine', detail: 'x' }
            ]
        }),
        home('ssh', 'usual', '.ssh', true),
        home('npm', 'tools', '.npmrc', false),
        { ...home('zsh', 'shell', '.zshrc', false), paths: [{ path: `${HOME}/.zshrc`, there: false }] },
        home('aws', 'cloud', '.aws', false, { notes: [{ code: 'through', detail: `${HOME}/.aws/config` }] })
    ];
    machine = new FakeMachine();
    machine.answer('environment.copies', () => ({ items }));
    machine.answer('environment.setCopy', ({ id, on }) => changed(items.map((item) => (item.id === id ? { ...item, on } : item))));
    machine.answer('environment.removeCopy', ({ id }) => changed(items.filter((item) => item.id !== id)));
    installDesktop();
    page = mount();
    close = () => undefined;
});

afterEach(async () => {
    // A dialog's state outlives the page, so one a test left open would stand over the next file's window.
    await act(async () => {
        environmentDialog.set(false);
        copiesDialog.set(null);
    });
    await page.unmount();
    close();
    removeDesktop();
});

async function openSection(): Promise<void> {
    close = connectFakeMachine(machine);
    await page.render(<CopiesSection />);
    await until(() => machine.requests('environment.copies').length > 0 && switchNamed('Git') !== null);
}

test('the settings list what is copied with what to know before turning it on', async () => {
    await openSection();

    expect(machine.requests('environment.copies')).toEqual([{ projectId: null }]);
    expect(switchNamed('Git')?.getAttribute('aria-checked')).toBe('true');
    expect(switchNamed('npm')?.getAttribute('aria-checked')).toBe('false');
    expect(switchNamed(`Claude Code, ${HOME}/.claude`)?.getAttribute('aria-checked')).toBe('true');
    expect(everything()).toContain('Everything that runs in the environment can read your private keys.');
    expect(everything()).toContain('they often reach production');
    expect(everything()).toContain('Git asks osxkeychain for its sign-in.');
    expect(everything()).toContain(`Not copied: the path goes through ${HOME}/dotfiles, which an environment can change.`);
    // Said while the item is off, since part of it goes inside all the same.
    expect(everything()).toContain(`${HOME}/.aws/config is part of this and on your own list, so that is still copied.`);
    expect(everything()).not.toContain('from-a-newer-machine');
    expect(everything()).toContain('Not on this computer.');

    await clickOn(switchNamed('AWS'));
    await until(() => switchNamed('AWS')?.getAttribute('aria-checked') === 'true');
    expect(machine.requests('environment.setCopy')).toEqual([{ projectId: null, id: 'aws', on: true }]);
});

test('a file of the person’s own is added and removed, and a refusal says why and keeps what was typed', async () => {
    await openSection();
    const field = (): HTMLInputElement => document.querySelector<HTMLInputElement>('input[aria-label="File or folder to copy"]')!;

    machine.answer('environment.addCopy', () => Promise.reject(new Error('/etc is not in your home folder')));
    await typeInto(field(), '/etc');
    await clickOn(buttonWithText('Add'));
    await until(() => everything().includes('/etc is not in your home folder'));
    expect(field().value).toBe('/etc');

    machine.answer('environment.addCopy', () =>
        changed([...items, { id: 'own:notes', kind: 'own', on: true, removable: true, paths: [{ path: `${HOME}/notes`, there: true }] }])
    );
    await typeInto(field(), '~/notes');
    await clickOn(buttonWithText('Add'));
    await until(() => switchNamed(`${HOME}/notes`) !== null);
    expect(machine.requests('environment.addCopy').at(-1)).toEqual({ projectId: null, path: '~/notes' });
    expect(field().value).toBe('');
    expect(everything()).not.toContain('/etc is not in your home folder');

    await clickOn(button(`Remove ${HOME}/notes from the list`));
    await until(() => switchNamed(`${HOME}/notes`) === null);
    expect(machine.requests('environment.removeCopy')).toEqual([{ projectId: null, id: 'own:notes' }]);
});

test('a list the machine cannot read says so and offers nothing to change', async () => {
    machine.answer('environment.copies', () => ({ items, unreadable: 'The list cannot be read, so nothing is copied' }));
    close = connectFakeMachine(machine);
    await page.render(<CopiesSection />);

    await until(() => everything().includes('The list cannot be read, so nothing is copied'));
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(0);
});

test('a browser, which reaches the machine as a client elsewhere does, is shown and asked nothing', async () => {
    removeDesktop();
    close = connectFakeMachine(machine);
    await page.render(<CopiesSection />);

    expect(everything()).not.toContain('Copied into environments');
    expect(machine.requests('environment.copies')).toEqual([]);
});

test('a project leaves out and adds for itself from its environment dialog, which says what the environment supports', async () => {
    const status: EnvironmentStatus = { projectId: PROJECT, environment: 'docker/container', state: 'stopped', ready: false };
    items = items.map((item) => ({ ...item, machine: item.on }));
    machine.answer('environment.status', () => status);
    machine.answer('environment.list', () => ({ environments: [{ id: 'docker/container', title: 'Docker container', description: '' }], fitting: [] }));
    const workspace: FakeWorkspace = await openFakeWorkspace(machine, { views: [CANVAS] }, { activeViewId: CANVAS.id, views: {} }, {}, { thisMachine: true });
    close = () => workspace.close();
    await page.renderApp();
    await act(async () => environmentDialog.set(true));
    await until(() => buttonWithText('What is copied inside…') !== null);

    await clickOn(buttonWithText('What is copied inside…'));
    await until(() => switchNamed('SSH') !== null);
    expect(machine.requests('environment.copies')).toEqual([{ projectId: PROJECT }]);
    expect(everything()).toContain('Docker container copies only the agent accounts.');
    expect(everything()).not.toContain('Left out for this project.');

    await clickOn(switchNamed('SSH'));
    await until(() => everything().includes('Left out for this project.'));
    await clickOn(switchNamed('AWS'));
    await until(() => everything().includes('Only for this project.'));
    expect(machine.requests('environment.setCopy')).toEqual([
        { projectId: PROJECT, id: 'ssh', on: false },
        { projectId: PROJECT, id: 'aws', on: true }
    ]);
});
