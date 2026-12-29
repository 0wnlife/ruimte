import type { PlaceKey } from '../disk/place-key.ts';

export type ReadyListener = (key: PlaceKey, ready: boolean) => void;

/*
 * Which places inside an environment are ready. Whoever makes a place ready says so here (`set`), and only once all it
 * needs is there, and says it is not before it takes any of that away. A set that changes nothing is no news, and a
 * place that is replaced goes to not ready and back.
 */
export class ReadySignal {
    private readonly ready = new Set<PlaceKey>();
    private readonly listeners = new Set<ReadyListener>();

    isReady(key: PlaceKey): boolean {
        return this.ready.has(key);
    }

    onReadyChange(listener: ReadyListener): () => void {
        this.listeners.add(listener);

        return () => {
            this.listeners.delete(listener);
        };
    }

    set(key: PlaceKey, ready: boolean): void {
        if (this.ready.has(key) === ready) {
            return;
        }
        if (ready) {
            this.ready.add(key);
        } else {
            this.ready.delete(key);
        }
        for (const listener of [...this.listeners]) {
            listener(key, ready);
        }
    }
}
