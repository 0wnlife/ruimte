import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { REQUEST_SCHEMAS, type GitRepo, type ProjectCanvasView, type ProjectNode, type RequestType, type WorktreeSet } from '@ruimte/contracts';
import { act } from 'react';
import { useFiles } from '@/state/files';
import { useUi } from '@/state/ui';
import { defaultWorkspaceStores } from '@/state/workspace';
import { windowWorkspace } from '@/workspace/window';
import { newWorktreeChatDialog, worktreeBindDialog, worktreeSetMergeDialog, worktreeSetRemovalDialog } from '@/worktrees/dialogs';
import { frameOf, menuItem, openCanvasPage, openContextMenu, savedNodes, type CanvasPage } from '../../testing/canvas-page';
import { clickOn, openSubmenu, until } from '../../testing/dom';
import { buttonWithText, dialog } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { fakeProvider } from '../../testing/fake-provider';

const FOLDER = '/work/atlas';
const ROOT: GitRepo = { path: FOLDER, label: 'atlas', kind: 'root' };
const API: GitRepo = { path: `${FOLDER}/api`, label: 'api', kind: 'nested' };
const WEB: GitRepo = { path: `${FOLDER}/web`, label: 'web', kind: 'nested' };
const SET_PATH = '/worktrees/try/atlas';

const GROUP = { id: 'team', kind: 'group', title: 'Team', x: 0, y: 0, w: 900, h: 700 } as ProjectNode;
const MAIN: ProjectCanvasView = { kind: 'canvas', id: 'main', name: 'Main', nodes: [GROUP], texts: [], edges: [], layouts: [] };

let machine: FakeMachine;
let canvas: CanvasPage | null = null;
let sets: WorktreeSet[];
let truncated: boolean;

function setOn(branch: string): WorktreeSet {
    return { path: SET_PATH, branch, members: [{ label: 'api', main: API.path, path: `${SET_PATH}/api` }], skipped: [] };
}

function scopeOption(label: string): HTMLElement | null {
    return [...(dialog()?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])].find((option) => option.textContent === label) ?? null;
}

function text(): string {
    return dialog()?.textContent ?? '';
}

async function typeBranch(branch: string): Promise<void> {
    const input = dialog()!.querySelector('input')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, branch);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function open(repos: GitRepo[], node: ProjectNode = GROUP, inside: ProjectNode[] = []): Promise<CanvasPage> {
    machine.answer('git.repos', () => ({ repos, truncated }));
    canvas = await openCanvasPage(machine, [{ ...MAIN, nodes: [node, ...inside] }], node.id);

    return canvas;
}

async function openChatDialog(repos: GitRepo[]): Promise<void> {
    await open(repos);
    await act(async () => newWorktreeChatDialog.set(true));
    await until(() => dialog() !== null);
}

async function startReady(): Promise<void> {
    await until(() => buttonWithText('Start', dialog()!)?.disabled === false);
}

function chatIn(cwd: string): boolean {
    return machine.chatsMade().some((chat) => chat.cwd === cwd);
}

beforeEach(() => {
    localStorage.clear();
    sets = [];
    truncated = false;
    machine = new FakeMachine();
    machine.answer('provider.list', () => ({
        providers: [
            fakeProvider('claude', 'Claude Code', {
                models: [{ slug: 'opus', name: 'Opus', legacy: false, isDefault: true, options: [] }],
                defaultModel: 'opus',
                capabilities: { chat: true, terminal: true } as never
            })
        ]
    }));
    machine.answer('git.refs', ({ cwd }) => ({
        refs: cwd === WEB.path ? [{ name: 'only-in-web', kind: 'local' as const, current: false, isDefault: false, at: 0 }] : [],
        current: 'main',
        stashes: []
    }));
    machine.answer('git.ref-commit', () => ({ commit: 'abcdef1234', subject: 'Start' }));
    machine.answer('git.worktree-list', () => ({ worktrees: [] }));
    machine.answer('git.worktreeSets', () => ({ sets }));
    machine.answer('git.worktree-add', ({ branch }) => ({ worktree: { path: '/worktrees/alone', branch }, created: true }));
    machine.answer('git.worktreeSetAdd', ({ branch }) => ({ set: setOn(branch), created: true }));
    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
});

afterEach(async () => {
    await act(async () => {
        newWorktreeChatDialog.set(false);
        worktreeBindDialog.set(null);
        worktreeSetMergeDialog.set(null);
        worktreeSetRemovalDialog.set(null);
    });
    await canvas?.close();
    canvas = null;
});

describe('a new chat in a worktree of several repositories', () => {
    test('of a folder without a repository of its own starts in one folder with all of them', async () => {
        await openChatDialog([API, WEB]);
        await startReady();

        expect(text()).toContain('Each repository starts at its own HEAD.');
        expect(text()).not.toContain('Start from');
        expect(dialog()!.querySelector('[role="radio"]')).toBeNull();

        await typeBranch('try');
        await clickOn(buttonWithText('Start', dialog()!));
        await until(() => chatIn(SET_PATH));

        expect(machine.requests('git.worktreeSetAdd')).toEqual([{ folder: FOLDER, projectId: 'project-atlas', branch: 'try' }]);
        expect(machine.requests('git.worktree-add')).toEqual([]);
    });

    test('of a folder that is a repository itself stays on that one, with what it starts from, until a person picks all', async () => {
        await openChatDialog([ROOT, API]);
        await until(() => scopeOption('All 2 repositories') !== null);
        await startReady();

        expect(scopeOption('Only atlas')?.getAttribute('aria-checked')).toBe('true');
        expect(text()).toContain('Start from');

        await clickOn(scopeOption('All 2 repositories'));
        await startReady();

        expect(text()).not.toContain('Start from');

        await clickOn(scopeOption('Only atlas'));
        await startReady();
        await typeBranch('try');
        await clickOn(buttonWithText('Start', dialog()!));
        await until(() => chatIn('/worktrees/alone'));

        expect(machine.requests('git.worktree-add')).toEqual([{ repo: FOLDER, projectId: 'project-atlas', branch: 'try', base: 'main' }]);
        expect(machine.requests('git.worktreeSetAdd')).toEqual([]);
    });

    test('refuses a branch one of the repositories has, and opens the set a branch already has', async () => {
        sets = [{ ...setOn('standing'), port: 4310 }];
        await openChatDialog([API, WEB]);
        await startReady();

        await typeBranch('only-in-web');
        await until(() => buttonWithText('Start', dialog()!)?.disabled === true);

        await typeBranch('standing');
        await startReady();

        expect(text()).toContain('This branch already has a worktree. The chat opens in it.');
        expect(text()).toContain('4310');
    });

    test('names a repository the worktree was made without before the chat starts', async () => {
        machine.answer('git.worktreeSetAdd', ({ branch }) => ({ set: { ...setOn(branch), skipped: ['web'] }, created: true }));
        await openChatDialog([API, WEB]);
        await startReady();
        await typeBranch('try');
        await clickOn(buttonWithText('Start', dialog()!));
        await until(() => text().includes('web is not in this worktree'));

        expect(chatIn(SET_PATH)).toBe(false);

        await clickOn(buttonWithText('Start anyway', dialog()!));
        await until(() => chatIn(SET_PATH));
    });

    test('says that a folder holds too many repositories instead of offering them all', async () => {
        truncated = true;
        await openChatDialog([API, WEB]);
        await until(() => text().includes('This folder holds too many repositories'));

        expect(buttonWithText('Start', dialog()!)?.disabled).toBe(true);
    });

    test('offers no choice for one repository, or on a machine that makes no set for a person', async () => {
        await openChatDialog([ROOT]);
        await startReady();
        expect(dialog()!.querySelector('[role="radio"]')).toBeNull();
        await act(async () => newWorktreeChatDialog.set(false));
        await canvas!.close();

        machine.answersOnly((Object.keys(REQUEST_SCHEMAS) as RequestType[]).filter((type) => type !== 'git.worktreeSetAdd'));
        await openChatDialog([API, WEB]);
        await until(() => text().includes('Ask a chat to start an agent in a worktree'));
        expect(buttonWithText('Start', dialog()!)?.disabled).toBe(true);
    });
});

describe('a group', () => {
    test('is bound to a set of all repositories when a person picks that', async () => {
        await open([ROOT, API]);
        await act(async () => worktreeBindDialog.set(GROUP.id));
        await until(() => scopeOption('All 2 repositories') !== null);
        await clickOn(scopeOption('All 2 repositories'));
        await clickOn(buttonWithText('Bind', dialog()!));
        await until(() => dialog() === null);
        await act(async () => windowWorkspace()!.connection.projects.flush());

        expect(savedNodes(machine).find((node) => node.id === GROUP.id)).toMatchObject({ worktree: { path: SET_PATH, branch: 'team' } });
        expect(machine.requests('git.worktree-add')).toEqual([]);
    });

    test('is bound with a word about a repository the worktree was made without', async () => {
        machine.answer('git.worktreeSetAdd', ({ branch }) => ({ set: { ...setOn(branch), skipped: ['web'] }, created: true }));
        await open([API, WEB]);
        await act(async () => worktreeBindDialog.set(GROUP.id));
        await until(() => text().includes('Each repository starts at its own HEAD.'));
        await clickOn(buttonWithText('Bind', dialog()!));
        await until(() => dialog() === null);

        expect(document.body.textContent).toContain('web is not in this worktree');
    });

    test('is bound to the repository of the folder by default', async () => {
        await open([ROOT, API]);
        await act(async () => worktreeBindDialog.set(GROUP.id));
        await until(() => scopeOption('All 2 repositories') !== null);
        await clickOn(buttonWithText('Bind', dialog()!));
        await until(() => machine.requests('git.worktree-add').length === 1);

        expect(machine.requests('git.worktreeSetAdd')).toEqual([]);
    });

    test('bound to a set merges and removes it as a whole', async () => {
        sets = [setOn('team')];
        // The worktree of the folder's own repository stands at the folder of the set, where it is the only one git lists.
        machine.answer('git.worktree-list', () => ({ worktrees: [{ path: SET_PATH, branch: 'team' }] }));
        const page = await open([ROOT, API], { ...GROUP, worktree: { path: SET_PATH, branch: 'team' } } as ProjectNode);

        await openContextMenu(frameOf(page, GROUP.id));
        await until(() => menuItem('Worktree') !== null);
        await openSubmenu('Worktree');
        await clickOn(menuItem('Remove worktree…'));

        expect(worktreeSetRemovalDialog.get()).toEqual({ place: defaultWorkspaceStores, folder: FOLDER, path: SET_PATH });
    });

    test('without a worktree of its own offers the set its chats work in as a whole, beside their plain worktrees', async () => {
        const both = setOn('both');
        sets = [{ ...both, members: [{ label: 'atlas', main: FOLDER, path: SET_PATH }, ...both.members] }];
        machine.answer('git.worktree-list', () => ({
            worktrees: [
                { path: SET_PATH, branch: 'both' },
                { path: '/worktrees/alone', branch: 'alone' }
            ]
        }));
        const chat = (id: string, cwd: string): ProjectNode => ({ id, kind: 'chat', title: id, x: 40, y: 80, w: 300, h: 200, cwd }) as ProjectNode;
        const page = await open([ROOT, API], GROUP, [chat('in-set', SET_PATH), chat('in-one', '/worktrees/alone')]);

        await openContextMenu(frameOf(page, GROUP.id));
        await until(() => menuItem('Worktree') !== null);
        await openSubmenu('Worktree');
        const removals = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((item) => item.textContent!.startsWith('Remove worktree…'));

        expect(removals.map((item) => item.textContent)).toEqual(['Remove worktree…both', 'Remove worktree…alone']);

        await clickOn(removals[0]!);

        expect(worktreeSetRemovalDialog.get()).toEqual({ place: defaultWorkspaceStores, folder: FOLDER, path: SET_PATH });
    });

    test('holds a chat in a set, whose menu opens the Git panel on it and no diff of one repository', async () => {
        sets = [setOn('both')];
        const chat = { id: 'in-set', kind: 'chat', title: 'in-set', x: 40, y: 80, w: 300, h: 200, cwd: SET_PATH } as ProjectNode;
        const page = await open([ROOT, API], GROUP, [chat]);

        await openContextMenu(frameOf(page, chat.id));
        await until(() => menuItem('Worktree') !== null);
        await openSubmenu('Worktree');
        await clickOn(menuItem('View worktree'));

        expect(useUi.getState().panel).toMatchObject({ open: true, kind: 'git' });
        expect(useFiles.getState().tabs).toEqual([]);
    });
});
