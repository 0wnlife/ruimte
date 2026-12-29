import type { DesignPlace } from '@ruimte/contracts';
import { activeDesignChat, useDesignChat } from '@/state/design-chat';
import { designPlacesIn } from '@/state/design-places';
import { chatsInSightNow } from '@/state/in-sight';
import { placesOnPage, followPlaces } from '@/state/places';
import { subscribeViewNodes } from '@/state/view-nodes';

/*
 * Decides what a design shows once a chat joins it that nobody here started, such as one an agent opened. A design in
 * sight stays on the chat a person reads there; any other opens on the new one. A chat a person starts or forks in this
 * window is picked right after it lands, which outranks this.
 */
export function startNewDesignChats(): () => void {
    let known = new Map<string, DesignPlace>();

    const pass = (): void => {
        const before = known;
        const designs = placesOnPage().flatMap(designPlacesIn);
        known = new Map(designs.map((design) => [design.id, design]));

        for (const design of designs) {
            const earlier = before.get(design.id);
            const added = earlier === undefined ? [] : design.chats.filter((chat) => !earlier.chats.some((other) => other.id === chat.id));

            if (earlier === undefined || added.length === 0) {
                continue;
            }

            const { picked, pick } = useDesignChat.getState();
            const inSight = chatsInSightNow({ planWidth: 0 });
            const shown = design.chats.some((chat) => inSight.has(chat.id));
            pick(design.id, shown ? activeDesignChat(earlier, picked) : added.at(-1)!.id);
        }
    };

    pass();

    return followPlaces((stores) => subscribeViewNodes(pass, stores), pass);
}
