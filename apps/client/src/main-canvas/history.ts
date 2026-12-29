import type { MainCanvas, MainCanvasChange } from '@ruimte/contracts';
import { reversed, undoing, type MainCanvasStep } from '@/main-canvas/rules';

/* How many saves of one machine the undo key walks back through. */
const KEPT = 50;

export type HistoryMove = 'undo' | 'redo';

/* What a move through the history saves, or that something else changed since, which leaves nothing to take back. */
type Taken = { kind: 'changes'; step: MainCanvasStep; changes: MainCanvasChange[] } | { kind: 'overtaken' } | { kind: 'nothing' };

/* The saves a person made here to the main canvases of one machine, for the undo key and the Undo of a toast. */
export class MainCanvasHistory {
    private past: MainCanvasStep[] = [];
    private future: MainCanvasStep[] = [];

    add(step: MainCanvasStep): void {
        this.past = [...this.past, step].slice(-KEPT);
        this.future = [];
    }

    /* The newest step this way, or one step by itself, as a toast offers it. A step that was overtaken is let go. */
    take(move: HistoryMove, mainCanvases: readonly MainCanvas[], only?: MainCanvasStep): Taken {
        const steps = move === 'undo' ? this.past : this.future;
        const step = only === undefined ? steps.at(-1) : steps.find((candidate) => candidate === only);

        if (step === undefined) {
            return { kind: 'nothing' };
        }

        const changes = undoing(mainCanvases, move === 'undo' ? step : reversed(step));

        if (changes === null) {
            this.drop(step);

            return { kind: 'overtaken' };
        }

        return { kind: 'changes', step, changes };
    }

    /* A step that was saved the other way, so the opposite key takes it back. */
    moved(move: HistoryMove, step: MainCanvasStep): void {
        this.drop(step);

        if (move === 'undo') {
            this.future = [...this.future, step];
        } else {
            this.past = [...this.past, step];
        }
    }

    private drop(step: MainCanvasStep): void {
        this.past = this.past.filter((candidate) => candidate !== step);
        this.future = this.future.filter((candidate) => candidate !== step);
    }
}
