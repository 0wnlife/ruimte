import type { ServerFrame } from '@ruimte/contracts';
import type { ByteSources } from '../bytes/read-bytes.ts';
import { hostFs } from '../disk/host-fs.ts';
import type { Dispatcher } from '../dispatcher.ts';
import { InsideCopies } from '../fs/inside-copies.ts';
import type { InsidePlaces } from '../fs/inside-place.ts';
import { InsideWatcher } from '../fs/inside-watch.ts';
import type { LanguageHost } from '../language/host.ts';
import type { ClientAccess } from '../wire.ts';
import type { InsideFiles } from './fs.ts';
import type { GitDeps } from './git.ts';
import type { SessionDeps } from './session.ts';

/* The session handlers over a manager: no CLI has a login, no node runs on another machine, and a kill owes nothing. */
export function sessionDepsWith(manager: SessionDeps['manager'], overrides: Partial<Omit<SessionDeps, 'manager'>> = {}): SessionDeps {
    return {
        manager,
        beforeKill: async () => undefined,
        logins: { commandOf: () => undefined, nameOf: (kind) => kind },
        machineOf: () => null,
        ...overrides
    };
}

/* A machine home that holds no state of its own, so nothing under any path is refused. */
export const HOME_WITHOUT_STATE: GitDeps['machineHome'] = {
    refuse: async () => undefined,
    refuseHolding: async () => undefined,
    stateWithin: async () => []
};

/* A machine whose projects all run on it, so no path exists only inside an environment. */
export const NOTHING_INSIDE: InsidePlaces = {
    ownPathOf: async (path) => path,
    placeOf: async () => null,
    wholePlaceOf: async () => null,
    projectPlaceOf: async () => null,
    heldPlaceOf: async () => null,
    nameOf: () => ({ kind: 'here' }),
    runsInside: () => false,
    rootsOf: () => []
};

export function noInsideFiles(): InsideFiles {
    return {
        places: NOTHING_INSIDE,
        watcher: new InsideWatcher({ places: NOTHING_INSIDE, work: { onMove: () => () => undefined } }),
        copies: new InsideCopies({ home: '/ruimte-home' })
    };
}

/* The git handlers over what a test names; a service it names nothing for fails the test that reaches it. */
export function gitDepsWith(overrides: Partial<GitDeps> = {}): GitDeps {
    return {
        places: { ownPathOf: async (path) => path },
        placeOf: async () => ({ kind: 'ready', fs: hostFs }),
        worktrees: {} as never,
        sets: {} as never,
        tests: { describeAll: async (worktrees) => [...worktrees] },
        merges: {} as never,
        origins: { draft: async () => null, committed: async () => undefined, resumed: async () => false },
        statuses: {} as never,
        providers: {} as never,
        textModels: { choice: () => null, prepare: async () => null },
        machineHome: HOME_WITHOUT_STATE,
        bundles: {} as never,
        checkpoints: {} as never,
        ignoredCopies: {} as never,
        ports: { describeAll: (worktrees) => [...worktrees] } as GitDeps['ports'],
        workingAgents: async () => [],
        folderOf: async () => null,
        untrusted: () => false,
        untrustFolder: async () => undefined,
        oneShotPlace: { cwdFor: async (folder) => folder },
        ...overrides
    };
}

/* What `bytes.read` serves over what a test names; every other lookup finds nothing. */
export function byteSourcesWith(overrides: Partial<ByteSources> = {}): ByteSources {
    return {
        attachment: async () => null,
        projectIcon: async () => null,
        file: async () => null,
        archiveEntry: async () => {
            throw new Error('This test names no archive');
        },
        bundle: async () => null,
        bundleRead: async () => undefined,
        artifact: async () => null,
        viewIcon: async () => null,
        designPage: () => null,
        designPageSent: () => undefined,
        ...overrides
    };
}

/* A machine with no language server running: a file is moved, made and deleted as asked, and no server proposes an edit. */
export const NO_LANGUAGE_SERVERS: Pick<LanguageHost, 'renameFiles' | 'createFiles' | 'deleteFiles' | 'saved'> = {
    renameFiles: async (_clientId, _projectId, _from, _to, _edits, file) => {
        await file.move();
        return [];
    },
    createFiles: async (_clientId, _projectId, _path, _directory, _edits, file) => {
        await file.move();
        return [];
    },
    deleteFiles: async (_clientId, _projectId, _path, _edits, file) => {
        await file.move();
        return [];
    },
    saved: async () => undefined
};

/* A client that presented the local secret: the app on this machine, or `ruimte login`. */
export const OWNER: ClientAccess = { reachability: 'loopback', sessionId: null };

/* A client the machine let in through the account, which is not its owner. */
export const GUEST: ClientAccess = { reachability: 'lan', sessionId: 'session-1' };

/* Asks as a client and answers the first frame that comes back. */
export async function askOnce(dispatcher: Dispatcher, client: { id: string; access?: ClientAccess }, type: string, payload: unknown): Promise<ServerFrame> {
    const frames: ServerFrame[] = [];
    await dispatcher.handle({ ...client, send: (frame) => frames.push(frame) }, JSON.stringify({ id: 'request', type, payload }));
    return frames[0]!;
}
