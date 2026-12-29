/*
 * The one program Ruimte runs inside an environment, by `node -e` or `bun -e`, with nothing else there. Its last two
 * arguments choose the role:
 *
 * - `relay <port>` listens on the environment's own `127.0.0.1:<port>` and carries each connection over its stdio
 *   (`relay.ts` has the frames).
 * - `fs <rootsJson>` answers file operations under the given roots over its stdio (`guest-client.ts` is the machine's
 *   half). A request is `{ q, op, args }`, a reply `{ a, ok: true, r }` or `{ a, ok: false, e: { code, message } }`, a
 *   watch tells `{ w, paths }`, and the guest says `{ ready: true, platform }` once it answers. Bytes go in base64 and no
 *   line it writes reaches `GUEST_MAX_LINE`. Every path is taken to its real path and refused outside the roots, so a
 *   link that leads out reaches nothing; `spawn` runs only in a folder inside them.
 *
 * A line that is no frame (a login banner of the exec) is skipped on both ends. Written with `String.raw` and without
 * template literals inside, so what is here is exactly what runs.
 */
export const GUEST = String.raw`
const role = process.argv[process.argv.length - 2];
const arg = process.argv[process.argv.length - 1];

function lines(onLine, max) {
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
        const from = buffered.length;
        buffered += chunk;
        let end = buffered.indexOf('\n', from);
        while (end >= 0) {
            const line = buffered.slice(0, end);
            buffered = buffered.slice(end + 1);
            onLine(line);
            end = buffered.indexOf('\n');
        }
        if (max && buffered.length > max) {
            process.stderr.write('ruimte-guest: a line too long\n');
            process.exit(1);
        }
    });
}

function relay() {
    const net = require('node:net');
    const port = Number(arg);
    const sockets = new Map();
    let next = 0;
    const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
    const server = net.createServer((socket) => {
        const c = next++;
        sockets.set(c, socket);
        send({ c, t: 'o' });
        socket.on('data', (data) => send({ c, t: 'd', d: data.toString('base64') }));
        socket.on('close', () => { if (sockets.delete(c)) send({ c, t: 'e' }); });
        socket.on('error', () => socket.destroy());
    });
    server.on('error', (error) => { process.stderr.write('ruimte-relay: ' + error.message + '\n'); process.exit(1); });
    server.listen(port, '127.0.0.1', () => send({ c: -1, t: 'r' }));
    lines((line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        const socket = sockets.get(frame.c);
        if (!socket) return;
        if (frame.t === 'd') socket.write(Buffer.from(frame.d, 'base64'));
        else if (frame.t === 'e') { sockets.delete(frame.c); socket.end(); }
    }, 0);
    process.stdin.on('end', () => process.exit(0));
}

function files() {
    const fs = require('node:fs');
    const path = require('node:path');
    const childProcess = require('node:child_process');
    const MAX_LINE = 4 * 1024 * 1024;
    const READ_CHUNK = 1024 * 1024;
    const MAX_ENTRIES = 10000;
    const SPAWN_MAX_BYTES = 2 * 1024 * 1024;
    const STDERR_MAX = 64 * 1024;
    const SPAWN_TIMEOUT_MS = 30000;
    const COALESCE_MS = 100;
    const POLL_MS = 2000;
    const roots = JSON.parse(arg).map((root) => path.resolve(root));
    const children = new Set();
    const watches = new Map();

    const fail = (code, message) => Object.assign(new Error(message), { guestCode: code });
    const codeOf = (error) => {
        if (error.guestCode) return error.guestCode;
        switch (error.code) {
            case 'ENOENT': return 'not-found';
            case 'EEXIST': case 'ENOTEMPTY': return 'exists';
            case 'ENOTDIR': return 'not-a-directory';
            default: return 'failed';
        }
    };
    const send = (frame) => {
        let line = JSON.stringify(frame);
        if (line.length >= MAX_LINE) line = JSON.stringify({ a: frame.a, ok: false, e: { code: 'failed', message: 'the answer is too large' } });
        process.stdout.write(line + '\n');
    };

    const within = (root, real) => {
        const rel = path.relative(root, real);
        return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    const realRoots = () => roots.map((root) => { try { return fs.realpathSync(root); } catch { return root; } });
    const guard = (real, given) => {
        if (!realRoots().some((root) => within(root, real))) throw fail('outside-root', given + ' is outside the folders this environment shares');
        return real;
    };
    const absolute = (given) => {
        if (typeof given !== 'string' || !path.isAbsolute(given)) throw fail('outside-root', String(given) + ' is not an absolute path');
        return path.resolve(given);
    };
    // The real path of something that exists, links followed.
    const real = (given) => guard(fs.realpathSync(absolute(given)), given);
    // Where a path that may not exist yet lands: the real path of its nearest ancestor with the rest after it, and a
    // link at its end followed, so a write through a link that leads out is refused too.
    const landing = (given) => {
        const full = absolute(given);
        let link = null;
        try { link = fs.lstatSync(full).isSymbolicLink(); } catch {}
        if (link) {
            try { return guard(fs.realpathSync(full), given); } catch (error) {
                if (error.guestCode) throw error;
                throw fail('outside-root', given + ' is a link that leads nowhere');
            }
        }
        const rest = [];
        let current = full;
        while (true) {
            try { return guard(path.join(fs.realpathSync(current), ...rest.slice().reverse()), given); } catch (error) {
                if (error.guestCode) throw error;
            }
            const parent = path.dirname(current);
            if (parent === current) return guard(full, given);
            rest.push(path.basename(current));
            current = parent;
        }
    };
    // The entry itself, a link not followed: its folder's real path with its own name.
    const entry = (given) => {
        const full = absolute(given);
        const parent = path.dirname(full);
        if (parent === full) return guard(full, given);
        let folder;
        try { folder = fs.realpathSync(parent); } catch { folder = landing(parent); }
        return guard(path.join(folder, path.basename(full)), given);
    };

    const kindOf = (stats) => stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'other';
    const statOf = (stats) => ({ kind: kindOf(stats), size: stats.size, mtimeMs: Math.floor(stats.mtimeMs), mode: stats.mode & 0o7777 });
    const bytesOf = (data) => Buffer.from(typeof data === 'string' ? data : '', 'base64');

    function list(given, args) {
        const depth = Math.max(1, Math.min(Number(args.depth) || 1, 64));
        const hidden = args.hidden !== false;
        const limit = Math.max(1, Math.min(Number(args.limit) || MAX_ENTRIES, MAX_ENTRIES));
        const start = real(given);
        if (!fs.statSync(start).isDirectory()) throw fail('not-a-directory', given + ' is not a folder');
        const entries = [];
        // Names are joined onto the path as asked, so an answer never hands out where a link led.
        const walk = (shown, actual, level) => {
            let names;
            try { names = fs.readdirSync(actual, { withFileTypes: true }); } catch (error) { if (level === 1) throw error; return; }
            for (const dirent of names) {
                if (entries.length >= limit) return;
                if (!hidden && dirent.name.startsWith('.')) continue;
                let stats;
                try { stats = fs.lstatSync(path.join(actual, dirent.name)); } catch { continue; }
                entries.push({ path: path.join(shown, dirent.name), name: dirent.name, ...statOf(stats) });
                if (stats.isDirectory() && level < depth) walk(path.join(shown, dirent.name), path.join(actual, dirent.name), level + 1);
            }
        };
        walk(path.resolve(given), start, 1);
        return entries;
    }

    function write(args, append) {
        const target = landing(args.p);
        const data = bytesOf(args.d);
        if (append) { fs.appendFileSync(target, data); return null; }
        let mode = typeof args.mode === 'number' ? args.mode : undefined;
        if (!args.atomic) { fs.writeFileSync(target, data, mode === undefined ? undefined : { mode }); if (mode !== undefined) fs.chmodSync(target, mode); return null; }
        if (mode === undefined) { try { mode = fs.statSync(target).mode & 0o7777; } catch {} }
        const temp = path.join(path.dirname(target), '.' + path.basename(target) + '.ruimte-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp');
        try {
            fs.writeFileSync(temp, data, { flag: 'wx', mode: mode === undefined ? 0o666 : mode });
            if (mode !== undefined) fs.chmodSync(temp, mode);
            fs.renameSync(temp, target);
        } catch (error) {
            try { fs.unlinkSync(temp); } catch {}
            throw error;
        }
        return null;
    }

    function rename(args) {
        const from = entry(args.a);
        const to = entry(args.b);
        if (!args.noReplace) { fs.renameSync(from, to); return null; }
        // A hard link refuses a taken name in the same call that makes it; a folder has none, so it is looked for first.
        if (fs.lstatSync(from).isDirectory()) {
            let taken = true;
            try { fs.lstatSync(to); } catch { taken = false; }
            if (taken) throw fail('exists', args.b + ' is already there');
            fs.renameSync(from, to);
            return null;
        }
        fs.linkSync(from, to);
        fs.unlinkSync(from);
        return null;
    }

    function spawn(args, done) {
        const cwd = real(args.cwd);
        const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
        if (argv.length === 0) throw fail('failed', 'nothing to run');
        const timeoutMs = Math.max(1, Math.min(Number(args.timeoutMs) || SPAWN_TIMEOUT_MS, 10 * 60 * 1000));
        const maxBytes = Math.max(1, Math.min(Number(args.maxBytes) || SPAWN_MAX_BYTES, SPAWN_MAX_BYTES));
        const group = process.platform !== 'win32';
        const child = childProcess.spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...(args.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
        children.add(child);
        const out = [];
        let outBytes = 0;
        let err = '';
        let over = null;
        let finished = false;
        const stop = () => { try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
        const finish = (result, error) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            children.delete(child);
            done(result, error);
        };
        const timer = setTimeout(() => { over = fail('timeout', argv[0] + ' did not end within ' + timeoutMs + ' ms'); stop(); }, timeoutMs);
        child.stdout.on('data', (chunk) => {
            outBytes += chunk.length;
            if (outBytes > maxBytes) { if (!over) over = fail('failed', argv[0] + ' wrote more than ' + maxBytes + ' bytes'); stop(); return; }
            out.push(chunk);
        });
        child.stderr.on('data', (chunk) => { if (err.length < STDERR_MAX) err += chunk.toString('utf8').slice(0, STDERR_MAX - err.length); });
        child.on('error', (error) => finish(null, error));
        child.on('close', (code, signal) => {
            if (over) { finish(null, over); return; }
            finish({ code: code === null ? (signal ? 128 : -1) : code, stdout: Buffer.concat(out).toString('base64'), stderr: err });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(args.stdin ? bytesOf(args.stdin) : undefined);
    }

    // A person's command: no clock and no cap here, its output told as it comes in frames { o, d } of the call's id, so
    // the machine keeps what it keeps of it, as it does for a command on its own disk.
    function run(args, q, done) {
        const cwd = real(args.cwd);
        const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
        if (argv.length === 0) throw fail('failed', 'nothing to run');
        const group = process.platform !== 'win32';
        const child = childProcess.spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...(args.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'], detached: group });
        children.add(child);
        let finished = false;
        const tell = (chunk) => {
            for (let at = 0; at < chunk.length; at += READ_CHUNK) send({ o: q, d: chunk.subarray(at, at + READ_CHUNK).toString('base64') });
        };
        child.stdout.on('data', tell);
        child.stderr.on('data', tell);
        child.on('error', (error) => { if (!finished) { finished = true; children.delete(child); done(null, error); } });
        child.on('close', (code, signal) => {
            if (finished) return;
            finished = true;
            children.delete(child);
            done({ code: code === null ? (signal ? 128 : -1) : code });
        });
    }

    function watch(args) {
        const id = Number(args.id);
        const recursive = args.recursive !== false;
        const shown = path.resolve(args.root);
        const actual = real(args.root);
        const pending = new Set();
        let flush = null;
        const tell = (changed) => {
            pending.add(changed);
            if (flush) return;
            flush = setTimeout(() => {
                flush = null;
                const paths = [...pending].slice(0, 1000);
                pending.clear();
                send({ w: id, paths });
            }, COALESCE_MS);
        };
        const state = { close: () => {}, polling: false };
        const poll = () => {
            // Without a watcher the tree is compared every few seconds, capped, which still notices a save.
            const seen = new Map();
            const scan = (shownDir, actualDir, level, into) => {
                let names;
                try { names = fs.readdirSync(actualDir, { withFileTypes: true }); } catch { return; }
                for (const dirent of names) {
                    if (into.size >= MAX_ENTRIES) return;
                    const full = path.join(actualDir, dirent.name);
                    let stats;
                    try { stats = fs.lstatSync(full); } catch { continue; }
                    into.set(path.join(shownDir, dirent.name), stats.mtimeMs + ':' + stats.size);
                    if (recursive && stats.isDirectory() && dirent.name !== 'node_modules' && level < 32) scan(path.join(shownDir, dirent.name), full, level + 1, into);
                }
            };
            scan(shown, actual, 1, seen);
            const timer = setInterval(() => {
                const now = new Map();
                scan(shown, actual, 1, now);
                for (const [key, value] of now) if (seen.get(key) !== value) tell(key);
                for (const key of seen.keys()) if (!now.has(key)) tell(key);
                seen.clear();
                for (const [key, value] of now) seen.set(key, value);
            }, POLL_MS);
            state.polling = true;
            state.close = () => clearInterval(timer);
        };
        try {
            const watcher = fs.watch(actual, { recursive }, (event, filename) => tell(filename ? path.join(shown, String(filename)) : shown));
            watcher.on('error', () => { watcher.close(); poll(); tell(shown); });
            state.close = () => watcher.close();
        } catch {
            poll();
        }
        watches.set(id, state);
        return { polling: state.polling };
    }

    const OPS = {
        stat: (args) => statOf(fs.statSync(real(args.p))),
        lstat: (args) => statOf(fs.lstatSync(entry(args.p))),
        realpath: (args) => real(args.p),
        read: (args) => {
            const target = real(args.p);
            const offset = Math.max(0, Number(args.offset) || 0);
            const length = Math.max(0, Math.min(args.length === undefined ? READ_CHUNK : Number(args.length) || 0, READ_CHUNK));
            const fd = fs.openSync(target, 'r');
            try {
                const buffer = Buffer.alloc(length);
                const count = fs.readSync(fd, buffer, 0, length, offset);
                return buffer.subarray(0, count).toString('base64');
            } finally { fs.closeSync(fd); }
        },
        list: (args) => list(args.p, args),
        write: (args) => write(args, false),
        append: (args) => write(args, true),
        mkdir: (args) => { fs.mkdirSync(landing(args.p), { recursive: Boolean(args.recursive) }); return null; },
        rename,
        delete: (args) => { const target = entry(args.p); if (fs.lstatSync(target).isDirectory()) fs.rmdirSync(target); else fs.unlinkSync(target); return null; },
        deleteTree: (args) => { fs.rmSync(entry(args.p), { recursive: true }); return null; },
        watch,
        allow: (args) => { for (const root of Array.isArray(args.roots) ? args.roots : []) { if (typeof root === 'string' && path.isAbsolute(root)) roots.push(path.resolve(root)); } return null; },
        unwatch: (args) => { const state = watches.get(Number(args.id)); watches.delete(Number(args.id)); if (state) state.close(); return null; }
    };

    lines((line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (!frame || typeof frame.q !== 'number') return;
        const q = frame.q;
        const answer = (result, error) => error
            ? send({ a: q, ok: false, e: { code: codeOf(error), message: String(error.message || error) } })
            : send({ a: q, ok: true, r: result === undefined ? null : result });
        try {
            if (frame.op === 'spawn') { spawn(frame.args || {}, answer); return; }
            if (frame.op === 'run') { run(frame.args || {}, q, answer); return; }
            const op = Object.prototype.hasOwnProperty.call(OPS, frame.op) ? OPS[frame.op] : null;
            if (!op) throw fail('failed', 'no operation ' + String(frame.op));
            answer(op(frame.args || {}));
        } catch (error) {
            answer(null, error);
        }
    }, MAX_LINE);
    process.stdin.on('end', () => {
        for (const child of children) { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch {} }
        process.exit(0);
    });
    send({ ready: true, platform: process.platform });
}

if (role === 'relay') relay();
else if (role === 'fs') files();
else { process.stderr.write('ruimte-guest: no role ' + role + '\n'); process.exit(2); }
`;

/* The command after the exec prefix that runs the guest in a role with whatever JavaScript runtime the environment has. */
export function guestArgs(name: string, role: 'relay' | 'fs', argument: string): string[] {
    const pick =
        'if command -v node >/dev/null 2>&1; then exec node -e "$1" "$2" "$3"; fi; if command -v bun >/dev/null 2>&1; then exec bun -e "$1" "$2" "$3"; fi; echo "$0: this environment has neither node nor bun" >&2; exit 127';

    return ['sh', '-c', pick, name, GUEST, role, argument];
}
