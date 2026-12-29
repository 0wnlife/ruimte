import type { DeviceInput } from '@ruimte/contracts';
import { shellQuote } from '../shell-quote.ts';
import { DISPLAY_SIZE_SCRIPT, parseDisplaySize } from './android-tree.ts';
import { DeviceError } from './device-error.ts';
import { BURST_SCREEN, type ControlStep, type InsideControl } from './inside-control.ts';
import type { DeviceSource } from './manager.ts';
import {
    ANDROID_BUTTON_KEYCODES,
    androidKeycodeOf,
    controlMessages,
    encodeGetClipboard,
    encodeKeyChord,
    encodeRotate,
    encodeSetClipboard,
    isModifierUsage
} from './scrcpy-protocol.ts';

/* Below this share of the screen a finger that came up counts as staying where it went down. */
const TAP_SLOP = 0.01;
/* A finger that stays this long is a long press (`ViewConfiguration`'s default is 400 ms), held as long as it was. */
const LONG_PRESS_MS = 400;
/* Pixels of a wheel's delta that make one step of the device's scroll axis, as the screen server counts them. */
const SCROLL_PIXELS_PER_STEP = 120;

interface Press {
    x: number;
    y: number;
    at: number;
}

interface TwoFingers {
    steps: ControlStep[];
    last: number;
}

/* `input` writes its refusals to stdout and leaves with 0 on older releases, so a failed command is told by what it says. */
function refused(output: string): boolean {
    return /^(Error|Exception)\b|Unknown command|Usage: input/im.test(output);
}

/* `input text` types printable ASCII through the virtual keyboard and reads `%s` as a space, so only such text without one goes there. */
function typesAsText(text: string): boolean {
    return /^[\x20-\x7e]*$/.test(text) && !text.includes('%s');
}

export interface AdbShellSourceOptions {
    /* The screen server's control inside, for what `input` cannot do; absent where the server is not beside Ruimte. */
    control?: InsideControl | null;
    now?: () => number;
}

/*
 * The input of an Android device that lives inside an environment. The screen server Ruimte pushes speaks over a port
 * forwarded to the loopback of wherever adb runs, which inside is not the machine's, so this source shows no frames:
 * an agent sees the device through its shots and its elements. What `input` in the device's shell does goes there,
 * since each is quick: a tap, a long press or a swipe of the time it took once the finger comes up, a key, a button,
 * the wheel and plain ASCII text. The rest goes through a short burst of the screen server's own control messages
 * (`inside-control.ts`), as on the machine: text past ASCII pasted through the device clipboard, the clipboard itself,
 * a chord `input` does not press, two fingers as they moved, and a rotation.
 */
export class AdbShellSource implements DeviceSource {
    private readonly shell: (script: string) => Promise<string>;
    private readonly control: InsideControl | null;
    private readonly now: () => number;
    private press: Press | null = null;
    private fingers: TwoFingers | null = null;
    /* The modifier keys a person holds, pressed with the next key as one chord. */
    private readonly modifiers = new Set<number>();
    private clipboardSequence = 0n;

    constructor(shell: (script: string) => Promise<string>, options: AdbShellSourceOptions = {}) {
        this.shell = shell;
        this.control = options.control ?? null;
        this.now = options.now ?? (() => performance.now());
    }

    async start(): Promise<void> {
        // Nothing to start: there are no frames, and every input is a shell of its own.
    }

    async stop(): Promise<void> {
        this.cancel();
        this.modifiers.clear();
    }

    /* A gesture reaches the device once the finger comes up, so one that is dropped before that never happened there. */
    cancel(): void {
        this.press = null;
        this.fingers = null;
    }

    async input(input: DeviceInput): Promise<void> {
        switch (input.kind) {
            case 'pointer':
                await this.pointer(input.phase, input.x, input.y);
                return;
            case 'multiPointer':
                await this.twoFingers(input);
                return;
            case 'scroll':
                await this.scroll(input);
                return;
            case 'button': {
                const code = ANDROID_BUTTON_KEYCODES[input.button === 'swipeHome' ? 'home' : input.button];
                await this.shell(`input keyevent ${code}`);
                return;
            }
            case 'rotate':
                await this.burst('rotate the device', { steps: [{ message: encodeRotate() }] });
                return;
            case 'key':
                await this.key(input.phase, input.usage);
                return;
        }
    }

    /* A person's key: a modifier is held for the keys after it; any other key goes down with the modifiers held as one chord. */
    private async key(phase: 'down' | 'up', usage: number): Promise<void> {
        if (isModifierUsage(usage)) {
            if (phase === 'down') {
                this.modifiers.add(usage);
            } else {
                this.modifiers.delete(usage);
            }
            return;
        }
        // A key Android has no code for is dropped, as a keyboard's unknown key would be.
        if (phase === 'up' || androidKeycodeOf(usage) === undefined) {
            return;
        }
        await this.keys([...this.modifiers, usage]);
    }

    /* One key through `input keyevent`; a chord through `input keycombination` (Android 13 and later), else the screen server. */
    async keys(usages: readonly number[]): Promise<void> {
        const codes = usages.map(androidKeycodeOf);
        if (codes.length === 0 || codes.some((code) => code === undefined)) {
            throw new DeviceError('device-input-unavailable', 'Ruimte cannot press one of these keys on an Android device');
        }
        if (codes.length === 1) {
            await this.shell(`input keyevent ${codes[0]}`);
            return;
        }
        const answer = await this.shell(`input keycombination ${codes.join(' ')}`).catch((error: unknown) => {
            if (this.control === null) {
                throw error;
            }
            return 'Error: keycombination failed';
        });
        if (!refused(answer)) {
            return;
        }
        const messages = encodeKeyChord(usages);
        if (messages === null) {
            throw new DeviceError('device-input-unavailable', 'Ruimte cannot press one of these keys on an Android device');
        }
        await this.burst('press a chord of keys on it', { steps: messages.map((message) => ({ message })) });
    }

    /*
     * Plain ASCII goes to `input text`, which leaves the clipboard alone; anything else is pasted through the device
     * clipboard, which it replaces, as on the machine, since `input text` knows no character past ASCII.
     */
    async paste(text: string): Promise<void> {
        if (text === '') {
            return;
        }
        if (typesAsText(text)) {
            await this.shell(`input text ${shellQuote(text.replaceAll(' ', '%s'))}`);
            return;
        }
        await this.setClipboard(text, true);
    }

    async writeClipboard(text: string): Promise<void> {
        await this.setClipboard(text, false);
    }

    /* The text of the device clipboard; empty when the server sends none, which it does for an empty clipboard. */
    async readClipboard(): Promise<string> {
        const messages = await this.burst('read its clipboard', { steps: [{ message: encodeGetClipboard() }], clipboard: true });
        for (const message of messages) {
            if (message.kind === 'clipboard') {
                return message.text;
            }
        }
        return '';
    }

    private async setClipboard(text: string, paste: boolean): Promise<void> {
        this.clipboardSequence += 1n;
        const sequence = this.clipboardSequence;
        const messages = await this.burst(paste ? 'type text past plain ASCII on it' : 'set its clipboard', {
            steps: [{ message: encodeSetClipboard(sequence, text, paste) }],
            acks: 1
        });
        if (!messages.some((message) => message.kind === 'ack' && message.sequence === sequence)) {
            throw new DeviceError('scrcpy-failed', 'The Android screen server did not confirm the text it was given');
        }
    }

    private burst(what: string, burst: Parameters<InsideControl>[0]): ReturnType<InsideControl> {
        return this.controlFor(what)(burst);
    }

    private controlFor(what: string): InsideControl {
        if (this.control === null) {
            throw new DeviceError(
                'device-input-unavailable',
                `Ruimte needs the Android screen server to ${what} inside an environment, and it is not installed beside Ruimte`
            );
        }
        return this.control;
    }

    private async pointer(phase: 'down' | 'move' | 'up', x: number, y: number): Promise<void> {
        if (phase === 'down') {
            this.press = { x, y, at: this.now() };
            return;
        }
        // `input swipe` runs from where the finger went down to where it comes up, so the way between is not kept.
        if (phase === 'move') {
            return;
        }
        // Taken before the shell is asked for anything, or a slow answer would turn a tap into a long press.
        const at = this.now();
        const press = this.press ?? { x, y, at };
        this.press = null;
        const screen = await this.size();
        const from = { x: Math.round(press.x * (screen.width - 1)), y: Math.round(press.y * (screen.height - 1)) };
        const to = { x: Math.round(x * (screen.width - 1)), y: Math.round(y * (screen.height - 1)) };
        const ms = Math.max(1, Math.round(at - press.at));
        if (Math.hypot(x - press.x, y - press.y) < TAP_SLOP) {
            // A swipe that stays where it went down holds the finger there for as long as it was held.
            await this.shell(ms >= LONG_PRESS_MS ? `input swipe ${from.x} ${from.y} ${from.x} ${from.y} ${ms}` : `input tap ${from.x} ${from.y}`);
            return;
        }
        await this.shell(`input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${ms}`);
    }

    /* `input` has one finger, so two are kept from down to up and replayed through the screen server with the time between them. */
    private async twoFingers(input: Extract<DeviceInput, { kind: 'multiPointer' }>): Promise<void> {
        const control = this.controlFor('touch it with two fingers');
        const at = this.now();
        if (input.phase === 'down' || this.fingers === null) {
            this.fingers = { steps: [], last: at };
        }
        const fingers = this.fingers;
        const afterMs = Math.max(0, at - fingers.last);
        fingers.last = at;
        controlMessages(input, BURST_SCREEN).forEach((message, index) => fingers.steps.push({ message, afterMs: index === 0 ? afterMs : 0 }));
        if (input.phase === 'up') {
            this.fingers = null;
            await control({ steps: fingers.steps, video: true });
        }
    }

    /* The wheel through `input scroll` (Android 12 and later), its steps counted as the screen server counts them, else through the server. */
    private async scroll(input: Extract<DeviceInput, { kind: 'scroll' }>): Promise<void> {
        const screen = await this.size();
        const x = Math.round(input.x * (screen.width - 1));
        const y = Math.round(input.y * (screen.height - 1));
        // A positive delta scrolls down on the web and up on Android.
        const vertical = (-input.deltaY / SCROLL_PIXELS_PER_STEP).toFixed(2);
        const horizontal = (-input.deltaX / SCROLL_PIXELS_PER_STEP).toFixed(2);
        const answer = await this.shell(`input mouse scroll ${x} ${y} --axis VSCROLL,${vertical} --axis HSCROLL,${horizontal}`).catch((error: unknown) => {
            if (this.control === null) {
                throw error;
            }
            return 'Error: scroll failed';
        });
        if (refused(answer)) {
            await this.burst('scroll on it', { steps: controlMessages(input, BURST_SCREEN).map((message) => ({ message })), video: true });
        }
    }

    /* Asked for every gesture, since the screen turns and folds between them. */
    private async size(): Promise<{ width: number; height: number }> {
        const size = parseDisplaySize(await this.shell(DISPLAY_SIZE_SCRIPT));
        if (size === null) {
            throw new DeviceError('invalid-adb-output', 'adb did not say how large the screen is');
        }
        return size;
    }
}
