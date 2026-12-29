/*
 * The one program Ruimte runs inside an environment, by `node -e` or `bun -e`, with nothing else there. Its last two
 * arguments choose the role:
 *
 * - `relay <port>` listens on the environment's own `127.0.0.1:<port>` and carries each connection over its stdio
 *   (`relay.ts` has the frames).
 * - `fs <foldersJson>` answers file operations under the given `roots` and never in the `closed` ones over its stdio (`guest-link.ts` is the machine's
 *   half, and `guest-frames.ts` the shape of what goes over). A request is `{ q, op, args }`, a reply `{ a, ok: true, r }`
 *   or `{ a, ok: false, e: { code, message } }`. A program that runs tells its output as `{ o, s, d }`, a watch its
 *   changes as `{ w, changes }`, `{ w, overflow: true }` or `{ w, end }`, and the guest says `{ ready: true, platform }`
 *   once it answers. Bytes go in base64 and no line it writes reaches `GUEST_MAX_LINE`. Every path is taken to its real
 *   path and refused outside the roots in the same step that uses it, so a link that leads out reaches nothing; a
 *   program is only started in a folder inside them.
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
    // The machine's half (relay.ts) holds the same number.
    const WINDOW = 256 * 1024;
    const sockets = new Map();
    const sent = new Map();
    let next = 0;
    const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
    const server = net.createServer((socket) => {
        const c = next++;
        sockets.set(c, socket);
        send({ c, t: 'o' });
        sent.set(c, 0);
        socket.on('data', (data) => {
            if (sockets.get(c) !== socket) return;
            send({ c, t: 'd', d: data.toString('base64') });
            sent.set(c, sent.get(c) + data.length);
            if (sent.get(c) >= WINDOW) socket.pause();
        });
        socket.on('close', () => { sent.delete(c); if (sockets.delete(c)) send({ c, t: 'e' }); });
        socket.on('error', () => socket.destroy());
    });
    server.on('error', (error) => { process.stderr.write('ruimte-relay: ' + error.message + '\n'); process.exit(1); });
    server.listen(port, '127.0.0.1', () => send({ c: -1, t: 'r' }));
    lines((line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        const socket = sockets.get(frame.c);
        if (!socket) return;
        if (frame.t === 'd') {
            const data = Buffer.from(frame.d, 'base64');
            socket.write(data, (error) => { if (!error && data.length > 0) send({ c: frame.c, t: 'a', n: data.length }); });
        } else if (frame.t === 'a') {
            sent.set(frame.c, Math.max(0, sent.get(frame.c) - frame.n));
            if (sent.get(frame.c) < WINDOW) socket.resume();
        // Read on after the end, or a paused socket would never see the other side close.
        } else if (frame.t === 'e') { sockets.delete(frame.c); socket.end(); socket.resume(); }
    }, 0);
    process.stdin.on('end', () => process.exit(0));
}

function files() {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const childProcess = require('node:child_process');
    const net = require('node:net');
    const MAX_LINE = 4 * 1024 * 1024;
    // What an answer that is a list may take of a line, so a folder with long names is cut or paged instead of refused.
    const LIST_BYTES = 3 * 1024 * 1024;
    const READ_CHUNK = 1024 * 1024;
    const MAX_ENTRIES = 10000;
    const MAX_WATCH_PATHS = 1000;
    const PIPES_GRACE_MS = 2000;
    const COALESCE_MS = 100;
    const POLL_MS = 2000;
    const STREAM_START_MS = 200;
    const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
    // A pipe opened without O_NONBLOCK waits for its other end, and with it everything asked of this process.
    const O_SAFE = (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
    const folders = JSON.parse(arg);
    const roots = folders.roots.map((root) => path.resolve(root));
    const closed = folders.closed.map((folder) => path.resolve(folder));
    // Opened later, for a folder a program here named. Only ever that real folder, so a link put in its place leads nowhere.
    const opened = new Set();
    const scratches = new Set();
    const runs = new Map();
    const watches = new Map();

    const fail = (code, message) => Object.assign(new Error(message), { guestCode: code });
    const codeOf = (error) => {
        if (error.guestCode) return error.guestCode;
        switch (error.code) {
            case 'ENOENT': return 'not-found';
            case 'EEXIST': case 'ENOTEMPTY': return 'exists';
            case 'ENOTDIR': return 'not-a-directory';
            case 'EACCES': case 'EPERM': return 'denied';
            case 'EXDEV': return 'cross-device';
            default: return 'failed';
        }
    };
    const absent = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';
    const errorOf = (error) => ({ code: codeOf(error), message: String(error.message || error) });
    // Output of the programs that run waits while the machine is behind, so it never piles up here.
    let behind = false;
    process.stdout.on('drain', () => { behind = false; for (const run of runs.values()) run.resume(); });
    const send = (frame) => {
        let line = JSON.stringify(frame);
        if (line.length >= MAX_LINE) line = JSON.stringify(frame.w ? { w: frame.w, overflow: true } : { a: frame.a, ok: false, e: { code: 'too-large', message: 'the answer is too large' } });
        if (!process.stdout.write(line + '\n') && !behind) { behind = true; for (const run of runs.values()) run.pause(); }
    };

    const within = (root, real) => {
        const rel = path.relative(root, real);
        return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    };
    const realRoot = (root) => { try { return fs.realpathSync(root); } catch { return root; } };
    const guard = (real, given) => {
        if (closed.some((folder) => within(folder, real) || within(realRoot(folder), real))) throw fail('outside-root', given + ' is closed to this machine');
        if (!roots.map(realRoot).concat([...opened], [...scratches]).some((root) => within(root, real))) throw fail('outside-root', given + ' is outside the folders this environment shares');
        return real;
    };
    const absolute = (given) => {
        if (typeof given !== 'string' || !path.isAbsolute(given)) throw fail('outside-root', String(given) + ' is not an absolute path');
        return path.resolve(given);
    };
    // The real path of something that exists, links followed.
    const real = (given) => guard(fs.realpathSync(absolute(given)), given);
    const lstatOrNull = (full) => { try { return fs.lstatSync(full); } catch (error) { if (absent(error)) return null; throw error; } };
    // Where a path that may not exist yet lands: the real path of its nearest ancestor with the rest after it.
    const landed = (full, given) => {
        const rest = [];
        let current = full;
        while (true) {
            let found = null;
            try { found = fs.realpathSync(current); } catch (error) { if (!absent(error)) throw error; }
            if (found !== null) return path.join(found, ...rest.reverse());
            // Nothing is made through a link that leads nowhere, since that would land where it points.
            if (lstatOrNull(current)) throw fail('not-found', given + ' goes through a link that leads nowhere');
            const parent = path.dirname(current);
            if (parent === current) return full;
            rest.push(path.basename(current));
            current = parent;
        }
    };
    // The file a write to this path changes: what a link at its end leads to, refused when that is outside too.
    const landing = (given) => guard(landed(absolute(given), given), given);
    // The entry itself, a link not followed: its folder's real path with its own name.
    const entry = (given) => {
        const full = absolute(given);
        const parent = path.dirname(full);
        if (parent === full) return guard(full, given);
        return guard(path.join(landed(parent, given), path.basename(full)), given);
    };
    // An entry that may go. A shared folder itself may not: it is a mount, or what a project stands on.
    const removable = (given) => {
        const target = entry(given);
        if (opened.has(target) || roots.some((root) => target === root || target === realRoot(root))) throw fail('outside-root', given + ' is a folder this environment shares');
        return target;
    };

    const kindOf = (stats) => stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? 'symlink' : 'other';
    const identityOf = (stats) => stats.dev + ':' + stats.ino + ':' + stats.birthtimeMs;
    const statOf = (stats) => ({ kind: kindOf(stats), size: stats.size, mtimeMs: Math.floor(stats.mtimeMs), mode: stats.mode & 0o7777, identity: identityOf(stats) });
    const bytesOf = (data) => Buffer.from(typeof data === 'string' ? data : '', 'base64');

    // Opens a regular file at a path that was just resolved, and looks again once it is open: a folder on the way that
    // became a link since would have led the open elsewhere, and nothing was read or written yet.
    const openFile = (target, given, flags, mode) => {
        const fd = fs.openSync(target, flags | O_SAFE, mode);
        try {
            const stats = fs.fstatSync(fd);
            if (!stats.isFile()) throw fail('failed', given + ' is not a file');
            if (identityOf(fs.lstatSync(guard(fs.realpathSync(target), given))) !== identityOf(stats)) throw fail('outside-root', given + ' was replaced while it was opened');
            return fd;
        } catch (error) { fs.closeSync(fd); throw error; }
    };
    const modeOf = (mode) => typeof mode === 'number' ? mode : undefined;
    const writeTo = (target, given, data, flags, mode) => {
        const fd = openFile(target, given, O_WRONLY | flags, mode === undefined ? 0o666 : mode);
        try {
            if (!(flags & O_APPEND)) fs.ftruncateSync(fd, 0);
            for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at);
            if (mode !== undefined) fs.fchmodSync(fd, mode);
        } finally { fs.closeSync(fd); }
    };

    const tempBeside = (target) => path.join(path.dirname(target), '.' + path.basename(target) + '.ruimte-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp');
    // A save in two steps, for what does not fit one request: 'stage' makes the temporary file beside the target,
    // 'append' fills it, and 'commit' resolves the target again and puts the file there.
    const staged = new Map();
    const stage = (args) => {
        const target = landing(args.p);
        const temp = tempBeside(target);
        writeTo(temp, args.p, Buffer.alloc(0), O_CREAT | O_EXCL, 0o600);
        staged.set(temp, args.p);
        return temp;
    };
    const append = (args) => {
        if (!staged.has(args.t)) throw fail('failed', 'no save goes on there');
        writeTo(args.t, staged.get(args.t), bytesOf(args.d), O_APPEND);
        return null;
    };
    const abandon = (args) => { if (staged.delete(args.t)) fs.rmSync(args.t, { force: true }); return null; };
    const commit = (args) => {
        const given = staged.get(args.t);
        if (given === undefined) throw fail('failed', 'no save goes on there');
        const target = landing(given);
        if (path.dirname(target) !== path.dirname(args.t)) throw fail('outside-root', given + ' leads elsewhere since its save began');
        let mode = modeOf(args.mode);
        if (mode === undefined) { const stats = lstatOrNull(target); mode = stats ? stats.mode & 0o7777 : 0o666 & ~process.umask(); }
        fs.chmodSync(args.t, mode);
        fs.renameSync(args.t, target);
        staged.delete(args.t);
        return null;
    };
    const write = (args) => {
        if (!args.atomic) { writeTo(landing(args.p), args.p, bytesOf(args.d), O_CREAT, modeOf(args.mode)); return null; }
        const temp = stage(args);
        try {
            append({ t: temp, d: args.d });
            return commit({ t: temp, mode: args.mode });
        } catch (error) { abandon({ t: temp }); throw error; }
    };

    const read = (args) => {
        const offset = Math.max(0, Number(args.offset) || 0);
        const length = Math.max(0, Math.min(args.length === undefined ? READ_CHUNK : Number(args.length) || 0, READ_CHUNK));
        const fd = openFile(real(args.p), args.p, O_RDONLY);
        try {
            const buffer = Buffer.alloc(length);
            let filled = 0;
            while (filled < length) {
                const count = fs.readSync(fd, buffer, filled, length - filled, offset + filled);
                if (count === 0) break;
                filled += count;
            }
            return buffer.subarray(0, filled).toString('base64');
        } finally { fs.closeSync(fd); }
    };

    // The two files are open and checked before the first byte goes over, so what happens to their paths since changes nothing.
    async function copy(args) {
        const source = openFile(real(args.from), args.from, O_RDONLY);
        let target;
        let fd;
        try {
            target = args.exclusive ? entry(args.to) : landing(args.to);
            fd = openFile(target, args.to, O_WRONLY | O_CREAT | (args.exclusive ? O_EXCL : 0), 0o600);
        } catch (error) { fs.closeSync(source); throw error; }
        const part = (work) => new Promise((done, failed) => work((error, count) => error ? failed(error) : done(count)));
        try {
            fs.ftruncateSync(fd, 0);
            const buffer = Buffer.alloc(READ_CHUNK);
            for (let offset = 0; ;) {
                const count = await part((done) => fs.read(source, buffer, 0, buffer.length, offset, done));
                if (count === 0) break;
                for (let at = 0; at < count;) at += await part((done) => fs.write(fd, buffer, at, count - at, offset + at, done));
                offset += count;
            }
            fs.fchmodSync(fd, fs.fstatSync(source).mode & 0o7777);
            return null;
        } catch (error) {
            if (args.exclusive) fs.rmSync(target, { force: true });
            throw error;
        } finally { fs.closeSync(source); fs.closeSync(fd); }
    }

    // Every name in a page of its own order, so the pages together are the whole folder however large it is.
    async function names(args) {
        const found = (await fs.promises.readdir(real(args.p), { withFileTypes: true }))
            .filter((dirent) => typeof args.after !== 'string' || dirent.name > args.after)
            .sort((a, b) => (a.name < b.name ? -1 : 1));
        const page = [];
        let bytes = 0;
        for (const dirent of found) {
            const name = { name: dirent.name, kind: kindOf(dirent) };
            bytes += JSON.stringify(name).length + 1;
            if (page.length >= MAX_ENTRIES || bytes > LIST_BYTES) break;
            page.push(name);
        }
        return { names: page, more: page.length < found.length };
    }

    async function list(args) {
        const depth = Math.max(1, Number(args.depth) || 1);
        const hidden = args.hidden !== false;
        const limit = Math.max(1, Math.min(Number(args.limit) || MAX_ENTRIES, MAX_ENTRIES));
        const start = real(args.p);
        const entries = [];
        let bytes = 0;
        let truncated = false;
        let full = false;
        // Names are joined onto the path as asked, so an answer never hands out where a link led.
        const walk = async (shown, actual, level) => {
            let found;
            try { found = await fs.promises.readdir(actual); } catch (error) { if (level > 1 && absent(error)) return; if (level > 1 && codeOf(error) === 'denied') { truncated = true; return; } throw error; }
            for (const name of found) {
                if (!hidden && name.startsWith('.')) continue;
                let stats;
                try { stats = await fs.promises.lstat(path.join(actual, name)); } catch (error) { if (absent(error)) continue; throw error; }
                const entry = { path: path.join(shown, name), name, ...statOf(stats) };
                bytes += JSON.stringify(entry).length + 1;
                if (entries.length >= limit || bytes > LIST_BYTES) { truncated = true; full = true; return; }
                entries.push(entry);
                if (stats.isDirectory() && level < depth) await walk(path.join(shown, name), path.join(actual, name), level + 1);
                if (full) return;
            }
        };
        await walk(path.resolve(args.p), start, 1);
        return { entries, truncated };
    }

    function rename(args) {
        const from = removable(args.from);
        const to = entry(args.to);
        if (!args.noReplace) { fs.renameSync(from, to); return null; }
        // A hard link refuses a taken name in the same call that makes it; a folder has none, so it is looked for first.
        if (fs.lstatSync(from).isDirectory()) {
            if (lstatOrNull(to)) throw fail('exists', args.to + ' is already there');
            fs.renameSync(from, to);
            return null;
        }
        fs.linkSync(from, to);
        fs.unlinkSync(from);
        return null;
    }

    function scratch() {
        const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ruimte-')));
        scratches.add(folder);
        return folder;
    }

    async function deleteTree(args) {
        const target = removable(args.p);
        await fs.promises.rm(target, { recursive: true });
        scratches.delete(target);
        return null;
    }

    // A program, its output told as it comes in frames { o, s, d } of the call's id. A limit is kept here: past it the
    // rest is dropped where it is written, or the program is ended.
    function run(args, q) {
        const group = process.platform !== 'win32';
        const cwd = (() => { try { return real(args.cwd); } catch (error) { if (absent(error)) throw fail('not-started', args.cwd + ' is not there'); throw error; } })();
        const argv = args.argv.map(String);
        const notStarted = (error) => fail('not-started', argv[0] + ' could not be started: ' + error.message);
        let resolve;
        let reject;
        const ended = new Promise((done, failed) => { resolve = done; reject = failed; });
        let child;
        try {
            child = childProcess.spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...(args.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
        } catch (error) { throw notStarted(error); }
        // First of all, since an error nobody listens to ends this process and every call with it.
        child.on('error', (error) => { if (!child.pid) reject(notStarted(error)); });
        // Without file descriptors left there is no stdio, and why comes in the error.
        if (!child.stdin || !child.stdout || !child.stderr) return ended;
        const inputClosed = new Promise((done) => child.stdin.once('close', done));
        let failure = null;
        let truncated = false;
        let stopping = false;
        let timer = null;
        const signal = (name) => { try { if (group) process.kill(-child.pid, name); else child.kill(name); } catch {} };
        const stop = () => {
            if (stopping || !child.pid) return;
            stopping = true;
            clearTimeout(timer);
            signal('SIGTERM');
            if (typeof args.killAfterMs !== 'number') return;
            timer = setTimeout(() => {
                signal('SIGKILL');
                // What left the group keeps the pipes open, and the call would wait on it forever.
                timer = setTimeout(() => reject(failure || fail('canceled', argv[0] + ' was canceled, and what it started still runs')), PIPES_GRACE_MS);
            }, args.killAfterMs);
        };
        const tell = (name, limit) => {
            let room = typeof limit.maxBytes === 'number' ? limit.maxBytes : Infinity;
            child[name].on('data', (chunk) => {
                const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
                room -= kept.length;
                for (let at = 0; at < kept.length; at += READ_CHUNK) send({ o: q, s: name, d: kept.subarray(at, at + READ_CHUNK).toString('base64') });
                if (kept.length === chunk.length) return;
                truncated = true;
                if (limit.past === 'stop') { failure = failure || fail('too-large', argv[0] + ' wrote more than ' + limit.maxBytes + ' bytes'); stop(); }
            });
        };
        tell('stdout', args.stdout);
        tell('stderr', args.stderr);
        if (typeof args.timeoutMs === 'number') timer = setTimeout(() => { failure = failure || fail('timeout', argv[0] + ' did not end within ' + args.timeoutMs + ' ms'); stop(); }, args.timeoutMs);
        child.on('close', (code) => {
            if (failure) reject(failure);
            // A program a signal ended has the code a shell gives it.
            else resolve({ code: code === null ? 128 + (os.constants.signals[child.signalCode] || 0) : code, truncated });
        });
        child.stdin.on('error', () => {});
        if (args.stdin === 'none') child.stdin.end();
        const held = { stdin: child.stdin, inputClosed, stop, signal, pause: () => { child.stdout.pause(); child.stderr.pause(); }, resume: () => { child.stdout.resume(); child.stderr.resume(); } };
        runs.set(q, held);
        if (behind) held.pause();
        return ended.finally(() => { clearTimeout(timer); runs.delete(q); });
    }
    // The input of a program piece by piece, since a request holds only so much. Answered once the program took it.
    const feed = async (args) => {
        const run = runs.get(Number(args.run));
        if (!run || run.stdin.destroyed) return null;
        await Promise.race([run.inputClosed, new Promise((done) => { if (args.last) run.stdin.end(bytesOf(args.d), done); else run.stdin.write(bytesOf(args.d), done); })]);
        return null;
    };
    // Whether a server listens in here, on a loopback the machine's own does not reach.
    const connect = (args) => new Promise((done) => {
        const socket = net.connect({ host: String(args.host), port: Number(args.port) });
        const finish = (open) => { clearTimeout(timer); socket.destroy(); done(open); };
        const timer = setTimeout(() => finish(false), Number(args.timeoutMs));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
    const kill = (args) => { const run = runs.get(Number(args.run)); if (run) run.stop(); return null; };

    /*
     * On a Mac all watchers of this process share one stream of events, which starts over whenever one joins or leaves
     * and tells nothing of what happens until it runs. So every watch then hears that anything may have changed.
     */
    let restarting = null;
    const streamRestarted = () => {
        if (process.platform !== 'darwin') return;
        clearTimeout(restarting);
        restarting = setTimeout(() => { for (const held of watches.values()) held.tell(null); }, STREAM_START_MS);
    };

    function watch(args) {
        const id = Number(args.id);
        const recursive = args.recursive !== false;
        const shown = path.resolve(args.root);
        const actual = real(args.root);
        const pending = new Map();
        let overflow = false;
        let flush = null;
        let close = () => {};
        const finish = () => { watches.delete(id); clearTimeout(flush); clearInterval(present); close(); };
        const end = (error) => { if (watches.has(id)) { finish(); send({ w: id, end: errorOf(error) }); } };
        // A watcher stays silent once its folder is gone, and on a Mac about its going too.
        const checkPresent = () => { try { fs.lstatSync(actual); } catch (error) { end(error); } };
        const present = setInterval(checkPresent, POLL_MS);
        const at = (rel) => rel === '' ? actual : path.join(actual, rel);
        const kindNow = (rel, told) => {
            if (told !== 'moved') return told;
            try { fs.lstatSync(at(rel)); return 'created'; } catch (error) { return absent(error) ? 'removed' : 'changed'; }
        };
        const tell = (rel, told) => {
            if (rel === null || pending.size >= MAX_WATCH_PATHS) overflow = true;
            else if (pending.get(rel) !== 'moved') pending.set(rel, told);
            if (flush) return;
            flush = setTimeout(() => {
                flush = null;
                const changes = [...pending].map(([name, how]) => ({ path: path.join(shown, name), kind: kindNow(name, how) }));
                send(overflow ? { w: id, overflow: true } : { w: id, changes });
                pending.clear();
                overflow = false;
                checkPresent();
            }, COALESCE_MS);
        };
        const poll = () => {
            // Without a watcher the tree is compared every few seconds. One too large for that has no watch, and its owner hears so.
            const scan = () => {
                const seen = new Map();
                const visit = (rel, level) => {
                    let found;
                    try { found = fs.readdirSync(at(rel)); } catch (error) { if (level > 1 && absent(error)) return; throw error; }
                    for (const name of found) {
                        const next = path.join(rel, name);
                        const stats = lstatOrNull(at(next));
                        if (!stats) continue;
                        if (seen.size >= MAX_ENTRIES) throw fail('too-large', shown + ' holds too many files to watch without a watcher');
                        seen.set(next, identityOf(stats) + ':' + stats.mtimeMs + ':' + stats.size);
                        if (recursive && stats.isDirectory() && name !== 'node_modules') visit(next, level + 1);
                    }
                };
                visit('', 1);
                return seen;
            };
            let seen = scan();
            const timer = setInterval(() => {
                let now;
                try { now = scan(); } catch (error) { end(error); return; }
                for (const [name, state] of now) if (seen.get(name) !== state) tell(name, seen.has(name) ? 'changed' : 'created');
                for (const name of seen.keys()) if (!now.has(name)) tell(name, 'removed');
                seen = now;
            }, POLL_MS);
            close = () => clearInterval(timer);
        };
        watches.set(id, { finish, tell });
        try {
            const watcher = fs.watch(actual, { recursive }, (event, filename) => tell(filename ? String(filename) : null, event === 'rename' ? 'moved' : 'changed'));
            close = () => { watcher.close(); streamRestarted(); };
            watcher.on('error', () => {
                if (!watches.has(id)) return;
                close();
                // What came between is not known, so it reads as everything.
                try { poll(); tell(null); } catch (error) { end(error); }
            });
        } catch {
            try { poll(); } catch (error) { finish(); throw error; }
            return null;
        }
        streamRestarted();
        return null;
    }

    const OPS = {
        stat: (args) => statOf(fs.statSync(real(args.p))),
        lstat: (args) => statOf(fs.lstatSync(entry(args.p))),
        realpath: (args) => real(args.p),
        read,
        names,
        list,
        write,
        stage,
        append,
        commit,
        abandon,
        mkdir: (args) => { fs.mkdirSync(landing(args.p), { recursive: Boolean(args.recursive), mode: modeOf(args.mode) }); return null; },
        copy,
        rename,
        delete: (args) => { const target = removable(args.p); if (fs.lstatSync(target).isDirectory()) fs.rmdirSync(target); else fs.unlinkSync(target); return null; },
        deleteTree,
        scratch,
        run,
        feed,
        kill,
        connect,
        watch,
        allow: (args) => {
            const real = (Array.isArray(args.roots) ? args.roots : []).filter((root) => typeof root === 'string' && path.isAbsolute(root) && realRoot(root) === root && lstatOrNull(root));
            for (const root of real) opened.add(root);
            return real;
        },
        unwatch: (args) => { const held = watches.get(Number(args.id)); if (held) held.finish(); return null; }
    };

    lines(async (line) => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (!frame || typeof frame.q !== 'number') return;
        try {
            const op = Object.prototype.hasOwnProperty.call(OPS, frame.op) ? OPS[frame.op] : null;
            if (!op) throw fail('failed', 'no operation ' + String(frame.op));
            const result = await op(frame.args || {}, frame.q);
            send({ a: frame.q, ok: true, r: result });
        } catch (error) {
            send({ a: frame.q, ok: false, e: errorOf(error) });
        }
    }, MAX_LINE);
    const leave = () => {
        for (const run of runs.values()) run.signal('SIGKILL');
        for (const temp of staged.keys()) { try { fs.rmSync(temp, { force: true }); } catch {} }
        for (const folder of scratches) { try { fs.rmSync(folder, { recursive: true, force: true }); } catch {} }
        process.exit(0);
    };
    let leaving = false;
    const end = () => {
        if (leaving) return;
        leaving = true;
        if (runs.size === 0) { leave(); return; }
        // Git removes its lock files on this, and nobody is left to wait for more.
        for (const run of runs.values()) run.signal('SIGTERM');
        setTimeout(leave, PIPES_GRACE_MS);
    };
    process.stdin.on('end', end);
    // An exec that hands its signals on ends this process too, and what it started would go on without it.
    for (const name of ['SIGTERM', 'SIGHUP']) process.on(name, end);
    // Nobody reads anymore, which the end of the input says too.
    process.stdout.on('error', () => {});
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
