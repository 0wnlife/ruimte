import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectContent } from '@ruimte/contracts';
import { fakeInsideProject, type FakeInsideProject } from '../fs/inside-lookup-test-helpers.ts';
import type { AgentHost } from './host.ts';
import { checkCwd, checkDevicePath, checkPath, readPromptFile, startCwdGuard, storedCwd } from './project-paths.ts';
import { sourceCheckout } from './remote-agent.ts';

describe('checkDevicePath', () => {
    let root: string;
    let project: string;
    let outside: string;
    const noWorktrees = (): Promise<string[]> => Promise.resolve([]);

    beforeAll(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-device-path-')));
        project = join(root, 'project');
        outside = join(root, 'outside');
        await mkdir(join(project, 'Good.app', 'Frameworks'), { recursive: true });
        await mkdir(join(project, 'Leaky.app'), { recursive: true });
        await mkdir(outside);
        await writeFile(join(project, 'clip.mp4'), 'video');
        await writeFile(join(project, 'Good.app', 'Info.plist'), 'plist');
        await writeFile(join(outside, 'secret'), 'secret');
        await symlink('../Info.plist', join(project, 'Good.app', 'Frameworks', 'link'));
        await symlink(join(outside, 'secret'), join(project, 'Leaky.app', 'secret'));
        await symlink(join(project, 'clip.mp4'), join(project, 'alias.mp4'));
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('answers the real path, so a link swapped in later leads nowhere new', async () => {
        const clip = join(project, 'clip.mp4');
        expect(await checkDevicePath(project, 'alias.mp4', noWorktrees)).toEqual({ real: clip, shared: clip, inside: null });
    });

    test('takes a bundle whose links stay inside and refuses one with a link out of the project', async () => {
        expect((await checkDevicePath(project, 'Good.app', noWorktrees)).real).toBe(join(project, 'Good.app'));
        await expect(checkDevicePath(project, 'Leaky.app', noWorktrees)).rejects.toMatchObject({ code: 'device-path-refused' });
    });

    test('names a file by the folder the project goes by, also when that is a link, since an environment shows it under that name', async () => {
        const alias = join(root, 'alias');
        await symlink(project, alias);

        expect(await checkDevicePath(alias, 'clip.mp4', noWorktrees)).toMatchObject({ real: join(project, 'clip.mp4'), shared: join(alias, 'clip.mp4') });
        expect(await checkDevicePath(outside, join(project, 'clip.mp4'), async () => [alias])).toMatchObject({ shared: join(alias, 'clip.mp4') });
    });
});

describe('readPromptFile', () => {
    let root: string;
    let project: string;
    let worktree: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-prompt-file-')));
        project = join(root, 'project');
        worktree = join(root, 'worktree');
        await mkdir(project);
        await mkdir(join(worktree, 'notes'), { recursive: true });
        await mkdir(join(root, 'outside'));
        await writeFile(join(worktree, 'notes', 'prompt.md'), 'do this');
        await writeFile(join(root, 'outside', 'prompt.md'), 'secret');
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('reads a file of a worktree, also through a link that stays inside', async () => {
        await symlink(join(worktree, 'notes', 'prompt.md'), join(worktree, 'alias.md'));

        expect(await readPromptFile(project, join(worktree, 'notes', 'prompt.md'), async () => [worktree])).toBe('do this');
        expect(await readPromptFile(project, join(worktree, 'alias.md'), async () => [worktree])).toBe('do this');
    });

    test('gives nothing of a file that a link put in the way of the one that passed', async () => {
        // The worktrees are asked for once the file was found, so the link comes between the check and the read.
        const swapping = async (): Promise<string[]> => {
            await rename(join(worktree, 'notes'), join(worktree, 'was-notes'));
            await symlink(join(root, 'outside'), join(worktree, 'notes'), 'junction');

            return [worktree];
        };

        await expect(readPromptFile(project, join(worktree, 'notes', 'prompt.md'), swapping)).rejects.toMatchObject({ code: 'bad-prompt-file' });
    });
});

describe('a folder that exists only inside an environment', () => {
    const FIX = '/workspaces/app.worktrees/fix';
    const noWorktrees = (): Promise<string[]> => Promise.resolve([]);
    let root: string;
    let project: string;
    let app: FakeInsideProject;
    let twin: FakeInsideProject;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-inside-cwd-')));
        project = join(root, 'app');
        await mkdir(join(project, 'src'), { recursive: true });
        app = fakeInsideProject('app', project, { [`${FIX}/prompt.md`]: 'do this', '/etc/secret': 'not the project' });
        twin = fakeInsideProject('twin', join(root, 'twin'), { [`${FIX}/prompt.md`]: 'of the twin' });
    });

    afterEach(async () => {
        app.stop();
        twin.stop();
        await rm(root, { recursive: true, force: true });
    });

    test('is a cwd of its own project, by its path inside and by the one it goes by here', async () => {
        expect(await checkCwd(project, app.at(FIX), noWorktrees)).toBe(app.at(FIX));
        expect(await checkCwd(project, FIX, noWorktrees)).toBe(app.at(FIX));
        expect(await checkCwd(project, '/workspaces/app/src', noWorktrees)).toBe(join(project, 'src'));
        await expect(checkCwd(project, app.at(`${FIX}/prompt.md`), noWorktrees)).rejects.toMatchObject({ code: 'bad-cwd' });
    });

    test('is stored as where it really is, so a link inside does not hide that it holds work of another machine', async () => {
        const link = '/workspaces/app.worktrees/link';
        app.guest.seed({ [`${link}/prompt.md`]: 'do this' });
        app.guest.realpath = async (path) => path.replace(link, FIX);

        expect(await checkCwd(project, app.at(link), noWorktrees)).toBe(app.at(FIX));
    });

    test('is none of another project, whose environment has the same path', async () => {
        await expect(checkCwd(project, twin.at(FIX), noWorktrees)).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(checkCwd(project, app.at('/etc'), noWorktrees)).rejects.toMatchObject({ code: 'cwd-outside-project' });
    });

    test('gives a prompt file and the file of a node, and a device a file with the files to read it from', async () => {
        expect(await readPromptFile(project, `${FIX}/prompt.md`, noWorktrees)).toBe('do this');
        expect(await checkPath(project, `${FIX}/prompt.md`, noWorktrees)).toBe(app.at(`${FIX}/prompt.md`));
        await expect(checkPath(project, app.at('/etc/secret'), noWorktrees)).rejects.toMatchObject({ code: 'bad-path' });

        const handed = await checkDevicePath(project, `${FIX}/prompt.md`, noWorktrees);
        expect([handed.real, handed.shared]).toEqual([app.at(`${FIX}/prompt.md`), app.at(`${FIX}/prompt.md`)]);
        expect(new TextDecoder().decode(await handed.inside!.read(handed.real))).toBe('do this');
        await expect(checkDevicePath(project, app.at('/etc/secret'), noWorktrees)).rejects.toMatchObject({ code: 'device-path-refused' });
        await expect(checkDevicePath(project, twin.at(`${FIX}/prompt.md`), noWorktrees)).rejects.toMatchObject({ code: 'device-path-refused' });
    });

    test('hands a device a bundle whose links stay inside, and none with a link out of the project', async () => {
        const link = `${FIX}/App.app/Frameworks/link`;
        app.guest.seed({ [`${FIX}/App.app/Info.plist`]: '', [link]: '' });
        let leadsTo = '/etc/secret';
        const [realpath, names] = [app.guest.realpath.bind(app.guest), app.guest.names.bind(app.guest)];
        app.guest.realpath = async (path) => (path === link ? leadsTo : await realpath(path));
        app.guest.names = async (dir) => (await names(dir)).map((entry) => (`${dir}/${entry.name}` === link ? { ...entry, kind: 'symlink' as const } : entry));

        await expect(checkDevicePath(project, `${FIX}/App.app`, noWorktrees)).rejects.toMatchObject({ code: 'device-path-refused' });
        leadsTo = `${FIX}/App.app/Info.plist`;
        expect((await checkDevicePath(project, `${FIX}/App.app`, noWorktrees)).real).toBe(app.at(`${FIX}/App.app`));
    });

    test('is refused at a start with why it cannot be reached, which is not that it is gone', async () => {
        const guard = startCwdGuard({ madeByAgent: () => true, folderOf: () => project, worktreePaths: noWorktrees, ready: async () => undefined });

        await guard('node', app.at(FIX));
        await expect(guard('node', app.at('/workspaces/app.worktrees/removed'))).rejects.toThrow('is gone');

        app.refuse('Box is stopped');

        await expect(guard('node', app.at(FIX))).rejects.toThrow('Box is stopped');
    });

    test('is checked at a start only once its environment had the chance to get ready', async () => {
        const asked: string[] = [];
        const guard = startCwdGuard({
            madeByAgent: () => true,
            folderOf: () => project,
            worktreePaths: noWorktrees,
            ready: async (nodeId) => {
                asked.push(nodeId);
                app.refuse(null);
            }
        });
        app.refuse('Box is being made ready');

        await guard('node', app.at(FIX));

        expect(asked).toEqual(['node']);
    });

    test('a path an agent names inside is never the file this machine has under it', async () => {
        const elsewhere = join(root, 'elsewhere.md');
        await writeFile(elsewhere, 'of the machine');
        await writeFile(join(project, 'src', 'own.md'), 'of the project');

        await expect(checkPath(project, elsewhere, noWorktrees)).rejects.toMatchObject({ code: 'bad-path' });
        expect(await checkPath(project, elsewhere, async () => [root])).toBe(elsewhere);
        expect(await checkPath(project, join(project, 'src', 'own.md'), noWorktrees)).toBe(join(project, 'src', 'own.md'));
        // A project of the machine keeps a file from anywhere.
        expect(await checkPath(join(root, 'other'), elsewhere, noWorktrees)).toBe(elsewhere);
    });

    test('a relative path that leaves the project folder is the file there inside, not the one beside it here', async () => {
        await writeFile(join(root, 'notes.md'), 'of the machine');
        await expect(checkPath(project, '../notes.md', noWorktrees)).rejects.toMatchObject({ code: 'bad-path' });
        expect(await checkPath(project, '../app.worktrees/fix/prompt.md', noWorktrees)).toBe(app.at(`${FIX}/prompt.md`));
        expect(await checkCwd(project, '../app.worktrees/fix', noWorktrees)).toBe(app.at(FIX));
        // A project of the machine keeps the one beside it.
        expect(await checkPath(join(root, 'other'), '../notes.md', noWorktrees)).toBe(join(root, 'notes.md'));

        app.refuse('Box is stopped');
        await expect(checkPath(project, '../notes.md', noWorktrees)).rejects.toMatchObject({ code: 'environment-not-ready' });
    });

    test('a path that only the environment could tell is refused with why it cannot be asked', async () => {
        app.refuse('Box is stopped');

        const refused = { code: 'environment-not-ready', message: 'Box is stopped' };

        await expect(checkPath(project, `${FIX}/prompt.md`, noWorktrees)).rejects.toMatchObject(refused);
        await expect(checkCwd(project, FIX, noWorktrees)).rejects.toMatchObject(refused);
        await expect(checkCwd(project, 'gone', noWorktrees)).rejects.toMatchObject({ code: 'bad-cwd' });
        expect(await checkCwd(project, 'src', noWorktrees)).toBe(join(project, 'src'));
    });
});

describe('the folder a caller works in', () => {
    const place = { x: 0, y: 0, w: 480, h: 480 };
    const later = (id: string, cwd: string) => ({ id, name: id, node: { provider: 'claude' as const, cwd } });
    const content = (cwd: string): ProjectContent => ({
        name: 'repo',
        color: '#123456',
        views: [
            {
                kind: 'canvas',
                id: 'main',
                name: 'Canvas',
                nodes: [
                    { id: 'on-canvas', kind: 'chat', title: 'Chat', ...place, cwd },
                    { id: 'design-node', kind: 'design', title: 'Design', ...place, path: 'designs/node', chats: [later('later-in-node', cwd)] }
                ],
                texts: [],
                edges: [],
                layouts: []
            },
            { kind: 'chat', id: 'chat-view', name: 'Chat', node: { provider: 'claude', cwd } },
            { kind: 'terminal', id: 'terminal-view', name: 'Terminal', node: { cwd } },
            { kind: 'design', id: 'design-view', name: 'Design', node: { provider: 'claude' }, path: 'designs/view', chats: [later('later-in-view', cwd)] }
        ]
    });
    const hiddenAgents = (cwd: string) => ({
        get: (id: string) =>
            id === 'hidden' ? { projectId: 'project-1', openedBy: 'on-canvas', node: { id, kind: 'chat' as const, title: 'Hidden', ...place, cwd } } : undefined
    });
    const callers = ['on-canvas', 'later-in-node', 'chat-view', 'terminal-view', 'later-in-view', 'hidden'];

    test('is found wherever it stands, and is the project folder without one of its own', () => {
        expect(callers.map((caller) => storedCwd(content('/w'), caller, hiddenAgents('/w')))).toEqual(callers.map(() => '/w'));
        expect(['design-node', 'design-view', 'nobody'].map((caller) => storedCwd(content('/w'), caller, hiddenAgents('/w')))).toEqual([
            undefined,
            undefined,
            undefined
        ]);
    });

    test('is the checkout another machine makes its worktree from', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-source-checkout-')));
        const [folder, worktree] = [join(root, 'project'), join(root, 'worktree')];
        await mkdir(folder);
        await mkdir(worktree);
        const host = {
            projects: { read: async () => content(worktree) },
            checkouts: { paths: async () => [worktree] },
            hiddenAgents: hiddenAgents(worktree)
        } as unknown as AgentHost;

        try {
            const sources = await Promise.all([...callers, 'nobody'].map((caller) => sourceCheckout(host, { folder, projectId: 'project-1' }, caller)));
            expect(sources).toEqual([...callers.map(() => worktree), folder]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe('startCwdGuard', () => {
    let root: string;
    let project: string;

    const guard = startCwdGuard({
        madeByAgent: (nodeId) => nodeId !== 'person',
        folderOf: () => project,
        worktreePaths: async () => [],
        ready: async () => undefined
    });

    beforeAll(async () => {
        root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-start-cwd-')));
        project = join(root, 'project');
        await mkdir(join(project, 'src'), { recursive: true });
        await mkdir(join(root, 'outside'));
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    test('says a folder that is gone is gone, apart from one outside the project', async () => {
        await expect(guard('agent', 'src')).resolves.toBeUndefined();
        await expect(guard('agent', 'removed-worktree')).rejects.toMatchObject({
            code: 'bad-cwd',
            message: `The folder ${join(project, 'removed-worktree')} is gone, so nothing can start in it until it is back or the chat moves to another folder`
        });
        await expect(guard('agent', join(root, 'outside'))).rejects.toMatchObject({ code: 'cwd-outside-project' });
        await expect(guard('person', 'removed-worktree')).resolves.toBeUndefined();
    });
});
