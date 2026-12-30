import { OutboxWorker, type OutboxHandlers } from '@adecore/agents/coordination';
import { traitsOf } from './kinds/index.ts';
import type { OutboxEntry, OutboxWork } from './outbox.ts';

type OutboxHandler<Entry> = (entry: Entry) => Promise<Awaited<ReturnType<OutboxHandlers<OutboxWork>[OutboxWork['kind']]>>>;

/* Looks whether the chat of an entry may take a turn nobody sends, right before the handler that opens it. */
export type TurnGate = <Entry extends OutboxEntry>(handler: OutboxHandler<Entry>) => OutboxHandler<Entry>;

/*
 * The worker of the outbox, which takes no handler for a kind that opens turns without the look at
 * where its chat may run. A kind says which it is (`turn` in `kind.ts`), so a new one that would open
 * turns past the look keeps the machine from starting instead of being found later.
 */
export class TurnWorker extends OutboxWorker<OutboxWork> {
    override handle<Kind extends OutboxWork['kind']>(kind: Kind, handler: OutboxHandlers<OutboxWork>[Kind]): void {
        if (traitsOf(kind).turn === 'opens') {
            throw new Error(`${kind} opens a turn nobody sends, so its handler goes through handleTurn`);
        }
        super.handle(kind, handler);
    }

    /* `around` is what decides whether the work runs at all, such as a closed project, so the look comes after it. */
    handleTurn<Kind extends OutboxWork['kind']>(
        kind: Kind,
        gate: TurnGate,
        handler: OutboxHandlers<OutboxWork>[Kind],
        around: (handler: OutboxHandlers<OutboxWork>[Kind]) => OutboxHandlers<OutboxWork>[Kind] = (looked) => looked
    ): void {
        super.handle(kind, around(gate(handler as OutboxHandler<OutboxEntry>) as OutboxHandlers<OutboxWork>[Kind]));
    }
}
