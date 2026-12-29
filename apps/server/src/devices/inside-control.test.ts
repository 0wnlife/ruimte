import { describe, expect, test } from 'bun:test';
import type { SpawnOptions, SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { BRIDGE_SCRIPT, BURST_SCRIPT, controlInside, encodeBurst, InsideScrcpyServer, SERVER_COPY_SCRIPT, withinReplay } from './inside-control.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { insidePlaceOn } from './inside-test-helpers.ts';
import { encodeSetClipboard, SCRCPY_PROTOCOL_VERSION } from './scrcpy-protocol.ts';

const ADB = '/opt/android-sdk/platform-tools/adb';
const JAR = '/home/dev/.cache/ruimte/scrcpy-server-v4.1-abc';

function result(stdout: string, code = 0, stderr = ''): SpawnResult {
    return { code, stdout: new TextEncoder().encode(stdout), stderr };
}

function placeOn(fs: FakeProjectFs): InsideDevicePlace {
    fs.seed({ '/workspaces/atlas/README.md': '' });
    return insidePlaceOn(fs, { loginPath: '/usr/bin:/bin' });
}

describe('the screen server inside', () => {
    test('is copied once into the home there, named by its version and bytes', async () => {
        const fs = new FakeProjectFs({ spawn: (argv: readonly string[]) => result(`/home/dev/.cache/ruimte/${argv[4]}`) });
        const server = new InsideScrcpyServer(placeOn(fs), async () => new Uint8Array([1, 2, 3]));

        const first = await server.path();
        expect(await server.path()).toBe(first);

        expect(fs.spawned).toHaveLength(1);
        expect(fs.spawned[0]!.argv[2]).toBe(SERVER_COPY_SCRIPT);
        expect(fs.spawned[0]!.argv[4]).toStartWith(`scrcpy-server-v${SCRCPY_PROTOCOL_VERSION}-`);
        expect(fs.spawned[0]!.options.stdin).toEqual(new Uint8Array([1, 2, 3]));
    });

    test('a copy that failed says why and is tried again at the next use', async () => {
        let fail = true;
        const fs = new FakeProjectFs({ spawn: () => (fail ? result('', 1, 'No space left on device') : result(JAR)) });
        const server = new InsideScrcpyServer(placeOn(fs), async () => new Uint8Array([1]));

        await expect(server.path()).rejects.toThrow('No space left on device');
        fail = false;
        expect(await server.path()).toBe(JAR);
    });
});

describe('a burst of control messages inside', () => {
    test('runs the server and the bridge through adb there, its steps on stdin, and reads what the device answered', async () => {
        const answer = Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2, 0x68, 0x69]).toString('base64');
        const calls: Array<{ argv: readonly string[]; options: SpawnOptions }> = [];
        const fs = new FakeProjectFs({
            spawn: (argv: readonly string[], options: SpawnOptions) => {
                calls.push({ argv, options });
                return argv[2] === SERVER_COPY_SCRIPT ? result(JAR) : result(`${answer}\n`);
            }
        });
        const place = placeOn(fs);
        const control = controlInside(place, new InsideScrcpyServer(place, async () => new Uint8Array([1])), ADB, 'emulator-5554', () => '1afe0001');
        const steps = [{ message: encodeSetClipboard(1n, 'é', true) }];

        const messages = await control({ steps, acks: 1 });

        expect(messages).toEqual([
            { kind: 'ack', sequence: 1n },
            { kind: 'clipboard', text: 'hi' }
        ]);
        const burst = calls[1]!;
        expect(burst.argv.slice(0, 4)).toEqual(['sh', '-c', BURST_SCRIPT, 'ruimte']);
        expect(burst.argv.slice(4)).toEqual([
            '/usr/bin:/bin',
            ADB,
            'emulator-5554',
            JAR,
            '1afe0001',
            SCRCPY_PROTOCOL_VERSION,
            'false',
            '1',
            'false',
            BRIDGE_SCRIPT
        ]);
        expect(burst.options.stdin).toEqual(encodeBurst(steps));
        expect(burst.options.cwd).toBe('/workspaces/atlas');
    });

    test('a burst that failed inside fails with what it said', async () => {
        const fs = new FakeProjectFs({
            spawn: (argv: readonly string[]) => (argv[2] === SERVER_COPY_SCRIPT ? result(JAR) : result('\n', 4, 'The Android screen server did not start'))
        });
        const place = placeOn(fs);
        const control = controlInside(place, new InsideScrcpyServer(place, async () => new Uint8Array([1])), ADB, 'emulator-5554');

        await expect(control({ steps: [] })).rejects.toMatchObject({ code: 'scrcpy-failed', message: 'The Android screen server did not start' });
    });

    test('replays a gesture as it was, and one longer than a burst may last faster, its moves as far apart in proportion', () => {
        const message = new Uint8Array([2]);
        const waits = (...afterMs: number[]): Array<number | undefined> =>
            withinReplay(afterMs.map((ms) => ({ message, afterMs: ms }))).map((step) => step.afterMs);

        expect(waits(0, 16, 500)).toEqual([0, 16, 500]);
        expect(waits(0, 4_000, 12_000)).toEqual([0, 2_000, 6_000]);
    });

    test('hands the bridge a long gesture already shortened, so it ends before the guest kills it', async () => {
        const sent: SpawnOptions[] = [];
        const fs = new FakeProjectFs({
            spawn: (argv: readonly string[], options: SpawnOptions) => {
                sent.push(options);
                return argv[2] === SERVER_COPY_SCRIPT ? result(JAR) : result('\n');
            }
        });
        const place = placeOn(fs);
        const control = controlInside(place, new InsideScrcpyServer(place, async () => new Uint8Array([1])), ADB, 'emulator-5554');
        const message = new Uint8Array([2]);

        await control({ steps: [{ message }, { message, afterMs: 32_000 }], video: true });

        expect(sent[1]!.stdin).toEqual(encodeBurst([{ message }, { message, afterMs: 8_000 }]));
    });

    test('frames each step with its wait and its length', () => {
        expect(encodeBurst([{ message: new Uint8Array([11]), afterMs: 16 }, { message: new Uint8Array([4, 5]) }])).toEqual(
            new Uint8Array([0, 0, 0, 16, 0, 0, 0, 1, 11, 0, 0, 0, 0, 0, 0, 0, 2, 4, 5])
        );
    });
});
