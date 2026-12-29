import { describe, expect, jest } from 'bun:test';
import type { ChatInfo, SessionInfo } from '@ruimte/contracts';
import { projectKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { test } from '../testing/machine-test.ts';
import { gitExecutorOn, onGit } from './executor.ts';
import { agentsWorkingIn, worktreeAgents, type InsideFolder } from './worktree-agents.ts';

function chat(chatId: string, cwd: string, extra: Partial<ChatInfo> = {}): ChatInfo {
    return { chatId, cwd, running: false, activeTurnId: null, ...extra } as ChatInfo;
}

/* On the machine no folder is looked up in an environment. */
const folderInside = (): InsideFolder => {
    throw new Error('nothing here is inside an environment');
};

function session(sessionId: string, cwd: string, extra: Partial<SessionInfo> = {}): SessionInfo {
    return { sessionId, cwd, exited: false, ...extra } as SessionInfo;
}

describe('worktreeAgents', () => {
    test('finds chats and terminals inside the worktree and the node it was made for, with whether each is in a turn', () => {
        const stopped: string[] = [];
        const agents = worktreeAgents({
            chats: () => [
                chat('chat-lexer', '/wt/lexer', { running: true, activeTurnId: 'turn-1' }),
                chat('chat-idle', '/wt/lexer/src', { running: true }),
                chat('chat-else', '/project')
            ],
            sessions: () => [
                session('term-agent', '/wt/lexer', { agent: { live: true, status: 'running' } as SessionInfo['agent'] }),
                session('term-done', '/wt/lexer', { exited: true }),
                session('term-moved', '/elsewhere'),
                session('term-sibling', '/wt/lexer-2')
            ],
            folderInside,
            stopNode: async (nodeId) => {
                stopped.push(nodeId);
            }
        });

        expect(agents.in('/wt/lexer', 'term-moved')).toEqual([
            { nodeId: 'chat-lexer', working: true, live: true },
            { nodeId: 'chat-idle', working: false, live: true },
            { nodeId: 'term-agent', working: true, live: true },
            { nodeId: 'term-done', working: false, live: false },
            { nodeId: 'term-moved', working: false, live: true }
        ]);
        void agents.stop('chat-lexer');
        expect(stopped).toEqual(['chat-lexer']);
    });
});

describe('agentsWorkingIn', () => {
    /* What `cachedRepos` answers per folder: the project holds two repositories, and a worktree of one lies inside it. */
    const REPOS: Record<string, string[]> = {
        '/project': ['/project/api', '/project/web'],
        '/project/api': ['/project/api'],
        '/project/api/src': ['/project/api'],
        '/project/api/.worktrees/lexer': ['/project/api/.worktrees/lexer']
    };

    async function workingIn(checkouts: string[], chats: ChatInfo[], sessions: SessionInfo[] = []): Promise<string[]> {
        const reposOf = async (folder: string) => {
            const repos = REPOS[folder];

            if (repos === undefined) {
                throw new Error(`${folder} is gone`);
            }

            return { repos: repos.map((path) => ({ path })) };
        };

        return await agentsWorkingIn({ chats: () => chats, sessions: () => sessions, folderInside }, checkouts, reposOf);
    }

    const turn = { running: true, activeTurnId: 'turn-1' };

    test('finds an agent in a folder of the checkout and leaves out one that is between turns', async () => {
        expect(
            await workingIn(
                ['/project/api'],
                [chat('chat-deep', '/project/api/src', turn), chat('chat-idle', '/project/api', { running: true })],
                [
                    session('term-agent', '/project/api', { agent: { live: true, status: 'running' } as SessionInfo['agent'] }),
                    session('term-shell', '/project/api')
                ]
            )
        ).toEqual(['chat-deep', 'term-agent']);
    });

    test('names a terminal agent that waits for an approval, which still counts as waiting where a worktree is merged or removed', async () => {
        const asking = session('term-asking', '/project/api', { agent: { live: true, status: 'needs-you' } as SessionInfo['agent'] });
        const finished = session('term-finished', '/project/api', { agent: { live: true, status: 'idle' } as SessionInfo['agent'] });
        const agents = worktreeAgents({ chats: () => [], sessions: () => [asking], folderInside, stopNode: async () => undefined });

        expect(await workingIn(['/project/api'], [], [asking, finished])).toEqual(['term-asking']);
        expect(agents.in('/project/api', 'term-asking')).toEqual([{ nodeId: 'term-asking', working: false, live: true }]);
    });

    test('a folder that takes too long to read leaves out its own agent only', async () => {
        jest.useFakeTimers();

        try {
            const chats = [chat('chat-stuck', '/stuck', turn), chat('chat-api', '/project/api', turn)];
            const reposOf = (folder: string) => (folder === '/stuck' ? new Promise<never>(() => {}) : Promise.resolve({ repos: [{ path: folder }] }));
            const answer = agentsWorkingIn({ chats: () => chats, sessions: () => [], folderInside }, ['/project/api', '/stuck'], reposOf, async () => null);

            // The folder that can be read answers first; fake timers leave setImmediate alone.
            await new Promise((resolve) => setImmediate(resolve));
            jest.advanceTimersByTime(3_000);
            expect(await answer).toEqual(['chat-api']);
        } finally {
            jest.useRealTimers();
        }
    });

    test('finds an agent in a checkout the project reaches through a symlink', async () => {
        const reposOf = async () => ({ repos: [{ path: '/private/tmp/demo' }] });
        const realOf = async (path: string) => path.replace(/^\/tmp\//, '/private/tmp/');

        expect(
            await agentsWorkingIn(
                { chats: () => [chat('chat-demo', '/private/tmp/demo', turn)], sessions: () => [], folderInside },
                ['/tmp/demo'],
                reposOf,
                realOf
            )
        ).toEqual(['chat-demo']);
    });

    test('an agent in a folder of several repositories works in each of them', async () => {
        const chats = [chat('chat-all', '/project', turn)];

        expect(await workingIn(['/project/web'], chats)).toEqual(['chat-all']);
        expect(await workingIn(['/project/api', '/project/web'], chats)).toEqual(['chat-all']);
    });

    test('an agent in a worktree inside the checkout is not in the checkout, and one whose folder is gone is nowhere', async () => {
        const chats = [chat('chat-lexer', '/project/api/.worktrees/lexer', turn), chat('chat-gone', '/gone', turn)];

        expect(await workingIn(['/project/api'], chats)).toEqual([]);
        expect(await workingIn(['/project/api/.worktrees/lexer'], chats)).toEqual(['chat-lexer']);
    });
});

describe('agents and a checkout inside an environment', () => {
    const inside = gitExecutorOn(new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }));
    const turn = { running: true, activeTurnId: 'turn-1' };
    /* The environment shows the project folder as `/work`, and nothing else. */
    const mounted = (environment: string, folder: string): InsideFolder => {
        expect(environment).toBe(projectKey('one'));

        return folder.startsWith('/project') ? { kind: 'at', path: folder.replace('/project', '/work') } : { kind: 'elsewhere' };
    };

    test('are held against each other by where the environment has the folder of the agent', async () => {
        const chats = [chat('chat-in', '/project/app', turn), chat('chat-same-path', '/work/app', turn)];
        const sources = { chats: () => chats, sessions: () => [], folderInside: mounted, stopNode: async () => undefined };
        const reposOf = async (folder: string) => ({ repos: [{ path: folder }] });

        expect(onGit(inside, () => worktreeAgents(sources).in('/work/app', undefined)).map((agent) => agent.nodeId)).toEqual(['chat-in']);
        expect(await onGit(inside, () => agentsWorkingIn(sources, ['/work/app'], reposOf, async (path) => path))).toEqual(['chat-in']);
    });

    test('refuse a merge or a removal while an agent runs that cannot be placed', () => {
        const of = (agent: ChatInfo) =>
            worktreeAgents({ chats: () => [agent], sessions: () => [], folderInside: () => ({ kind: 'unknown' }), stopNode: async () => undefined });

        expect(() => onGit(inside, () => of(chat('chat-live', '/project/app', turn)).in('/work/app', undefined))).toThrow('cannot tell whether an agent');
        expect(onGit(inside, () => of(chat('chat-over', '/project/app')).in('/work/app', undefined))).toEqual([]);
    });

    test('are not called free of agents while one in a turn cannot be placed', async () => {
        const workingWith = (agent: ChatInfo) =>
            onGit(inside, () => agentsWorkingIn({ chats: () => [agent], sessions: () => [], folderInside: () => ({ kind: 'unknown' }) }, ['/work/app']));

        await expect(workingWith(chat('chat-live', '/project/app', turn))).rejects.toMatchObject({ code: 'agent-working' });
        expect(await workingWith(chat('chat-idle', '/project/app', { running: true }))).toEqual([]);
    });
});
