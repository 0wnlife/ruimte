import { afterEach, describe, expect, test } from 'bun:test';
import type { EnvironmentStatus } from '@ruimte/contracts';
import { environmentStatusOf, offeredActions, orderedEnvironments, providedActions, useEnvironments } from './state';

function status(patch: Partial<EnvironmentStatus> = {}): EnvironmentStatus {
    return { projectId: 'p1', environment: 'docker/container', state: 'stopped', ready: false, ...patch };
}

afterEach(() => {
    useEnvironments.setState({ statuses: {}, listed: {} });
});

describe('offeredActions', () => {
    test('offers nothing while the project runs on the machine or nothing is known', () => {
        expect([...offeredActions(null)]).toEqual([]);
        expect([...offeredActions(status({ environment: null, state: 'running' }))]).toEqual([]);
    });

    test('follows the state of a bound environment', () => {
        expect([...offeredActions(status({ state: 'stopped' }))]).toEqual(['start']);
        expect([...offeredActions(status({ state: 'starting' }))]).toEqual(['stop']);
        expect([...offeredActions(status({ state: 'running' }))]).toEqual(['stop', 'restart']);
        expect([...offeredActions(status({ state: 'stopping' }))]).toEqual([]);
        expect([...offeredActions(status({ state: 'failed' }))]).toEqual(['start', 'restart']);
        expect([...offeredActions(status({ state: 'unknown' }))]).toEqual(['start', 'stop', 'restart']);
    });

    test('offers a rebuild or removal only where the provider has one, and never while it starts or stops', () => {
        const provided = new Set(['rebuild', 'remove'] as const);
        expect([...offeredActions(status({ state: 'running' }), provided)]).toEqual(['stop', 'restart', 'rebuild', 'remove']);
        expect([...offeredActions(status({ state: 'stopped' }), new Set(['remove'] as const))]).toEqual(['start', 'remove']);
        expect([...offeredActions(status({ state: 'starting' }), provided)]).toEqual(['stop']);
        expect([...offeredActions(status({ state: 'stopping' }), provided)]).toEqual([]);
        expect([...offeredActions(status({ environment: null }), provided)]).toEqual([]);
    });

    test('offers nothing while the machine runs a start or stop, which it would refuse', () => {
        expect([...offeredActions(status({ state: 'starting', busy: true }))]).toEqual([]);
    });
});

describe('orderedEnvironments', () => {
    test('puts the fitting ones first and keeps the machine order within each part', () => {
        const listed = ['a/one', 'b/two', 'c/three', 'd/four'].map((id) => ({ id, title: id, description: '' }));
        expect(orderedEnvironments(listed, ['d/four', 'b/two']).map((environment) => environment.id)).toEqual(['b/two', 'd/four', 'a/one', 'c/three']);
    });
});

describe('useEnvironments', () => {
    test('keeps a status per machine and project, and forgets a machine', () => {
        useEnvironments.getState().setStatus('m1', status());
        useEnvironments.getState().setStatus('m2', status({ state: 'running' }));
        expect(environmentStatusOf('m1', 'p1')?.state).toBe('stopped');
        expect(environmentStatusOf('m2', 'p1')?.state).toBe('running');
        useEnvironments.getState().forget('m1');
        expect(environmentStatusOf('m1', 'p1')).toBeNull();
        expect(environmentStatusOf('m2', 'p1')?.state).toBe('running');
    });

    test('reads what a listed environment provides, and nothing for one the machine did not list', () => {
        useEnvironments.getState().setListed('m1', [{ id: 'docker/container', title: 'Docker', description: '', actions: ['remove'] }]);
        expect([...providedActions('m1', 'docker/container')]).toEqual(['remove']);
        expect([...providedActions('m1', 'other/box')]).toEqual([]);
        expect([...providedActions('m2', 'docker/container')]).toEqual([]);
        useEnvironments.getState().forget('m1');
        expect([...providedActions('m1', 'docker/container')]).toEqual([]);
    });
});
