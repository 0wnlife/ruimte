import { Container, Hammer, Play, RotateCw, Square, Trash2 } from 'lucide-react';
import type { MenuContext } from '@/commands/menu-context';
import type { CommandSpec } from '@/commands/types';

export const ENVIRONMENT_COMMANDS = {
    'environment-choose': {
        key: 'environmentChoose',
        icon: Container,
        palette: true,
        menu: { menu: 'run', group: 'environment', order: 10, when: (context) => context.environments }
    },
    'environment-start': {
        key: 'environmentStart',
        icon: Play,
        palette: true,
        menu: { menu: 'run', group: 'environment', order: 20, when: isBound, enabled: (context) => context.environmentActions.has('start') }
    },
    'environment-stop': {
        key: 'environmentStop',
        icon: Square,
        palette: true,
        menu: { menu: 'run', group: 'environment', order: 30, when: isBound, enabled: (context) => context.environmentActions.has('stop') }
    },
    'environment-restart': {
        key: 'environmentRestart',
        icon: RotateCw,
        palette: true,
        menu: { menu: 'run', group: 'environment', order: 40, when: isBound, enabled: (context) => context.environmentActions.has('restart') }
    },
    // Only where the environment's provider can rebuild or remove itself, so a person never sees a row that always refuses.
    'environment-rebuild': {
        key: 'environmentRebuild',
        icon: Hammer,
        palette: true,
        menu: {
            menu: 'run',
            group: 'environment',
            order: 50,
            when: (context) => isBound(context) && context.environmentManages.has('rebuild'),
            enabled: (context) => context.environmentActions.has('rebuild')
        }
    },
    'environment-remove': {
        key: 'environmentRemove',
        icon: Trash2,
        palette: true,
        menu: {
            menu: 'run',
            group: 'environment',
            order: 60,
            when: (context) => isBound(context) && context.environmentManages.has('remove'),
            enabled: (context) => context.environmentActions.has('remove')
        }
    }
} satisfies Record<string, CommandSpec>;

function isBound(context: MenuContext): boolean {
    return context.environments && context.environmentBound;
}
