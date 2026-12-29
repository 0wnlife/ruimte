import { expect, test } from 'bun:test';
import type { Environments } from '../environments/environments.ts';
import type { InsideLocation } from '../environments/location.ts';
import { gitPlaceOf } from './inside-places.ts';

const BOX = { environment: 'docker/container', instance: 'box' };

/* Environments where only `in1` lives in an instance, noting which place each git request was looked up in. */
function placesAsked() {
    const asked: Array<InsideLocation | null> = [];
    const environments = {
        locationOf: (projectId: string) => (projectId === 'in1' ? BOX : null),
        files: {
            lookupAt: (location: InsideLocation | null) => {
                asked.push(location);

                return { kind: 'not-ready', reason: 'the container is stopped' };
            }
        }
    } as unknown as Environments;

    return { asked, placeOf: gitPlaceOf(environments) };
}

test('a git request runs where the project it names lives, whatever location it adds', async () => {
    const { asked, placeOf } = placesAsked();

    expect(await placeOf({ cwd: '/workspaces/app', projectId: 'in1' })).toMatchObject({ kind: 'not-ready', reason: 'the container is stopped' });
    await placeOf({ cwd: '/home/me/app', projectId: 'here' });
    await placeOf({ cwd: '/home/me/app', projectId: 'here', location: BOX });
    expect(asked).toEqual([BOX, null, null]);
});

test('a request without a project runs in the instance it names, and on the machine only when it names none', async () => {
    const { asked, placeOf } = placesAsked();

    await placeOf({ location: { ...BOX, title: 'Box' } });
    await placeOf({ cwd: '/home/me/app' });
    expect(asked).toEqual([BOX, null]);
});
