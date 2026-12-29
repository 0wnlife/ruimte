import { describe, expect, test } from 'bun:test';
import { AdbShellSource } from './adb-shell-source.ts';
import { DISPLAY_SIZE_SCRIPT } from './android-tree.ts';
import type { ControlBurst, InsideControl } from './inside-control.ts';
import { encodeGetClipboard, encodeRotate, type ScrcpyDeviceMessage } from './scrcpy-protocol.ts';

const KEY_A = 0x04;
const KEY_LEFT_CONTROL = 0xe0;
const KEY_LEFT_SHIFT = 0xe1;

interface Fixture {
    source: AdbShellSource;
    scripts: string[];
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
        async (script) => {
            scripts.push(script);
            // A shell inside takes a round trip, which is no part of a gesture.
            now += options.shellMs ?? 0;
            return script === DISPLAY_SIZE_SCRIPT ? `  Display: mDisplayId=0 (organized)\n    init=1081x2401 420dpi cur=${size} app=${size}\n` : answer(script);
        },
        { control, now: () => now }
    );
    return {
        source,
        scripts,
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
    return burst.steps.flatMap((step) =>
        step.message[0] === 9 ? [{ kind: 'ack' as const, sequence: new DataView(step.message.buffer, step.message.byteOffset).getBigUint64(1) }] : []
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
        await source.input({ kind: 'scroll', x: 0.75, y: 0.5, deltaX: 0, deltaY: 240 });
        expect(scripts.at(-1)).toStartWith('input mouse scroll 1800 540 ');
    });

    test('a gesture dropped before the finger comes up never reaches the device', async () => {
        const { source, scripts, bursts } = fixture();

        await source.input({ kind: 'pointer', phase: 'down', x: 0.5, y: 0.8 });
        await source.input({ kind: 'pointer', phase: 'move', x: 0.5, y: 0.5 });
        source.cancel();
        await source.input({ kind: 'multiPointer', phase: 'down', first: { x: 0.4, y: 0.5 }, second: { x: 0.6, y: 0.5 } });
        source.cancel();

        expect(scripts).toEqual([]);
        expect(bursts).toEqual([]);
    });

    test('every button the machine presses, the swipe home as home', async () => {
        const { source, scripts } = fixture();

        for (const button of ['back', 'home', 'swipeHome', 'appSwitcher', 'lock', 'power', 'volumeUp', 'volumeDown', 'playPause', 'siri'] as const) {
            await source.input({ kind: 'button', button });
        }

        expect(scripts.map((script) => script.replace('input keyevent ', ''))).toEqual(['4', '3', '3', '187', '26', '26', '24', '25', '85', '219']);
    });

    test('every key the machine knows, a held modifier going down with the next key as a chord', async () => {
        const { source, scripts } = fixture();

        await source.keys([0x3a]);
        await source.keys([0x4a]);
        await source.input({ kind: 'key', phase: 'down', usage: KEY_LEFT_SHIFT });
        await source.input({ kind: 'key', phase: 'down', usage: KEY_A });
        await source.input({ kind: 'key', phase: 'up', usage: KEY_A });
        await source.input({ kind: 'key', phase: 'up', usage: KEY_LEFT_SHIFT });
        await source.input({ kind: 'key', phase: 'down', usage: KEY_A });
        // A key Android has no code for is dropped, as on the machine.
        await source.input({ kind: 'key', phase: 'down', usage: 0x65 });

        expect(scripts).toEqual(['input keyevent 131', 'input keyevent 122', 'input keycombination 59 29', 'input keyevent 29']);
        expect(await codeOf(source.keys([0x65]))).toBe('device-input-unavailable');
    });

    test('a chord an older Android does not press goes through the screen server, down in order and up in reverse', async () => {
        const { source, bursts } = fixture({
            answer: (script) => (script.startsWith('input keycombination') ? 'Error: Unknown command: keycombination\n' : '')
        });

        await source.keys([KEY_LEFT_CONTROL, KEY_A]);

        expect(bursts).toHaveLength(1);
        expect(bursts[0]!.steps.map((step) => [step.message[0], step.message[1], new DataView(step.message.buffer).getInt32(2)])).toEqual([
            [0, 0, 113],
            [0, 0, 29],
            [0, 1, 29],
            [0, 1, 113]
        ]);
    });

    test('plain ASCII goes to input text, and anything else is pasted through the clipboard, as on the machine', async () => {
        const { source, scripts, bursts } = fixture({ control: acknowledging });

        await source.paste("it's done");
        await source.paste('café 🎉');
        await source.paste('100%sure');

        expect(scripts).toEqual(["input text 'it'\\''s%sdone'"]);
        expect(bursts.map((burst) => burst.acks)).toEqual([1, 1]);
        const pasted = bursts.map((burst) => {
            const message = burst.steps[0]!.message;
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

        expect(bursts[0]!.steps[0]!.message).toEqual(encodeGetClipboard());
        expect(bursts[2]!.steps[0]!.message[9]).toBe(0);
    });

    test('two fingers are kept from down to up and replayed with their timing on a screen the server streams', async () => {
        const { source, bursts, advance } = fixture();

        await source.input({ kind: 'multiPointer', phase: 'down', first: { x: 0.4, y: 0.5 }, second: { x: 0.6, y: 0.5 } });
        advance(16);
        await source.input({ kind: 'multiPointer', phase: 'move', first: { x: 0.3, y: 0.5 }, second: { x: 0.7, y: 0.5 } });
        expect(bursts).toHaveLength(0);
        advance(16);
        await source.input({ kind: 'multiPointer', phase: 'up', first: { x: 0.3, y: 0.5 }, second: { x: 0.7, y: 0.5 } });

        expect(bursts).toHaveLength(1);
        expect(bursts[0]!.video).toBe(true);
        expect(bursts[0]!.steps.map((step) => [step.message[1], Number(new DataView(step.message.buffer).getBigInt64(2)), step.afterMs])).toEqual([
            [0, 0, 0],
            [0, 1, 0],
            [2, 0, 16],
            [2, 1, 0],
            [1, 0, 16],
            [1, 1, 0]
        ]);
    });

    test('the wheel goes to input scroll, and through the server where that command is missing', async () => {
        let missing = false;
        const { source, scripts, bursts } = fixture({ answer: (script) => (missing && script.includes('scroll') ? 'Error: Unknown command: scroll\n' : '') });

        await source.input({ kind: 'scroll', x: 0.5, y: 0.5, deltaX: 0, deltaY: 240 });
        missing = true;
        await source.input({ kind: 'scroll', x: 0.5, y: 0.5, deltaX: 0, deltaY: 240 });

        expect(scripts.slice(0, 2)).toEqual([DISPLAY_SIZE_SCRIPT, 'input mouse scroll 540 1200 --axis VSCROLL,-2.00 --axis HSCROLL,0.00']);
        expect(bursts).toHaveLength(1);
        expect(bursts[0]!.video).toBe(true);
        expect(bursts[0]!.steps[0]!.message[0]).toBe(3);
    });

    test('rotates through the server', async () => {
        const { source, bursts } = fixture();

        await source.input({ kind: 'rotate', direction: 'left' });

        expect(bursts[0]!.steps[0]!.message).toEqual(encodeRotate());
    });

    test('without the screen server beside Ruimte it still taps, presses and types ASCII, and says why the rest is not there', async () => {
        const { source, scripts } = fixture({ control: null });

        await source.paste('plain');
        await source.input({ kind: 'button', button: 'back' });

        expect(scripts).toEqual(['input text plain', 'input keyevent 4']);
        expect(await codeOf(source.paste('café'))).toBe('device-input-unavailable');
        expect(await codeOf(source.readClipboard())).toBe('device-input-unavailable');
        expect(await codeOf(source.input({ kind: 'rotate', direction: 'left' }))).toBe('device-input-unavailable');
        expect(await codeOf(source.input({ kind: 'multiPointer', phase: 'down', first: { x: 0.4, y: 0.5 }, second: { x: 0.6, y: 0.5 } }))).toBe(
            'device-input-unavailable'
        );
    });
});
