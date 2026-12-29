import { nextWaitingTitle } from '@/attention/next-waiting';
import type { MenuFacts } from '@/commands/menu-context';
import { promptStackInReach, usePromptStacks } from '@/surface/canvas/prompt-stack';

declare module '@/commands/menu-context' {
    interface MenuFacts {
        promptStack: boolean;
        somethingWaits: boolean;
    }
}

export function attentionFacts(): Pick<MenuFacts, 'promptStack' | 'somethingWaits'> {
    const stack = promptStackInReach();

    return {
        promptStack: stack !== null && usePromptStacks.getState().byView.has(stack),
        somethingWaits: nextWaitingTitle() !== null
    };
}
