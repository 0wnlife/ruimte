import { join } from 'node:path';
import { RecordDirectory } from '@adecore/agents';
import { z } from 'zod';

const SendersSchema = z.object({
    receiverId: z.string().min(1),
    // The project the receiver stands in, so a project indexed first at a start does not drop the receivers of the others.
    projectId: z.string().min(1),
    senders: z.array(z.string().min(1))
});

type Senders = z.infer<typeof SendersSchema>;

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
        return this.records.get(receiverId)?.senders.includes(senderId) ?? false;
    }

    /* Known at once, before the file is written: the receiver may answer in the same turn. */
    async add(projectId: string, receiverId: string, senderId: string): Promise<void> {
        const known = this.records.get(receiverId);

        if (known?.senders.includes(senderId) === true) {
            return;
        }

        await this.records.write({ receiverId, projectId, senders: [...(known?.senders ?? []), senderId] });
    }

    /*
     * Forgets the receivers a project no longer places. One that stands in another project now has moved
     * there with its thread, so its senders go along.
     */
    async prune(projectId: string, ids: ReadonlySet<string>, projectOf: (id: string) => string | null): Promise<void> {
        const left = (record: Senders): boolean => record.projectId === projectId && !ids.has(record.receiverId);

        for (const record of this.records.all().filter(left)) {
            const now = projectOf(record.receiverId);

            if (now !== null && now !== projectId) {
                await this.records.write({ ...record, projectId: now });
            }
        }

        await this.records.prune(left);
    }
}
