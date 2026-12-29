import type { MainCanvas, MainCanvasChange } from '@ruimte/contracts';
import type { Camera } from '@/canvas-model/math';
import { reversed, undoing, type MainCanvasStep } from '@/main-canvas/rules';

/* How many saves of one machine the undo key walks back through. */
const KEPT = 50;

export type HistoryMove = 'undo' | 'redo';

/* One save a person made, and what stood on screen just before it, so taking it back leads there again. */
export interface MadeStep {
    changes: MainCanvasStep;
    projectId: string;
    shown: { id: string; camera: Camera } | null;
}

/* Whether a step changed this main canvas. */
export function touches(step: MadeStep, id: string): boolean {
    return step.changes.some((change) => change.id === id);
}

/* The step a move takes: the newest one that changed the main canvas `on`, or the one a toast names. */
export type StepChoice = { on: string } | { step: MadeStep };

/* What a move through the history saves, or that something else changed since, which leaves nothing to take back. */
type Taken = { kind: 'changes'; step: MadeStep; changes: MainCanvasChange[] } | { kind: 'overtaken' } | { kind: 'nothing' };

/* The saves a person made here to the main canvases of one machine, for the undo key and the Undo of a toast. */
export class MainCanvasHistory {
    private past: MadeStep[] = [];
    private future: MadeStep[] = [];

    add(step: MadeStep): void {
        this.past = [...this.past, step].slice(-KEPT);
        // A new step ends the redo of the main canvases it changed; those of another one still fit what stands there.
        this.future = this.future.filter((undone) => !step.changes.some(({ id }) => touches(undone, id)));
    }

    /* A step that was overtaken is let go. */
    take(move: HistoryMove, mainCanvases: readonly MainCanvas[], choice: StepChoice): Taken {
        const steps = move === 'undo' ? this.past : this.future;
        const step = steps.findLast((candidate) => ('step' in choice ? candidate === choice.step : touches(candidate, choice.on)));

        if (step === undefined) {
            return { kind: 'nothing' };
        }

        const changes = undoing(mainCanvases, move === 'undo' ? step.changes : reversed(step.changes));

        if (changes === null) {
            this.drop(step);

            return { kind: 'overtaken' };
        }

        return { kind: 'changes', step, changes };
    }

    /* A step that was saved the other way, so the opposite key takes it back. */
    moved(move: HistoryMove, step: MadeStep): void {
        this.drop(step);

        if (move === 'undo') {
            this.future = [...this.future, step];
        } else {
            this.past = [...this.past, step];
        }
    }

    /* Lets go of a step that can no longer be taken back or made again, so the next press reaches the one before it. */
    drop(step: MadeStep): void {
        this.past = this.past.filter((candidate) => candidate !== step);
        this.future = this.future.filter((candidate) => candidate !== step);
    }
}
