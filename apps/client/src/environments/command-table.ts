import { Container, Play, RotateCw, Square } from 'lucide-react';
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
    }
} satisfies Record<string, CommandSpec>;

function isBound(context: MenuContext): boolean {
    return context.environments && context.environmentBound;
}
