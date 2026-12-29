import { randomBytes } from 'node:crypto';
import { bestEffort } from '../best-effort.ts';
import { pidFileOf, PROCESS_STAT, type InsideSignal } from './boot.ts';

/* Runs one short program inside the environment the process is in, and answers its stdout. */
export type RunInside = (argv: readonly string[]) => Promise<string>;

/* What reaches a process inside an environment, where a signal to its exec client on the machine does not. */
export interface InsideProcess {
    // For `bootArgs`: where the boot script notes the process.
    readonly pidFile: string;
    /* One signal with nothing after it, such as a Ctrl+C. */
    signal(signal: InsideSignal): void;
    /*
     * Ends it and what it started: a TERM, `graceMs` to leave, then a KILL. A caller ends the exec client on the machine
     * only once this answered, since the connection may be the only way in.
     */
    stop(options?: { graceMs?: number }): Promise<'gone' | 'left'>;
    /*
     * The exec client on the machine exited. That is no proof the process did, since a lost connection ends the client
     * too, so one that still runs is stopped.
     */
    ended(): Promise<'gone' | 'left'>;
}

const STOP_GRACE_MS = 2_000;

/*
 * Runs as `sh -c SIGNAL_SCRIPT ruimte-stop <pidfile> <signal|stop|ended> <signal name|grace ms> [leftover...]`, one exec for
 * a whole stop, so losing the connection halfway does not leave a TERM without its KILL. It prints `gone` or `left`.
 *
 * With /proc it reaches every process of the session the boot script noted, also a job an interactive shell put in a
 * group of its own; without it the process group, and a process that leads neither alone. The start time tells the
 * process from a later one with its pid. A pid is not given out again while a session or group still carries it, so what
 * a leader that is gone left behind is still found by that number.
 */
export const SIGNAL_SCRIPT = [
    ...PROCESS_STAT,
    'pidfile=$1; mode=$2; how=$3; shift 3; waited=0',
    // Not every `sleep` takes a fraction.
    'pause() { if sleep 0.1 2>/dev/null; then waited=$((waited + 100)); else sleep 1; waited=$((waited + 1000)); fi; }',
    '[ -r /proc/self/stat ] && proc=1 || proc=',
    'started() { if [ -n "$proc" ]; then ruimte_stat "$1" && printf %s "$ruimte_start"; else ruimte_ps_start "$1"; fi; }',
    'replaced() { now=$(started "$pid"); [ -n "$start" ] && [ -n "$now" ] && [ "$now" != "$start" ]; }',
    'leads() { replaced && return 1; if [ -n "$proc" ]; then ruimte_stat "$pid" && [ "$ruimte_state" != Z ]; else kill -0 "$pid" 2>/dev/null; fi; }',
    'members() {',
    '    replaced && return',
    '    if [ "$kind" = pid ]; then leads && printf "%s " "$pid"; return; fi',
    '    if [ -z "$proc" ]; then kill -0 "-$pid" 2>/dev/null && printf "%s" "-$pid"; return; fi',
    '    for entry in /proc/[0-9]*; do',
    '        ruimte_stat "${entry#/proc/}" && [ "$ruimte_state" != Z ] || continue',
    '        if [ "$kind" = session ]; then of=$ruimte_session; else of=$ruimte_group; fi',
    '        [ "$of" = "$pid" ] && printf "%s " "${entry#/proc/}"',
    '    done',
    '}',
    'await_gone() { waited=0; while [ -n "$(members)" ] && [ "$waited" -lt "$1" ]; do pause; done; }',
    // A stop right after the start can come before the boot script noted anything.
    'if [ "$mode" != ended ]; then while [ ! -s "$pidfile" ] && [ "$waited" -lt 2000 ]; do pause; done; fi',
    'pid=; kind=; start=',
    '[ -s "$pidfile" ] && read -r pid kind start < "$pidfile"',
    'case $pid in (""|*[!0-9]*|0|1) rm -f "$pidfile" "$@"; printf gone; exit 0 ;; esac',
    'if [ "$mode" = signal ]; then targets=$(members); [ -n "$targets" ] && kill "-$how" $targets 2>/dev/null; exit 0; fi',
    // A process that ended by itself leaves what it put in the background, as it does on the machine.
    'if [ "$mode" = ended ] && ! leads; then rm -f "$pidfile" "$@"; printf gone; exit 0; fi',
    'targets=$(members); [ -n "$targets" ] && kill -TERM $targets 2>/dev/null',
    'await_gone "$how"',
    'targets=$(members); [ -n "$targets" ] && kill -KILL $targets 2>/dev/null && await_gone 1000',
    'if [ -n "$(members)" ]; then printf left; else rm -f "$pidfile" "$@"; printf gone; fi',
    'exit 0'
].join('\n');

/*
 * One life of a process inside, under a pid file of its own whatever `id` was used before, so a cleanup of the life before
 * never takes the next one's. `leftovers` are files inside that go with it, read when it ends, so one written later counts. What is asked of it runs one after another.
 */
export function insideProcess(id: string, run: RunInside, leftovers: readonly string[] = []): InsideProcess {
    const pidFile = pidFileOf(`${id}-${randomBytes(4).toString('hex')}`);
    let queue: Promise<unknown> = Promise.resolve();
    let stopping: Promise<'gone' | 'left'> | null = null;
    let gone = false;

    const next = async (mode: 'signal' | 'stop' | 'ended', how: string): Promise<'gone' | 'left'> => {
        let answer = '';
        const work = queue.then(async () => {
            if (!gone) {
                answer = await run(['sh', '-c', SIGNAL_SCRIPT, 'ruimte-stop', pidFile, mode, how, ...leftovers]);
            }
        });

        queue = bestEffort(`Reaching ${id} inside its environment`, work);
        await queue;
        gone ||= answer.trim() === 'gone';

        return gone ? 'gone' : 'left';
    };

    return {
        pidFile,
        signal: (signal) => {
            void next('signal', signal);
        },
        stop: ({ graceMs = STOP_GRACE_MS } = {}) => {
            stopping ??= next('stop', String(graceMs)).finally(() => {
                stopping = null;
            });

            return stopping;
        },
        ended: () => next('ended', String(STOP_GRACE_MS))
    };
}
