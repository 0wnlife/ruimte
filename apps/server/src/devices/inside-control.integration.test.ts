import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { concatBytes } from './device-test-helpers.ts';
import { BRIDGE_SCRIPT, BURST_SCREEN, BURST_SCRIPT, encodeBurst, type ControlStep } from './inside-control.ts';
import { controlMessages, encodeSetClipboard, SCRCPY_PROTOCOL_VERSION } from './scrcpy-protocol.ts';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

/* What opens a video socket: the dummy byte, H.264, and the header of a session of this size. */
function videoOpening(width: number, height: number): Uint8Array {
    const bytes = new Uint8Array(17);
    const view = new DataView(bytes.buffer);
    view.setUint32(1, 0x68323634);
    view.setUint32(5, 0x80000000);
    view.setUint32(9, width);
    view.setUint32(13, height);
    return bytes;
}

/* A screen server on a loopback port: its first socket opens with `opening`, and `onControl` gets what the last one is sent. */
async function screenServer(opening: Uint8Array, sockets: number, onControl: (chunk: Uint8Array, socket: Socket) => void): Promise<number> {
    let opened = 0;
    const open = new Set<Socket>();
    const server: Server = createServer((socket) => {
        opened += 1;
        open.add(socket);
        socket.on('error', () => undefined);
        if (opened === 1) {
            socket.write(opening);
        }
        if (opened === sockets) {
            // Bytes, since no encoding is set on the socket.
            socket.on('data', (chunk) => onControl(chunk as Buffer, socket));
        }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
        open.forEach((socket) => socket.destroy());
        await new Promise((resolve) => server.close(resolve));
    });
    return (server.address() as { port: number }).port;
}

async function run(argv: string[], stdin: Uint8Array, env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = Bun.spawn(argv, { stdin, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
}

function bridge(port: number, steps: readonly ControlStep[], env: Record<string, string>): ReturnType<typeof run> {
    return run([process.execPath, '-e', BRIDGE_SCRIPT], encodeBurst(steps), { RUIMTE_PORT: String(port), ...env });
}

describe('the bridge to the screen server', () => {
    test('scales a touch to the size the video opens with', async () => {
        const received: Uint8Array[] = [];
        const port = await screenServer(videoOpening(1080, 2400), 2, (chunk) => received.push(new Uint8Array(chunk)));
        const steps = controlMessages({ kind: 'multiPointer', phase: 'down', first: { x: 0.5, y: 0.5 }, second: { x: 1, y: 1 } }, BURST_SCREEN).map(
            (message) => ({ message })
        );

        const ran = await bridge(port, steps, { RUIMTE_VIDEO: 'true' });

        expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: 0, stderr: '' });
        const bytes = concatBytes(...received);
        const touches = [0, 32].map((at) => {
            const view = new DataView(bytes.buffer, at, 32);
            return { x: view.getInt32(10), y: view.getInt32(14), width: view.getUint16(18), height: view.getUint16(20) };
        });
        expect(touches).toEqual([
            { x: 540, y: 1200, width: 1080, height: 2400 },
            { x: 1079, y: 2399, width: 1080, height: 2400 }
        ]);
    });

    test('hands back what the device answered once it acknowledged the clipboard', async () => {
        const ack = new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 7]);
        const port = await screenServer(new Uint8Array([0]), 1, (_chunk, socket) => socket.write(ack));

        const ran = await bridge(port, [{ message: encodeSetClipboard(7n, 'é', true) }], { RUIMTE_VIDEO: 'false', RUIMTE_ACKS: '1' });

        expect(ran.code).toBe(0);
        expect(new Uint8Array(Buffer.from(ran.stdout.trim(), 'base64'))).toEqual(ack);
    });
});

describe.skipIf(process.platform === 'win32')('a burst through adb', () => {
    /* An adb that writes down what it was asked, forwards to `port` and runs a server that stays until it is killed. */
    async function fakeAdb(port: number | null): Promise<{ adb: string; calls(): Promise<string[]> }> {
        const folder = await mkdtemp(join(tmpdir(), 'ruimte-burst-'));
        cleanups.push(() => rm(folder, { recursive: true, force: true }));
        const adb = join(folder, 'adb');
        const log = join(folder, 'calls');
        await writeFile(
            adb,
            `#!/bin/sh
shift 2
echo "$*" >>'${log}'
case "$*" in
  'forward tcp:0 '*) echo '${port ?? ''}';;
  *app_process*) echo "server $$" >>'${log}'; exec sleep 600;;
esac
`
        );
        await chmod(adb, 0o755);
        return { adb, calls: async () => (await readFile(log, 'utf8')).trim().split('\n') };
    }

    function burst(adb: string, script: string): ReturnType<typeof run> {
        return run(
            ['sh', '-c', BURST_SCRIPT, 'ruimte', '', adb, 'emulator-5554', '/jar', '1afe0001', SCRCPY_PROTOCOL_VERSION, 'false', '0', 'false', script],
            encodeBurst([{ message: new Uint8Array([11]) }])
        );
    }

    test('leaves no server, port or file behind, whether the bridge worked or not', async () => {
        for (const script of [BRIDGE_SCRIPT, 'process.exit(6)']) {
            const port = await screenServer(new Uint8Array([0]), 1, () => undefined);
            const { adb, calls } = await fakeAdb(port);

            const ran = await burst(adb, script);

            expect(ran.code).toBe(script === BRIDGE_SCRIPT ? 0 : 6);
            const asked = await calls();
            expect(asked).toContain(`forward --remove tcp:${port}`);
            expect(asked.at(-1)).toBe('shell rm -f /data/local/tmp/ruimte-scrcpy-1afe0001.jar');
            const server = asked.find((line) => line.startsWith('server '))?.split(' ')[1];
            if (server !== undefined) {
                expect(() => process.kill(Number(server), 0)).toThrow();
            }
        }
    });

    test('removes the file it pushed when no port was forwarded', async () => {
        const { adb, calls } = await fakeAdb(null);

        const ran = await burst(adb, BRIDGE_SCRIPT);

        expect({ code: ran.code, stderr: ran.stderr.trim() }).toEqual({ code: 3, stderr: 'adb did not name the port it forwarded' });
        expect(await calls()).toEqual([
            'push /jar /data/local/tmp/ruimte-scrcpy-1afe0001.jar',
            'forward tcp:0 localabstract:scrcpy_1afe0001',
            'shell rm -f /data/local/tmp/ruimte-scrcpy-1afe0001.jar'
        ]);
    });
});
