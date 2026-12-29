import { fireAndForget, type Transport } from '@/transport-api/transport';

/* How many here follow the processes of a machine, which knows one subscription per socket. */
const followers = new Map<Transport, number>();

/* Keeps the subscription of a machine until the answer is called; only the last one to let go ends it there. */
export function holdProcesses(transport: Transport): () => void {
    followers.set(transport, (followers.get(transport) ?? 0) + 1);

    return () => {
        const others = (followers.get(transport) ?? 1) - 1;

        if (others > 0) {
            followers.set(transport, others);

            return;
        }

        followers.delete(transport);
        void fireAndForget('processes.unsubscribe', transport.request('processes.unsubscribe', {}));
    };
}
