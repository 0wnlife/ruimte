import type { MainCanvas, MainCanvasChange } from '@ruimte/contracts';
import i18next from 'i18next';
import { confirmEnding } from '@/main-canvas/ending';
import { MainCanvasHistory, type HistoryMove, type MadeStep, type StepChoice } from '@/main-canvas/history';
import { stepOf } from '@/main-canvas/rules';
import { mainCanvasesOf, makeGround, saveMainCanvases, useMainCanvases } from '@/state/main-canvases';
import { toastFailure, useToasts } from '@/state/toasts';
import { TransportError, type Transport } from '@/transport-api/transport';

/* What the machine answers to a save it will never take. After any other failure the same step may still work. */
const REFUSED_FOR_GOOD: ReadonlySet<string> = new Set(['canvas-not-found', 'canvas-taken', 'rev-conflict']);

function refusedForGood(error: unknown): boolean {
    return error instanceof TransportError && REFUSED_FOR_GOOD.has(error.code);
}

/*
 * The saves of one machine's main canvases and the way back through them. One save at a time, each worked out on what the
 * one before it left, so two quick moves never meet as a conflict; a machine that does not answer holds up no other.
 */
export class MainCanvasSaves {
    readonly endpointId: string;
    readonly transport: Transport;
    private readonly history = new MainCanvasHistory();
    private saving: Promise<unknown> = Promise.resolve();

    constructor(endpointId: string, transport: Transport) {
        this.endpointId = endpointId;
        this.transport = transport;
    }

    list(): readonly MainCanvas[] {
        return mainCanvasesOf(useMainCanvases.getState(), this.endpointId);
    }

    /*
     * Saves what `work` makes of the list, as one step to undo. `from` is where the person stood. Null when there was
     * nothing to save or it failed, which is said here.
     */
    save(work: (mainCanvases: readonly MainCanvas[]) => MainCanvasChange[] | null, from: Omit<MadeStep, 'changes'>): Promise<MadeStep | null> {
        return this.inTurn(async () => {
            const mainCanvases = this.list();
            const changes = work(mainCanvases);

            if (changes === null) {
                return null;
            }

            try {
                if (!(await this.send(changes))) {
                    return null;
                }
            } catch (e) {
                toastFailure(i18next.t('canvas:mainCanvas.saveFailed'), e);

                return null;
            }

            const step = { ...from, changes: stepOf(mainCanvases, changes) };
            this.history.add(step);

            return step;
        });
    }

    /* Takes back or repeats a step. Null when nothing was, which is said here too. */
    move(way: HistoryMove, choice: StepChoice): Promise<MadeStep | null> {
        return this.inTurn(async () => {
            const taken = this.history.take(way, this.list(), choice);
            const failed = i18next.t(way === 'undo' ? 'canvas:mainCanvas.undoFailed' : 'canvas:mainCanvas.redoFailed');

            if (taken.kind === 'overtaken') {
                useToasts.getState().show({ kind: 'error', title: failed, description: i18next.t('canvas:mainCanvas.overtaken') });
            }

            if (taken.kind !== 'changes') {
                return null;
            }

            try {
                if (!(await this.send(taken.changes))) {
                    return null;
                }
            } catch (e) {
                if (refusedForGood(e)) {
                    this.history.drop(taken.step);
                }

                toastFailure(failed, e);

                return null;
            }

            this.history.moved(way, taken.step);

            return taken.step;
        });
    }

    /* Gives a main canvas its ground, after the saves before it. False when it has none, which is said here. */
    makeGround(id: string): Promise<boolean> {
        return this.inTurn(async () => {
            try {
                await makeGround(this.endpointId, this.transport, id);
            } catch (e) {
                toastFailure(i18next.t('canvas:mainCanvas.addFailed'), e);

                return false;
            }

            return true;
        });
    }

    /*
     * Saves these changes once the person confirmed what they end, which an undo or a redo may do too. Asks again when
     * something was put there meanwhile. False when a main canvas stays because of that question.
     */
    private async send(changes: readonly MainCanvasChange[]): Promise<boolean> {
        for (let isRetry = false; ; isRetry = true) {
            const confirmed = await confirmEnding(this.endpointId, this.transport, this.list(), changes);

            if (confirmed === null) {
                return false;
            }

            try {
                await saveMainCanvases(this.endpointId, this.transport, confirmed.changes);

                return true;
            } catch (e) {
                // Another round without a question would only repeat the same save.
                if (!(e instanceof TransportError) || e.code !== 'ground-changed' || (isRetry && !confirmed.asked)) {
                    throw e;
                }
            }
        }
    }

    private inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
        const next = this.saving.then(run, run);
        this.saving = next.catch(() => null);

        return next;
    }
}

const machines = new Map<string, MainCanvasSaves>();

export function savesOf(endpointId: string, transport: Transport): MainCanvasSaves {
    const known = machines.get(endpointId);

    // A machine that was taken off the list and added again has another link, and its old steps are of no use on it.
    if (known !== undefined && known.transport === transport) {
        return known;
    }

    const saves = new MainCanvasSaves(endpointId, transport);
    machines.set(endpointId, saves);

    return saves;
}

/* Lets go of the steps of every other machine. */
export function keepSaves(endpointIds: ReadonlySet<string>): void {
    for (const endpointId of [...machines.keys()]) {
        if (!endpointIds.has(endpointId)) {
            machines.delete(endpointId);
        }
    }
}
