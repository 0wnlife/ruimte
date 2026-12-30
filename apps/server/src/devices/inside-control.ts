import { sha256 } from '../disk/hash.ts';
import { DeviceError } from './device-error.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { spawnInside } from './inside-runners.ts';
import { newScid, SCRCPY_PROTOCOL_VERSION, ScrcpyDeviceMessageReader, type ScrcpyDeviceMessage } from './scrcpy-protocol.ts';

/*
 * The screen server's control socket for an Android device that lives inside an environment. The server listens on
 * an abstract socket that `adb forward` exposes on the loopback where adb runs, which inside is not the machine's, so
 * a socket held open from here is out of reach. A short burst is not: one program through the file guest there
 * pushes the pinned server, forwards a port, starts it and has the JavaScript runtime the guest runs on write the
 * burst's control messages to that port and hand back what the device answered. That is how a device inside gets
 * what only the server gives a machine's device: text past ASCII through its clipboard, the clipboard itself and a chord
 * of keys. It runs without video, so nothing that needs the size of the screen goes this way.
 */

export interface ControlBurst {
    messages: readonly Uint8Array[];
    /* How many clipboard acknowledgements the burst waits for before it ends. */
    acks?: number;
    /* Whether it waits for the clipboard's text; an empty clipboard sends none, so it then ends at its wait. */
    clipboard?: boolean;
}

export type InsideControl = (burst: ControlBurst) => Promise<ScrcpyDeviceMessage[]>;

/* How long a burst waits after its last message for what it expects, such as a clipboard the server only answers when it holds text. */
const ANSWER_WAIT_MS = 3_000;
/* How long the server may take to listen, from its push to its first byte. */
const CONNECT_DEADLINE_MS = 10_000;
/* The bridge as a whole ends on its own before the guest kills the program, which would leave the server and its port behind. */
const BRIDGE_DEADLINE_MS = CONNECT_DEADLINE_MS + ANSWER_WAIT_MS + 1_000;
/* The whole program, with the time left for the push before the bridge and the cleanup after it. */
const BURST_TIMEOUT_MS = 30_000;

/* The messages as the bridge reads them on stdin: for each, its length as a big-endian 32-bit number, then its bytes. */
export function encodeBurst(messages: readonly Uint8Array[]): Uint8Array {
    const size = messages.reduce((total, message) => total + 4 + message.byteLength, 0);
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (const message of messages) {
        view.setUint32(offset, message.byteLength);
        bytes.set(message, offset + 4);
        offset += 4 + message.byteLength;
    }
    return bytes;
}

/*
 * The bridge, run by node or bun inside. It connects until the server answers with its dummy byte (adb accepts and
 * closes at once until the server listens), writes the messages, and prints every byte the device sent back in base64
 * once it got what it waits for, or its wait ran out.
 */
export const BRIDGE_SCRIPT = `const net = require('net');
const port = Number(process.env.RUIMTE_PORT);
const acks = Number(process.env.RUIMTE_ACKS || 0);
const wantsClipboard = process.env.RUIMTE_CLIPBOARD === 'true';
const received = [];
let done = false;
let written = false;
let ackCount = 0;
let clipboardCount = 0;
let pending = Buffer.alloc(0);
function finish(code, reason) {
    if (done) { return; }
    done = true;
    if (reason) { process.stderr.write(reason + '\\n'); }
    process.stdout.write(Buffer.concat(received).toString('base64') + '\\n', () => process.exit(code));
}
setTimeout(() => finish(5, 'The Android screen server took too long'), ${BRIDGE_DEADLINE_MS});
const connectTimer = setTimeout(() => finish(4, 'The Android screen server did not answer'), ${CONNECT_DEADLINE_MS});
function satisfied() { return written && ackCount >= acks && (!wantsClipboard || clipboardCount > 0); }
function deviceData(chunk) {
    received.push(chunk);
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
        if (pending.length < 1) { break; }
        const type = pending[0];
        let size = null;
        if (type === 1) { size = 9; }
        else if (type === 0 && pending.length >= 5) { size = 5 + pending.readUInt32BE(1); }
        else if (type === 2 && pending.length >= 5) { size = 5 + pending.readUInt16BE(3); }
        else if (type > 2) { finish(6, 'The device sent a message Ruimte does not know'); return; }
        if (size === null || pending.length < size) { break; }
        if (type === 1) { ackCount += 1; }
        if (type === 0) { clipboardCount += 1; }
        pending = pending.subarray(size);
    }
    if (satisfied()) { finish(0); }
}
function messages(input) {
    const list = [];
    let offset = 0;
    while (offset + 4 <= input.length) {
        const length = input.readUInt32BE(offset);
        list.push(input.subarray(offset + 4, offset + 4 + length));
        offset += 4 + length;
    }
    return list;
}
function send(control, list) {
    for (const message of list) { control.write(message); }
    written = true;
    // With nothing to wait for, the server still needs a moment to read the messages before it is stopped.
    setTimeout(() => finish(0), acks === 0 && !wantsClipboard ? 200 : ${ANSWER_WAIT_MS});
}
function connect(attempts, onFirst, onData) {
    let answered = false;
    let retried = false;
    const socket = net.connect(port, '127.0.0.1');
    const retry = () => {
        if (answered || retried || done) { return; }
        retried = true;
        socket.destroy();
        if (attempts > 0) { setTimeout(() => connect(attempts - 1, onFirst, onData), 100); }
        else { finish(4, 'The Android screen server did not start'); }
    };
    socket.on('data', (chunk) => {
        if (!answered) { answered = true; onFirst(socket); chunk = chunk.subarray(1); }
        if (chunk.length > 0) { onData(chunk); }
    });
    socket.on('error', retry);
    socket.on('close', () => { if (answered) { finish(written ? 0 : 6, written ? '' : 'The Android screen server closed early'); } else { retry(); } });
}
const input = [];
process.stdin.on('data', (chunk) => input.push(chunk));
process.stdin.on('end', () => {
    const list = messages(Buffer.concat(input));
    connect(100, (socket) => { clearTimeout(connectTimer); send(socket, list); }, deviceData);
});
`;

/*
 * Pushes the server to the device, forwards a port to it inside, starts it with only what the burst needs and runs the
 * bridge with node, else bun, its stdin the burst's. However it ends, the server stops, the port is let go and the
 * pushed file goes, since a server that never got to run leaves it there.
 */
export const BURST_SCRIPT = `PATH=\${1:-$PATH}; export PATH
adb=$2; serial=$3; jar=$4; scid=$5; version=$6
remote=/data/local/tmp/ruimte-scrcpy-$scid.jar
server=
port=
cleanup() {
  if [ -n "$server" ]; then kill "$server" 2>/dev/null; wait "$server" 2>/dev/null; fi
  if [ -n "$port" ]; then "$adb" -s "$serial" forward --remove "tcp:$port" </dev/null >/dev/null 2>&1; fi
  "$adb" -s "$serial" shell rm -f "$remote" </dev/null >/dev/null 2>&1
}
trap cleanup EXIT
trap 'exit 143' HUP INT TERM
if ! "$adb" -s "$serial" push "$jar" "$remote" </dev/null >/dev/null 2>&1; then echo 'adb could not push the screen server to the device' >&2; exit 3; fi
port=$("$adb" -s "$serial" forward tcp:0 "localabstract:scrcpy_$scid" </dev/null 2>/dev/null | tr -dc 0-9)
if [ -z "$port" ]; then echo 'adb did not name the port it forwarded' >&2; exit 3; fi
"$adb" -s "$serial" shell "CLASSPATH=$remote" app_process / com.genymobile.scrcpy.Server "$version" "scid=$scid" log_level=warn tunnel_forward=true video=false audio=false control=true cleanup=true video_codec=h264 send_device_meta=false clipboard_autosync=false </dev/null >/dev/null 2>&1 &
server=$!
js=
if command -v node >/dev/null 2>&1; then js=node; elif command -v bun >/dev/null 2>&1; then js=bun; fi
if [ -n "$js" ]; then
  RUIMTE_PORT=$port RUIMTE_ACKS=$7 RUIMTE_CLIPBOARD=$8 "$js" -e "$9"; status=$?
else
  echo 'Neither node nor bun is there to reach the screen server' >&2; status=4
fi
exit $status
`;

/* Writes the server from stdin to the cache folder in the home inside under its name, whole or not at all, and prints its path. */
export const SERVER_COPY_SCRIPT = `dir=\${HOME:-/tmp}/.cache/ruimte; target=$dir/$1
if [ -s "$target" ]; then printf '%s' "$target"; exit 0; fi
mkdir -p "$dir" || exit 1
tmp=$(mktemp "$dir/.scrcpy-server.XXXXXX") || exit 1
if cat >"$tmp" && mv -f "$tmp" "$target"; then printf '%s' "$target"; else rm -f "$tmp"; exit 1; fi
`;

/*
 * The pinned server, copied once into the home inside, named by its version and its bytes, so every
 * start reuses the copy and a different build never passes for it. A copy that failed is tried again at the next use.
 */
export class InsideScrcpyServer {
    private readonly place: InsideDevicePlace;
    private readonly bytes: () => Promise<Uint8Array>;
    private copied: Promise<string> | null = null;

    constructor(place: InsideDevicePlace, bytes: () => Promise<Uint8Array>) {
        this.place = place;
        this.bytes = bytes;
    }

    path(): Promise<string> {
        this.copied ??= this.copy().catch((error: unknown) => {
            this.copied = null;
            throw error;
        });
        return this.copied;
    }

    private async copy(): Promise<string> {
        const bytes = await this.bytes();
        const name = `scrcpy-server-v${SCRCPY_PROTOCOL_VERSION}-${sha256(bytes).slice(0, 16)}`;
        const ran = await spawnInside(this.place, SERVER_COPY_SCRIPT, [name], { stdin: bytes });
        const path = ran.stdout.trim();
        if (ran.exitCode !== 0 || !path.startsWith('/')) {
            throw new DeviceError(
                'scrcpy-failed',
                `The Android screen server could not be copied inside ${this.place.title}: ${ran.stderr.trim() || 'no reason given'}`
            );
        }
        return path;
    }
}

/* Runs one burst against a device through adb inside, by the serial adb knows it by. */
export function controlInside(place: InsideDevicePlace, server: InsideScrcpyServer, adb: string, serial: string, scid: () => string = newScid): InsideControl {
    return async (burst) => {
        const jar = await server.path();
        const ran = await spawnInside(
            place,
            BURST_SCRIPT,
            [
                place.loginPath,
                adb,
                serial,
                jar,
                scid(),
                SCRCPY_PROTOCOL_VERSION,
                String(burst.acks ?? 0),
                burst.clipboard === true ? 'true' : 'false',
                BRIDGE_SCRIPT
            ],
            { timeoutMs: BURST_TIMEOUT_MS, stdin: encodeBurst(burst.messages) }
        );
        if (ran.exitCode !== 0) {
            throw new DeviceError('scrcpy-failed', ran.stderr.trim() || `The Android screen server inside ${place.title} failed`);
        }
        const answered = Buffer.from(ran.stdout.trim(), 'base64');
        return new ScrcpyDeviceMessageReader().push(new Uint8Array(answered));
    };
}
