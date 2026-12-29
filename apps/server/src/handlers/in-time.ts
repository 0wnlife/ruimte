import { ANSWER_TIMEOUT_MS, UNBOUNDED_REQUESTS, type RequestType } from '@ruimte/contracts';
import type { Dispatcher } from '../dispatcher.ts';
import { withinLimit } from '../timers.ts';

/*
 * The dispatcher with every request answered before the client gives up on it, also when what it asks or an environment that
 * is being made ready takes longer, so a person reads what is slow instead of a dropped request. What was asked goes on.
 */
export function answeredInTime(dispatcher: Pick<Dispatcher, 'register'>, late: (seconds: number) => Error): Pick<Dispatcher, 'register'> {
    return {
        register<T extends RequestType>(
            type: T,
            handler: Parameters<typeof dispatcher.register<T>>[1],
            options?: Parameters<typeof dispatcher.register<T>>[2]
        ) {
            dispatcher.register(
                type,
                UNBOUNDED_REQUESTS.has(type)
                    ? handler
                    : (payload, client) => withinLimit(Promise.resolve(handler(payload, client)), ANSWER_TIMEOUT_MS, () => late(ANSWER_TIMEOUT_MS / 1000)),
                options
            );
        }
    };
}
