import { expect, test } from 'bun:test';
import { Dispatcher } from '../dispatcher.ts';
import { DiscardError, type CheckedDiscard } from '../environments/discard-check.ts';
import type { Environments } from '../environments/environments.ts';
import { environmentArea } from './environment.ts';
import { askOnce, OWNER } from './test-helpers.ts';

/* The area over a project bound to `bound`, with what reached the environment. */
function setup(first: string | null, checking: () => Promise<void> = async () => undefined) {
    let bound = first;
    const reached: string[] = [];
    const environments = {
        onChange: () => () => undefined,
        bindingOf: () => bound,
        serves: () => true,
        offers: () => true,
        isControlling: () => false,
        checkDiscard: async (projectId: string) => {
            const checked = { projectId, environment: bound, together: [projectId] };

            await checking();

            return checked;
        },
        discard: async (_checked: CheckedDiscard, action: string) => {
            reached.push(action);
        },
        controllingStatus: (projectId: string, environment: string, action: string) => ({ projectId, environment, state: 'stopping', busy: true, action }),
        install: (projectId: string, kind: string) => {
            reached.push(`install ${kind}`);

            return { projectId, environment: bound, state: 'running', ready: true };
        }
    } as unknown as Environments;
    const dispatcher = new Dispatcher();

    environmentArea({ environments, folderOf: () => '/work/a', holdersOf: () => [] }).handlers?.(dispatcher);

    return {
        dispatcher,
        reached,
        bind: (environment: string) => {
            bound = environment;
        }
    };
}

const CLIENT = { id: 'a', access: OWNER };

test('rebuilds, removes and installs only in the environment the person was asked about', async () => {
    const { dispatcher, reached } = setup('docker/new');
    const old = { projectId: 'p1', environment: 'docker/old' };
    const changed = { ok: false, error: { code: 'environment-changed' } };

    expect(await askOnce(dispatcher, CLIENT, 'environment.manage', { ...old, action: 'remove' })).toMatchObject(changed);
    expect(await askOnce(dispatcher, CLIENT, 'environment.manage', { ...old, action: 'rebuild' })).toMatchObject(changed);
    expect(await askOnce(dispatcher, CLIENT, 'environment.install', { ...old, kind: 'claude' })).toMatchObject(changed);
    expect(reached).toEqual([]);

    const now = { projectId: 'p1', environment: 'docker/new' };

    expect(await askOnce(dispatcher, CLIENT, 'environment.manage', { ...now, action: 'remove' })).toMatchObject({ ok: true, result: { state: 'stopping' } });
    expect(await askOnce(dispatcher, CLIENT, 'environment.install', { ...now, kind: 'claude' })).toMatchObject({ ok: true });
    expect(reached).toEqual(['remove', 'install claude']);
});

test('rebuilds and removes nothing while work inside would be lost, or once the project went elsewhere during the check', async () => {
    const now = { projectId: 'p1', environment: 'docker/box', action: 'rebuild' };
    const holding = setup('docker/box', async () => {
        throw new DiscardError('environment-holds-work', 'work inside would be lost');
    });

    expect(await askOnce(holding.dispatcher, CLIENT, 'environment.manage', now)).toMatchObject({ ok: false, error: { code: 'environment-holds-work' } });
    expect(holding.reached).toEqual([]);

    const moved = setup('docker/box', async () => moved.bind('docker/other'));

    expect(await askOnce(moved.dispatcher, CLIENT, 'environment.manage', now)).toMatchObject({ ok: false, error: { code: 'environment-changed' } });
    expect(moved.reached).toEqual([]);
});

test('refuses each for a project that runs on the machine by now', async () => {
    const { dispatcher, reached } = setup(null);
    const old = { projectId: 'p1', environment: 'docker/old' };
    const unbound = { ok: false, error: { code: 'environment-not-bound' } };

    expect(await askOnce(dispatcher, CLIENT, 'environment.manage', { ...old, action: 'remove' })).toMatchObject(unbound);
    expect(await askOnce(dispatcher, CLIENT, 'environment.install', { ...old, kind: 'claude' })).toMatchObject(unbound);
    expect(reached).toEqual([]);
});
