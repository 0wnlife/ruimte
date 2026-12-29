import { PencilLine, SquareSplitHorizontal, Ungroup } from 'lucide-react';
import type { CommandSpec } from '@/commands/types';

export const MAIN_CANVAS_COMMANDS = {
    'main-canvas-remove': { key: 'mainCanvasRemove', icon: SquareSplitHorizontal, palette: true },
    'main-canvas-rename': { key: 'mainCanvasRename', icon: PencilLine, palette: true },
    'main-canvas-take-apart': { key: 'mainCanvasTakeApart', icon: Ungroup, palette: true }
} as const satisfies Record<string, CommandSpec>;
