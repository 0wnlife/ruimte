import { isNodeActive, maximizedNodeOf, type CanvasState } from '@/state/canvas';
import { cardHolds, derivedCardOf, derivedOwnerOf } from '@/surface/canvas/node-body';

/* Whether the wheel over this element scrolls a node's own content: only in the node a person works in, or a card beside it that holds its focus. */
export function nodeTakesWheel(canvas: CanvasState, target: EventTarget | null): boolean {
    const cardId = derivedCardOf(target);

    if (cardId !== null) {
        return cardHolds(canvas, cardId);
    }

    const body = target instanceof Element ? target.closest('[data-node-body]') : null;
    const ownerId = derivedOwnerOf(target) ?? body?.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null;

    return ownerId !== null && (isNodeActive(canvas.bodyFocusId, ownerId) || maximizedNodeOf(canvas) === ownerId);
}
