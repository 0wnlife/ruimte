import { describe, expect, spyOn, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ManualClock } from '@adecore/agents/testing';
import { emptyCanvasView, isUnlistedView } from '@ruimte/contracts';
import { runStop } from './area.ts';
import { ensureScratchProject } from './chat/scratch-project.ts';
import { projectOverlays } from './projects/overlays.ts';
import { OUTSIDE_CHECKOUT, projectLinks } from './projects/project-file-test-helpers.ts';
import { ProjectStore } from './projects/project-store.ts';
import { tempHomes } from './temp-home-test-helpers.ts';
import { chatNode } from './testing/canvas-content.ts';
import { testRuntime, testSeams } from './testing/test-seams.ts';
import { wireDaemon } from './wire-daemon.ts';

const homeOf = tempHomes('ruimte-wire-daemon-');

async function wiredDaemon(clock = new ManualClock()) {
    const home = join(await homeOf(), 'home');
    return wireDaemon({ runtime: testRuntime(home), launcher: 'standalone', seams: testSeams({ home, clock }), shutdown: async () => undefined });
}

describe('wireDaemon', () => {
    test('wires every bundle over the seams it is given, and the seams are what the services run on', async () => {
        const home = join(await homeOf(), 'home');
        const seams = testSeams({ home, clock: new ManualClock() });
        const wired = await wireDaemon({ runtime: testRuntime(home), launcher: 'standalone', seams, shutdown: async () => undefined });

        try {
            // The user's default shell may be zsh, which opens a real editor socket even with a fake PTY.
            await wired.bundles.agents.sessions.create({ sessionId: 'term-1', cols: 80, rows: 24, shell: '/bin/sh', cwd: home });

            expect(seams.fakes.adapter.spawned).toHaveLength(1);
            expect(seams.fakes.adapter.forSession('term-1').options.env.RUIMTE_EDITOR_SOCKET).toBeUndefined();

            // The one list of areas answers requests, and the host of the agent tools is the one the bundles hold.
            const frames: unknown[] = [];
            await wired.dispatcher.handle(
                { id: 'client-1', send: (frame) => frames.push(frame) },
                JSON.stringify({ id: 'r', type: 'server.ping', payload: {} })
            );
            expect(frames[0]).toMatchObject({ id: 'r', ok: true });
            expect(wired.bundles.agentHost.tasks).toBe(wired.bundles.work.tasks.host);
        } finally {
            await wired.bundles.agents.sessions.killAllSettled();
            await wired.stop();
        }
    });

    test('fills every field of the host of the agent tools, the optional ones too, so no tool answers that its service is missing', async () => {
        const wired = await wiredDaemon();

        try {
            const host = Object.entries(wired.bundles.agentHost);

            expect(host.filter(([, service]) => service === undefined).map(([field]) => field)).toEqual([]);
            expect(host.map(([field]) => field).sort()).toEqual([
                'agentImages',
                'agents',
                'artifacts',
                'browsers',
                'chatFinder',
                'chatPrompts',
                'chatThreads',
                'checkouts',
                'computer',
                'context',
                'databases',
                'designs',
                'devices',
                'diagrams',
                'drawings',
                'endSession',
                'extensions',
                'forks',
                'hiddenAgents',
                'hosts',
                'language',
                'launches',
                'lineage',
                'machine',
                'mainCanvases',
                'messages',
                'planLimits',
                'plans',
                'projects',
                'proposals',
                'providerInstalls',
                'reach',
                'remote',
                'requests',
                'routines',
                'secrets',
                'snoozes',
                'startClaims',
                'starts',
                'talk',
                'tasks',
                'templates',
                'terminals',
                'tunnels',
                'untrusted',
                'viewImages',
                'visuals',
                'worktrees'
            ]);
        } finally {
            await wired.stop();
        }
    });

    test('is wired from the clock of the seams, never the system clock', async () => {
        const clock = new ManualClock();
        const wired = await wiredDaemon(clock);

        try {
            clock.advance(60_000);
            await wired.bundles.stores.notices.put({ projectId: 'p', targetId: 'chat-1', from: 'chat-2', fromTitle: 'Other', text: 'hi' });
            expect(wired.bundles.stores.notices.waiting('chat-1')[0]?.createdAt).toBe(clock.now());
        } finally {
            await wired.stop();
        }
    });

    test('tells a fatal report what to leave out as soon as it is known, before the wiring that could crash after it', async () => {
        const home = join(await homeOf(), 'home');
        const told: string[] = [];
        const base = testSeams({ home, clock: new ManualClock() });
        const seams = testSeams(
            { home, clock: new ManualClock() },
            {
                accounts: (input) => {
                    told.push('providers');

                    return base.accounts(input);
                },
                git: {
                    ...base.git,
                    worktrees: (input) => {
                        told.push('git');

                        return base.git.worktrees(input);
                    }
                },
                redactions: {
                    secret: (secret) => void told.push(`secret ${secret.length > 0}`),
                    projects: (source) => void told.push(`projects ${typeof source.known}`)
                }
            }
        );
        const wired = await wireDaemon({ runtime: testRuntime(home), launcher: 'standalone', seams, shutdown: async () => undefined });

        try {
            expect(told.slice(0, 4)).toEqual(['secret true', 'providers', 'projects function', 'git']);
        } finally {
            await wired.stop();
        }
    });

    test('writes the chats before the first await of a stop', async () => {
        const wired = await wiredDaemon();
        const persist = spyOn(wired.bundles.agents.chats, 'persistAllSync');

        try {
            const stopping = wired.stop();

            expect(persist).toHaveBeenCalledTimes(1);

            await stopping;
        } finally {
            persist.mockRestore();
        }
    });

    test('reads an extension node to an agent from the extension that draws it', async () => {
        const wired = await wiredDaemon();
        const nodeContext = spyOn(wired.bundles.extensions.host, 'nodeContext').mockResolvedValue([{ text: 'Lap 3 of 10' }, { text: 'Leader: Ada' }]);

        try {
            const reading = await wired.bundles.agents.context.answerSource(
                'chat-1',
                { id: 'race', kind: 'extension', title: 'Race', extension: { id: 'racing', type: 'board', data: { lap: 3 } } },
                null,
                null
            );

            expect(reading.text).toBe('Lap 3 of 10\nLeader: Ada');
            expect(nodeContext).toHaveBeenCalledWith('racing', 'board', { lap: 3 });
        } finally {
            nodeContext.mockRestore();
            await wired.stop();
        }
    });

    test('starts in the order the app needs: interrupted moves and old hidden chats before the socket, the open work before the outbox, the lid last', async () => {
        const wired = await wiredDaemon();
        const { chatMover, projects, work, routines, processes, power } = wired.bundles;
        const started: string[] = [];
        const told = (name: string) => () => void started.push(name);
        const spies = [
            spyOn(chatMover, 'repair').mockImplementation(async () => (told('chat moves')(), [])),
            spyOn(projects.store.hiddenAgents, 'all').mockImplementation(() => (told('hidden chats')(), [])),
            spyOn(work.tasks, 'recover').mockImplementation(async () => told('tasks')()),
            spyOn(work.peerTasks, 'recover').mockImplementation(async () => told('peer tasks')()),
            spyOn(routines.routines, 'start').mockImplementation(async () => told('routines')()),
            spyOn(work.worker, 'start').mockImplementation(told('outbox')),
            spyOn(work.endChildren, 'start').mockImplementation(told('end children')),
            spyOn(processes.selfUpdate, 'start').mockImplementation(told('self update')),
            spyOn(power.keepAwake, 'check').mockImplementation(told('keep awake')),
            spyOn(power.closedLid, 'start').mockImplementation(async () => told('closed lid')())
        ];

        try {
            await wired.start({ port: 0, requestStop: () => undefined, serve: told('serve') });

            expect(started).toEqual([
                'chat moves',
                'hidden chats',
                'serve',
                'tasks',
                'peer tasks',
                'routines',
                'outbox',
                'end children',
                'self update',
                'keep awake',
                'closed lid'
            ]);
        } finally {
            for (const spy of spies) {
                spy.mockRestore();
            }
            await wired.stop();
        }
    });

    test('stops in main order: the database connections, then the templates, then the database agents; the usage counts, then the plan limits, then the error reports', async () => {
        const wired = await wiredDaemon();
        const ran: string[] = [];
        const recorded = wired.areas.map((area) => ({ ...area, stop: area.stop?.map((step) => ({ ...step, run: () => void ran.push(step.label) })) }));

        try {
            await runStop(recorded, () => undefined);

            const watched = [
                'Closing database connections',
                'Closing templates',
                'Closing database agents',
                'Stopping the database helper',
                'Writing the usage counts',
                'Writing the plan limits',
                'Sending error reports',
                'Closing direct channels'
            ];
            expect(ran.filter((label) => watched.includes(label))).toEqual(watched);
        } finally {
            await wired.stop();
        }
    });
});

describe('at the start of the machine', () => {
    /* A home whose Chats holds a chat on the main canvas `both` itself, as a machine that stopped left it. */
    async function homeWithGround(): Promise<{ home: string; chats: string; ground: { projectId: string; viewId: string } }> {
        const home = join(await homeOf(), 'home');
        const store = new ProjectStore(home, projectLinks(), projectOverlays(home));
        const { projectId } = await ensureScratchProject(store, OUTSIDE_CHECKOUT.insideCheckout);
        const view = { ...emptyCanvasView('ground', 'Main canvas'), nodes: [chatNode('chat-itself', 'Lead', 0)], mainCanvas: 'both' };
        await store.mutate(projectId, (content) => ({ content: { ...content, views: [view] }, result: null }));
        store.closeAll();

        return { home, chats: store.scratchFolder, ground: { projectId, viewId: 'ground' } };
    }

    async function wiredOver(home: string) {
        const seams = testSeams({ home, clock: new ManualClock() });

        return await wireDaemon({ runtime: testRuntime(home), launcher: 'standalone', seams, shutdown: async () => undefined });
    }

    test('a canvas in Chats whose main canvas is gone is shown again, with what stands on it', async () => {
        const { home, ground } = await homeWithGround();
        await writeFile(join(home, 'main-canvases.json'), 'not json');
        const wired = await wiredOver(home);

        try {
            const { views } = await wired.bundles.projects.store.read(ground.projectId);
            expect(views).toMatchObject([{ id: 'ground', nodes: [{ id: 'chat-itself' }] }]);
            expect(views.some((view) => isUnlistedView(view))).toBe(false);
        } finally {
            await wired.stop();
        }
    });

    test('a main canvas keeps its canvas in Chats while the file of Chats cannot be read', async () => {
        const { home, chats, ground } = await homeWithGround();
        const members = ['a', 'b'].map((viewId) => ({ projectId: 'shop', viewId, x: 0, y: 0 }));
        const kept = [{ id: 'both', rev: 3, members, ground }];
        const file = join(home, 'main-canvases.json');
        await writeFile(file, JSON.stringify({ mainCanvases: kept }));
        await writeFile(join(chats, '.ruimte', 'private', 'project.json'), 'not json');
        const wired = await wiredOver(home);

        try {
            expect(wired.bundles.projects.mainCanvases.list()).toEqual(kept);
            expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ mainCanvases: kept });
        } finally {
            await wired.stop();
        }
    });
});
