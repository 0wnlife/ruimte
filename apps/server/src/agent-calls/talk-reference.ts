import { isAgentKind } from '@ruimte/contracts';
import type { Reference } from '../projects/references.ts';
import { mayMessage } from './talk-rule.ts';
import { messageBlock, standingAt, talkPlace, tiesOf, type RuleHost, type TalkHost } from './talk.ts';

interface ReferenceHost extends RuleHost {
    talk: RuleHost['talk'] & Pick<TalkHost, 'isOpen'>;
}

interface Judged {
    reference: Reference;
    readable: boolean;
    messageable: boolean;
}

/*
 * A reference a person makes with `#`, with what it opens for this chat. `found` is that id in every
 * project that may be meant, since two checkouts of one repository hold the same ones, and `reads` says
 * whether the chat may read in another project. Null when the chat could do nothing with it.
 */
export function talkReference(
    host: ReferenceHost,
    chatId: string,
    found: readonly Reference[],
    reachesAll: boolean,
    reads: (projectId: string) => boolean
): Reference | null {
    const own = host.projects.locate(chatId)?.projectId ?? null;
    const isOpen = ({ project }: Reference): boolean => project === undefined || host.talk.isOpen(project);

    const judged = found.map((reference): Judged => {
        const { id, kind, project = own, canvas } = reference;
        let messageable = false;

        if (own !== null && project !== null && isAgentKind(kind)) {
            // The message that carries this reference is not in the thread yet.
            const ties = { ...tiesOf(host, chatId, id, reachesAll), pointedAt: true };

            messageable =
                mayMessage(talkPlace(host, chatId), standingAt(host, project, canvas?.id ?? null), ties) &&
                messageBlock(host, id, { own: project === own, open: isOpen(reference) }, ties) === null;
        }

        return { reference, messageable, readable: reference.project === undefined || reads(reference.project) };
    });

    const useful = judged.filter(({ readable, messageable }) => readable || messageable);
    const open = useful.filter(({ reference }) => isOpen(reference));
    const left = open.length > 0 ? open : useful;
    const messageable = left.filter((each) => each.messageable);
    const [first, ...others] = messageable.length > 0 ? messageable : left.slice(0, 1);

    if (first === undefined) {
        return null;
    }

    return {
        ...first.reference,
        ...([first, ...others].every(({ readable }) => readable) ? {} : { unreadable: true }),
        ...(isAgentKind(first.reference.kind) && !first.messageable ? { unmessageable: true } : {}),
        ...(others.length === 0 ? {} : { alsoIn: others.flatMap(({ reference }) => reference.project ?? []) })
    };
}
