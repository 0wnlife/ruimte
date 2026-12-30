import { describe, expect, test } from 'bun:test';
import type { DeviceInput } from '@ruimte/contracts';
import { AdbShellSource } from './adb-shell-source.ts';
import { DISPLAY_SIZE_SCRIPT } from './android-tree.ts';
import type { ControlBurst, InsideControl } from './inside-control.ts';
import { encodeGetClipboard, type ScrcpyDeviceMessage } from './scrcpy-protocol.ts';

const KEY_A = 0x04;
const KEY_LEFT_CONTROL = 0xe0;

interface Fixture {
    source: AdbShellSource;
    scripts: string[];
    /* What each script of the shell got on its stdin. */
    typed: string[];
    bursts: ControlBurst[];
    advance(ms: number): void;
    /* Turns the screen to this size, as the window manager says it from then on. */
    turn(width: number, height: number): void;
}

/* A device inside: `answer` is what its shell says to a script, `control` what a burst of the screen server answers, or no server at all. */
function fixture(
    options: { answer?: (script: string) => string; control?: ((burst: ControlBurst) => ScrcpyDeviceMessage[]) | null; shellMs?: number } = {}
): Fixture {
    const scripts: string[] = [];
    const typed: string[] = [];
    const bursts: ControlBurst[] = [];
    let now = 1000;
    let size = '1081x2401';
    const answer = options.answer ?? (() => '');
    const respond = options.control === undefined ? () => [] : options.control;
    const control: InsideControl | null =
        respond === null
            ? null
            : async (burst) => {
                  bursts.push(burst);
                  return respond(burst);
              };
    const source = new AdbShellSource(
        async (script, stdin) => {
            scripts.push(script);
            if (stdin !== undefined) {
                typed.push(stdin);
            }
            // A shell inside takes a round trip, which is no part of a gesture.
            now += options.shellMs ?? 0;
            return script === DISPLAY_SIZE_SCRIPT ? `  Display: mDisplayId=0 (organized)\n    init=1081x2401 420dpi cur=${size} app=${size}\n` : answer(script);
        },
        { control, now: () => now }
    );
    return {
        source,
        scripts,
        typed,
        bursts,
        advance: (ms) => {
            now += ms;
        },
        turn: (width, height) => {
            size = `${width}x${height}`;
        }
    };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
    return promise.then(
        () => undefined,
        (error: unknown) => (error as { code?: string }).code
    );
}

/* Acknowledges every clipboard write of a burst, as the server does once it set the clipboard. */
function acknowledging(burst: ControlBurst): ScrcpyDeviceMessage[] {
    return burst.messages.flatMap((message) =>
        message[0] === 9 ? [{ kind: 'ack' as const, sequence: new DataView(message.buffer, message.byteOffset).getBigUint64(1) }] : []
    );
}

describe('the input of a device inside', () => {
    test('a tap, a long press and a swipe keep the time the finger took', async () => {
        const { source, scripts, advance } = fixture();

        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.5 });
        advance(60);
        await source.input({ kind: 'pointer', phase: 'up', x: 0.5, y: 0.5 });
        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.5 });
        advance(800);
        await source.input({ kind: 'pointer', phase: 'up', x: 0.502, y: 0.5 });
        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.8 });
        advance(300);
        await source.input({ kind: 'pointer', phase: 'move', x: 0.5, y: 0.5 });
        await source.input({ kind: 'pointer', phase: 'up', x: 0.5, y: 0.2 });

        expect(scripts.filter((script) => script !== DISPLAY_SIZE_SCRIPT)).toEqual([
            'input tap 540 1200',
            'input swipe 540 1200 540 1200 800',
            'input swipe 540 1920 540 480 300'
        ]);
    });

    test('a tap stays a tap however long the shell takes to say the size of the screen', async () => {
        const { source, scripts, advance } = fixture({ shellMs: 900 });

        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.5 });
        advance(60);
        await source.input({ kind: 'pointer', phase: 'up', x: 0.5, y: 0.5 });

        expect(scripts.at(-1)).toBe('input tap 540 1200');
    });

    test('counts in the screen as it is turned at each gesture', async () => {
        const { source, scripts, turn } = fixture();
        const tap = async (): Promise<string | undefined> => {
            await source.input({ kind: 'pointer', phase: 'down', x: 0.75, y: 0.5 });
            await source.input({ kind: 'pointer', phase: 'up', x: 0.75, y: 0.5 });
            return scripts.at(-1);
        };

        expect(await tap()).toBe('input tap 810 1200');
        turn(2401, 1081);
        expect(await tap()).toBe('input tap 1800 540');
    });

    test('a gesture dropped before the finger comes up never reaches the device', async () => {
        const { source, scripts } = fixture();

        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.8 });
        await source.input({ kind: 'pointer', phase: 'move', x: 0.5, y: 0.5 });
        source.cancel();

        expect(scripts).toEqual([]);
    });

    test('every button the machine presses, the swipe home as home', async () => {
        const { source, scripts } = fixture();

        for (const button of ['back', 'home', 'swipeHome', 'appSwitcher', 'lock', 'power', 'volumeUp', 'volumeDown', 'playPause', 'siri'] as const) {
            await source.input({ kind: 'button', button });
        }

        expect(scripts.map((script) => script.replace('input keyevent ', ''))).toEqual(['4', '3', '3', '187', '26', '26', '24', '25', '85', '219']);
    });

    test('every key the machine knows, several as one chord', async () => {
        const { source, scripts } = fixture();

        await source.keys([0x3a]);
        await source.keys([0x4a]);
        await source.keys([KEY_LEFT_CONTROL, KEY_A]);

        expect(scripts).toEqual(['input keyevent 131', 'input keyevent 122', 'input keycombination 113 29']);
        expect(await codeOf(source.keys([0x65]))).toBe('device-input-unavailable');
    });

    test('a chord an older Android does not press goes through the screen server, down in order and up in reverse', async () => {
        const { source, bursts } = fixture({
            answer: (script) => (script.startsWith('input keycombination') ? 'Error: Unknown command: keycombination\n' : '')
        });

        await source.keys([KEY_LEFT_CONTROL, KEY_A]);

        expect(bursts).toHaveLength(1);
        expect(bursts[0]!.messages.map((message) => [message[0], message[1], new DataView(message.buffer).getInt32(2)])).toEqual([
            [0, 0, 113],
            [0, 0, 29],
            [0, 1, 29],
            [0, 1, 113]
        ]);
    });

    test('plain ASCII goes to input text over stdin, on no command line there, and anything else is pasted through the clipboard, as on the machine', async () => {
        const { source, scripts, typed, bursts } = fixture({ control: acknowledging });

        await source.paste("it's done");
        await source.paste('café 🎉');
        await source.paste('100%sure');

        expect(typed).toEqual(["it's%sdone\n"]);
        expect(scripts).toHaveLength(1);
        expect(scripts[0]).not.toContain('done');
        expect(bursts.map((burst) => burst.acks)).toEqual([1, 1]);
        const pasted = bursts.map((burst) => {
            const message = burst.messages[0]!;
            return { paste: message[9], text: new TextDecoder().decode(message.subarray(14)) };
        });
        expect(pasted).toEqual([
            { paste: 1, text: 'café 🎉' },
            { paste: 1, text: '100%sure' }
        ]);
    });

    test('a paste the server does not confirm fails', async () => {
        const { source } = fixture({ control: () => [] });

        expect(await codeOf(source.paste('ü'))).toBe('scrcpy-failed');
    });

    test('reads and writes the clipboard through the server, an empty one read as empty', async () => {
        let clipboard: string | null = 'héllo';
        const { source, bursts } = fixture({
            control: (burst) => (burst.clipboard === true ? (clipboard === null ? [] : [{ kind: 'clipboard', text: clipboard }]) : acknowledging(burst))
        });

        expect(await source.readClipboard()).toBe('héllo');
        clipboard = null;
        expect(await source.readClipboard()).toBe('');
        await source.writeClipboard('zoë');

        expect(bursts[0]!.messages[0]).toEqual(encodeGetClipboard());
        expect(bursts[2]!.messages[0]![9]).toBe(0);
    });

    test('refuses what only a person with a picture of the device gives', async () => {
        const { source, scripts, bursts } = fixture();
        const inputs: DeviceInput[] = [
            { kind: 'multiPointer', phase: 'down', first: { x: 0.4, y: 0.5 }, second: { x: 0.6, y: 0.5 } },
            { kind: 'scroll', x: 0.5, y: 0.5, deltaX: 0, deltaY: 240 },
            { kind: 'key', phase: 'down', usage: KEY_A },
            { kind: 'rotate', direction: 'left' }
        ];

        for (const input of inputs) {
            expect(await codeOf(source.input(input))).toBe('device-input-unavailable');
        }
        expect(scripts).toEqual([]);
        expect(bursts).toEqual([]);
    });

    test('without the screen server beside Ruimte it still taps, presses and types ASCII, and says why the rest is not there', async () => {
        const { source, scripts, typed } = fixture({ control: null });

        await source.paste('plain');
        await source.input({ kind: 'button', button: 'back' });

        expect(typed).toEqual(['plain\n']);
        expect(scripts.at(-1)).toBe('input keyevent 4');
        expect(await codeOf(source.paste('café'))).toBe('device-input-unavailable');
        expect(await codeOf(source.readClipboard())).toBe('device-input-unavailable');
    });
});
