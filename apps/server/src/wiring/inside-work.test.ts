import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatInfo } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { provideFolderPlaces } from '../git/folder-place.ts';
import { Worktrees } from '../git/worktrees.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { answer, scriptedGit } from '../testing/scripted-git.ts';
import { insideWork } from './inside-work.ts';

let home: string;
let app: string;
let forget: () => void;
let chats: ChatInfo[];
let status: ReturnType<typeof answer>;
let toplevel: ReturnType<typeof answer>;
let lookup: FsLookup;
let worktrees: Worktrees;
let inside: FakeProjectFs;
let lock: string;

const key = projectKey('one');
const FIX = insideOnlyFrom(key, ['w', 'app.worktrees', 'fix']);

/* The project `one` in `app`, whose git runs inside and has one worktree that exists only there. */
function work() {
    const later = {
        projects: () => ({
            store: {
                index: {
                    folderOf: (projectId: string) => (projectId === 'one' ? app : null),
                    projectsPlacing: (nodeId: string) => (nodeId.startsWith('placed-') ? [nodeId.slice('placed-'.length)] : [])
                },
                known: async () => [{ projectId: 'one', name: 'App' }]
            }
        }),
        git: () => ({ addedFolders: { ofFolder: () => [] }, placed: { worktrees } }),
        agents: () => ({ chats: { list: () => chats }, sessions: { list: () => [] } }),
        environments: () => ({ environments: { work: { isCopy: () => false, of: async () => lookup } } })
    };

    return insideWork(later as unknown as Parameters<typeof insideWork>[0]);
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-inside-work-'));
    app = join(home, 'app');
    await mkdir(app);
    chats = [];
    lock = '';
    worktrees = new Worktrees(home, { in: () => [], stop: async () => undefined });
    status = answer();
    toplevel = answer('/w/app\n');
    inside = new FakeProjectFs({
        place: { kind: 'environment', id: key, life: 1 },
        spawn: scriptedGit({
            'rev-parse --show-toplevel': () => toplevel,
            'worktree list --porcelain': () =>
                answer(`worktree /w/app\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/app.worktrees/fix\nHEAD abc\nbranch refs/heads/fix\n${lock}\n`),
            'ls-files --stage -z': answer(),
            status: () => status,
            'rev-list --count abc --not --branches --tags --remotes': answer('0\n'),
            'rev-parse --git-path': answer(),
            'rev-parse': answer('/w/app/.git/worktrees/fix\n')
        })
    }).seed({ '/w/app/README.md': 'hi', '/w/app.worktrees/fix/a.ts': 'a' });
    // By its path alone everything here is the machine's, where a unit test starts no git.
    forget = provideFolderPlaces(async () => ({ kind: 'ready', fs: hostFs }));
    lookup = { kind: 'ready', fs: new MountedFs(inside, { life: 1, paths: new PathMap(key, [{ host: app, inside: '/w/app' }]), title: 'Box' }) };
});

afterEach(async () => {
    forget();
    await rm(home, { recursive: true, force: true });
});

test("the work of a project is what git in its own environment says, also of a repository whose path counts as another project's", async () => {
    expect(await work().worktreesInside('one', [])).toEqual({ looked: [FIX], withWork: [] });
    status = answer('? new.ts\0');
    expect(await work().worktreesInside('one', [])).toEqual({
        looked: [FIX],
        withWork: [{ path: FIX, changed: 0, untracked: 1, commits: 0, operation: null }]
    });
    status = answer('', 128, 'fatal: index file corrupt');
    await expect(work().worktreesInside('one', [])).rejects.toThrow('index file corrupt');
    await expect(work().worktreesInside('unknown', [])).rejects.toThrow('not open on this machine');
    toplevel = answer('', 128, 'fatal: bad config line 1 in file .git/config');
    await expect(work().worktreesInside('one', [])).rejects.toThrow('bad config line 1');
    lookup = { kind: 'not-ready', reason: 'It is being rebuilt.' };
    await expect(work().worktreesInside('one', [])).rejects.toThrow('being rebuilt');
});

test.each([
    ['did not answer', false, null, 'did not say whether the worktree /w/app.worktrees/fix is in it'],
    ['did not answer', false, 'Other box', 'did not say whether the worktree /w/app.worktrees/fix is in it'],
    ['may not look there', true, null, 'git does not reach the worktree /w/app.worktrees/fix'],
    ['may not look there', true, 'Other box', null]
])('one a person locked that was never seen before cannot be told when the environment %s (%p, also in: %p)', async (_what, answers, other, reason) => {
    lock = 'locked on a stick\n';
    inside.refuse('/w/app.worktrees/fix', 'denied');
    inside.refuse('/w/app.worktrees/fix/.git', 'denied');
    worktrees.provideInside({
        rootsOf: () => [],
        listed: async (_project, _repository, paths) => new Map(answers ? paths.map((path) => [path, 'unknown']) : []),
        remembered: async () => (other === null ? null : { path: insideOnlyFrom(projectKey('two'), ['w', 'app.worktrees', 'fix']), title: other }),
        sharesEnvironment: () => false,
        writesTo: () => true
    });

    if (reason === null) {
        expect(await work().worktreesInside('one', [])).toEqual({ looked: [], withWork: [] });
    } else {
        await expect(work().worktreesInside('one', [])).rejects.toThrow(reason);
    }
});

test('an agent in a turn counts for the project that holds it, and an unsaved one for the folder it works in', () => {
    const inTurn = (chatId: string, cwd: string, activeTurnId: string | null = 'turn'): boolean => {
        chats = [{ chatId, cwd, running: true, activeTurnId } as ChatInfo];

        return work().hasAgentInTurn('one');
    };

    expect(inTurn('placed-one', '/elsewhere')).toBe(true);
    expect(inTurn('placed-one', app, null)).toBe(false);
    expect(inTurn('placed-two', app)).toBe(false);
    expect(inTurn('new', join(app, 'src'))).toBe(true);
    expect(inTurn('new', FIX)).toBe(true);
    expect(inTurn('new', insideOnlyFrom(projectKey('two'), ['w', 'app.worktrees', 'fix']))).toBe(false);
});

test('a project goes by its name, and one that is not known any more has none', async () => {
    expect([await work().nameOf('one'), await work().nameOf('gone')]).toEqual(['App', null]);
});
