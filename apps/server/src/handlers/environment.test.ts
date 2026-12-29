import { expect, test } from 'bun:test';
import { Dispatcher } from '../dispatcher.ts';
import type { Environments } from '../environments/environments.ts';
import { SharedSet } from '../environments/shared-set.ts';
import { environmentArea } from './environment.ts';
import { askOnce, GUEST, OWNER } from './test-helpers.ts';

/* The area over a project bound to `bound`, with what reached the environment. */
function setup(bound: string | null) {
    const reached: string[] = [];
    const environments = {
        onChange: () => () => undefined,
        bindingOf: () => bound,
        serves: () => true,
        offers: () => true,
        isControlling: () => false,
        control: async (_projectId: string, action: string) => {
            reached.push(action);
        },
        controllingStatus: (projectId: string, environment: string, action: string) => ({ projectId, environment, state: 'stopping', busy: true, action }),
        install: (projectId: string, kind: string) => {
            reached.push(`install ${kind}`);

            return { projectId, environment: bound, state: 'running', ready: true };
        }
    } as unknown as Environments;
    const dispatcher = new Dispatcher();

    const shared = new SharedSet({ home: '/home/me', env: {}, platform: 'linux', ruimteHome: '/home/me/.ruimte', accounts: () => [] });

    environmentArea({ environments, shared, folderOf: (projectId) => (projectId === 'p1' ? '/work/a' : null), holdersOf: () => [] }).handlers?.(dispatcher);

    return { dispatcher, reached };
}

const CLIENT = { id: 'a', access: OWNER };

test('only the owner reads or changes what is copied, for the machine or a project it knows', async () => {
    const { dispatcher } = setup(null);
    const onOf = (answer: unknown, id: string) =>
        (answer as { result: { items: { id: string; on: boolean; machine?: boolean }[] } }).result.items.find((item) => item.id === id);

    expect(onOf(await askOnce(dispatcher, CLIENT, 'environment.setCopy', { projectId: 'p1', id: 'ssh', on: false }), 'ssh')).toMatchObject({
        on: false,
        machine: true
    });
    expect(onOf(await askOnce(dispatcher, CLIENT, 'environment.copies', { projectId: null }), 'ssh')).toMatchObject({ on: true });
    expect(await askOnce(dispatcher, CLIENT, 'environment.copies', { projectId: 'gone' })).toMatchObject({ ok: false, error: { code: 'project-not-found' } });

    for (const [type, more] of [
        ['environment.copies', {}],
        ['environment.setCopy', { id: 'aws', on: true }],
        ['environment.addCopy', { path: '/home/me/notes' }],
        ['environment.removeCopy', { id: 'own:notes' }]
    ] as const) {
        expect(await askOnce(dispatcher, { id: 'b', access: GUEST }, type, { projectId: null, ...more } as never)).toMatchObject({ ok: false });
    }
});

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

test('refuses each for a project that runs on the machine by now', async () => {
    const { dispatcher, reached } = setup(null);
    const old = { projectId: 'p1', environment: 'docker/old' };
    const unbound = { ok: false, error: { code: 'environment-not-bound' } };

    expect(await askOnce(dispatcher, CLIENT, 'environment.manage', { ...old, action: 'remove' })).toMatchObject(unbound);
    expect(await askOnce(dispatcher, CLIENT, 'environment.install', { ...old, kind: 'claude' })).toMatchObject(unbound);
    expect(reached).toEqual([]);
});
