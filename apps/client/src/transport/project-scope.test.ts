import { afterEach, describe, expect, test } from 'bun:test';
import { REQUEST_SCHEMAS, type ProjectSummary } from '@ruimte/contracts';
import { useProject } from '@/state/project';
import { insideProjectIdFor, isOwnFsChange, isOwnGitEvent, onMachineDisk, scopeRequest } from './project-scope';

const ALL = { features: Object.keys(REQUEST_SCHEMAS) };
const OLDER = { features: ['fs.list'] };

const SUMMARY: ProjectSummary = {
    projectId: 'p1',
    name: 'Atlas',
    color: '#000',
    folder: '/workspaces/atlas',
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen'
};

function openProject(location: ProjectSummary['location']): void {
    useProject.getState().setCurrent({ ...SUMMARY, ...(location === undefined ? {} : { location }) }, 1, 'machine-a');
}

afterEach(() => {
    useProject.getState().setCurrent(null, 0, null);
});

describe('requests of a project inside an environment', () => {
    const LOCATION = { environment: 'box/containers', instance: 'one', title: 'One', worktreeRoots: ['/workspaces/worktree/atlas'] };

    test('carry its id on file, byte and git requests about its own folders', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'fs.list', { path: '/workspaces/atlas/src' })).toEqual({ path: '/workspaces/atlas/src', projectId: 'p1' });
        expect(scopeRequest('machine-a', ALL, 'git.status', { cwd: '/workspaces/worktree/atlas/feature' })).toEqual({
            cwd: '/workspaces/worktree/atlas/feature',
            projectId: 'p1'
        });
        expect(scopeRequest('machine-a', ALL, 'bytes.read', { resource: { kind: 'file', path: '/workspaces/atlas/a.png' }, offset: 0, length: 10 })).toEqual({
            resource: { kind: 'file', path: '/workspaces/atlas/a.png', projectId: 'p1' },
            offset: 0,
            length: 10
        });
        expect(insideProjectIdFor('machine-a', ALL, '/workspaces/atlas/a.png')).toBe('p1');
    });

    test('name the project on every request that reads or changes files, however it names its folders', () => {
        openProject(LOCATION);
        const file = { path: '/workspaces/atlas/big.log' };

        for (const type of ['fs.lineIndex', 'fs.findInFile', 'fs.readBytes', 'fs.writeBytesStart'] as const) {
            expect(scopeRequest('machine-a', ALL, type, file)).toEqual({ ...file, projectId: 'p1' });
        }
        for (const type of ['git.worktreeSets', 'git.worktreeSetRemove'] as const) {
            expect(scopeRequest('machine-a', ALL, type, { folder: '/workspaces/atlas' })).toEqual({ folder: '/workspaces/atlas', projectId: 'p1' });
        }
        expect(scopeRequest('machine-a', ALL, 'git.findCommits', { cwd: '/workspaces/atlas', hashes: [] })).toMatchObject({ projectId: 'p1' });
        expect(scopeRequest('machine-a', ALL, 'git.workingAgents', { paths: ['/workspaces/atlas'] })).toMatchObject({ projectId: 'p1' });
    });

    test('ask which repository its checkout is inside it', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'git.identity', { paths: ['/workspaces/atlas'] })).toEqual({ paths: ['/workspaces/atlas'], projectId: 'p1' });
    });

    test('carry its id for a path outside its folders too, so the machine refuses it instead of reading its own disk', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'fs.read', { path: '/tmp/out.log' })).toEqual({ path: '/tmp/out.log', projectId: 'p1' });
        expect(scopeRequest('machine-a', ALL, 'git.diff', { cwd: '/workspaces/worktree/repository/fix' })).toMatchObject({ projectId: 'p1' });
        expect(scopeRequest('machine-a', ALL, 'bytes.read', { resource: { kind: 'file', path: '/tmp/a.png' }, offset: 0, length: 10 })).toMatchObject({
            resource: { projectId: 'p1' }
        });
        expect(insideProjectIdFor('machine-a', ALL, '/tmp/a.png')).toBe('p1');
    });

    test('stay on the machine when they say so, or name a path no environment has', () => {
        openProject(LOCATION);
        expect(JSON.stringify(scopeRequest('machine-a', ALL, 'fs.list', onMachineDisk({ path: '/Users/me/Desktop' })))).toBe('{"path":"/Users/me/Desktop"}');
        expect(scopeRequest('machine-a', ALL, 'fs.list', { path: 'C:\\Users\\me' })).toEqual({ path: 'C:\\Users\\me' });
        expect(insideProjectIdFor('machine-a', ALL, 'C:\\Users\\me\\a.png')).toBeNull();
    });

    test('let go of a watch an earlier project of the machine began where it began', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'fs.unwatch', { path: '/Users/me/lib' })).toEqual({ path: '/Users/me/lib' });
        expect(scopeRequest('machine-a', ALL, 'git.unwatch', { cwd: '/Users/me/lib' })).toEqual({ cwd: '/Users/me/lib' });
        expect(scopeRequest('machine-a', ALL, 'fs.unwatch', { path: '/workspaces/worktree/atlas/fix' })).toMatchObject({ projectId: 'p1' });
    });

    test('leave another machine and an older machine alone', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-b', ALL, 'fs.list', { path: '/workspaces/atlas' })).toEqual({ path: '/workspaces/atlas' });
        expect(scopeRequest('machine-a', OLDER, 'fs.list', { path: '/workspaces/atlas' })).toEqual({ path: '/workspaces/atlas' });
        expect(scopeRequest('machine-a', ALL, 'chat.list', {})).toEqual({});
    });

    test('read and unpack an archive inside it', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'archive.list', { path: '/workspaces/atlas/a.zip' })).toMatchObject({ projectId: expect.any(String) });
        expect(scopeRequest('machine-a', ALL, 'archive.extract', { path: '/workspaces/atlas/a.zip', to: '/workspaces/atlas/a' })).toMatchObject({
            projectId: expect.any(String)
        });
    });

    test('copy a file out, complete a folder and clone inside it', () => {
        openProject(LOCATION);
        expect(scopeRequest('machine-a', ALL, 'fs.reveal', { path: '/workspaces/atlas/README.md', copyOnly: true })).toEqual({
            path: '/workspaces/atlas/README.md',
            copyOnly: true,
            projectId: 'p1'
        });
        expect(scopeRequest('machine-a', ALL, 'fs.browse', { partialPath: './src/', cwd: '/workspaces/atlas' })).toEqual({
            partialPath: './src/',
            cwd: '/workspaces/atlas',
            projectId: 'p1'
        });
        expect(scopeRequest('machine-a', ALL, 'git.clone', { actionId: 'a', url: 'https://example.com/lib.git', path: '/workspaces/atlas/lib' })).toMatchObject(
            {
                projectId: 'p1'
            }
        );
        // A path typed for the machine names no folder of the project, so it browses the machine.
        expect(scopeRequest('machine-a', ALL, 'fs.browse', { partialPath: '/Users/me/' })).toEqual({ partialPath: '/Users/me/' });
    });

    test('ask which chats its commits came from there', () => {
        openProject(LOCATION);
        const payload = { cwd: '/workspaces/atlas', hashes: [] };
        expect(scopeRequest('machine-a', ALL, 'provenance.commits', payload)).toEqual({ ...payload, projectId: 'p1' });
    });

    test('hand its checkout to another machine from there', () => {
        openProject(LOCATION);
        const payload = { path: '/workspaces/atlas', from: 'files', haves: [], name: 'Handoff' } as const;
        expect(scopeRequest('machine-a', ALL, 'git.bundle', payload)).toEqual({ ...payload, projectId: 'p1' });
    });

    test('take a watch event only of that project on its machine', () => {
        openProject(LOCATION);
        expect(isOwnFsChange('machine-a', { projectId: 'p1' })).toBe(true);
        expect(isOwnFsChange('machine-a', { projectId: 'p2' })).toBe(false);
        // The machine's own folder at the same path.
        expect(isOwnFsChange('machine-a', {})).toBe(false);
        // Another machine's watch is about its own disk.
        expect(isOwnFsChange('machine-b', {})).toBe(true);
        expect(isOwnFsChange('machine-b', { projectId: 'p1' })).toBe(false);
        expect([isOwnGitEvent('machine-a', { projectId: 'p1' }), isOwnGitEvent('machine-a', {})]).toEqual([true, false]);
    });
});

test('a project on the machine takes only the watch events of the machine itself', () => {
    openProject(undefined);
    expect(isOwnFsChange('machine-a', {})).toBe(true);
    expect(isOwnFsChange('machine-a', { projectId: 'p1' })).toBe(false);
    // Also when its git runs in an environment it is bound to: its paths are the machine's.
    expect([isOwnGitEvent('machine-a', {}), isOwnGitEvent('machine-a', { projectId: 'p1' })]).toEqual([true, false]);
});

test('a project on the machine sends exactly what it was given', () => {
    openProject(undefined);
    const payload = { path: '/workspaces/atlas' };
    expect(scopeRequest('machine-a', ALL, 'fs.list', payload)).toBe(payload);
    expect(scopeRequest('machine-a', ALL, 'fs.reveal', payload)).toBe(payload);
    expect(insideProjectIdFor('machine-a', ALL, '/workspaces/atlas/a.png')).toBeNull();
});
