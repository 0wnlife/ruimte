import { join } from 'node:path';
import { RecordDirectory } from '@adecore/agents';
import { z } from 'zod';
import type { ProjectStore } from '../projects/project-store.ts';

const SendersSchema = z.object({
    receiverId: z.string().min(1),
    // The project the receiver stands in, so a project indexed first at a start does not drop the receivers of the others.
    projectId: z.string().min(1),
    // Each with the project it stood in when it wrote, which says whether one that is not found is gone.
    senders: z.array(z.object({ id: z.string().min(1), projectId: z.string().min(1) }))
});

type Senders = z.infer<typeof SendersSchema>;

/* An agent and the project it stands in. */
interface Standing {
    id: string;
    projectId: string;
}

/* Where the agents of this machine stand now. */
interface Places {
    projectOf(id: string): string | null;
    /* False only for a project of this machine that was not read since the start, which may still hold an agent nobody finds. */
    knows(projectId: string): boolean;
}

export function placesIn(projects: Pick<ProjectStore, 'index' | 'isListed'>): Places {
    return {
        projectOf: (id) => projects.index.locate(id)?.projectId ?? null,
        knows: (projectId) => projects.index.has(projectId) || !projects.isListed(projectId)
    };
}

function left(senders: Senders['senders'], places: Places): Senders['senders'] {
    return senders.filter(({ id, projectId }) => places.projectOf(id) !== null || !places.knows(projectId));
}

/*
 * Who sent a message to each terminal and chat, which is what lets the receiver answer wherever the
 * sender stands. A waiting message is gone once heard and a thread goes when a person clears it, so
 * neither can say it later. Under `$RUIMTE_HOME` and never in the project, which an agent with a shell
 * could rewrite to give itself a sender.
 */
export class MessageSenders {
    private readonly records: RecordDirectory<Senders>;

    constructor(home: string) {
        this.records = new RecordDirectory({ dir: join(home, 'message-senders'), schema: SendersSchema, idOf: (record) => record.receiverId });
    }

    /* Reads what an earlier run wrote down. Call before any agent can ask. */
    load(): Promise<void> {
        return this.records.load();
    }

    has(receiverId: string, senderId: string): boolean {
        return this.records.get(receiverId)?.senders.some(({ id }) => id === senderId) ?? false;
    }

    /* Known at once, before the file is written: the receiver may answer in the same turn. `places` drops the senders that are gone. */
    async add(receiver: Standing, sender: Standing, places: Places): Promise<void> {
        const known = this.records.get(receiver.id)?.senders ?? [];

        if (known.some(({ id, projectId }) => id === sender.id && projectId === sender.projectId)) {
            return;
        }

        const others = left(known, places).filter(({ id }) => id !== sender.id);

        await this.records.write({ receiverId: receiver.id, projectId: receiver.projectId, senders: [...others, sender] });
    }

    /*
     * Forgets the receivers a project no longer places. One that stands in another project now has moved
     * there with its thread, so its senders go along.
     */
    async prune(projectId: string, ids: ReadonlySet<string>, places: Places): Promise<void> {
        const isLeft = (record: Senders): boolean => record.projectId === projectId && !ids.has(record.receiverId);

        for (const { receiverId } of this.records.all().filter(isLeft)) {
            // Read again after every write: a message that landed meanwhile added a sender to it.
            const record = this.records.get(receiverId);
            const now = places.projectOf(receiverId);

            if (record !== undefined && isLeft(record) && now !== null && now !== projectId) {
                await this.records.write({ ...record, projectId: now, senders: left(record.senders, places) });
            }
        }

        await this.records.prune(isLeft);
    }
}
