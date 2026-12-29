import { expect, test } from 'bun:test';
import { projectKey } from '../disk/place-key.ts';
import { ReadySignal } from './ready-signal.ts';

test('tells only what changed, until a listener lets go', () => {
    const signal = new ReadySignal();
    const heard: [string, boolean, boolean][] = [];
    const key = projectKey('p1');
    const letGo = signal.onReadyChange((changed, ready) => heard.push([changed, ready, signal.isReady(changed)]));

    signal.set(key, false);
    signal.set(key, true);
    signal.set(key, true);
    signal.set(key, false);
    letGo();
    signal.set(key, true);

    expect(heard).toEqual([
        [key, true, true],
        [key, false, false]
    ]);
    expect(signal.isReady(projectKey('p2'))).toBe(false);
});
