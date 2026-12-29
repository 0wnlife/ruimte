import { Icon, Menu } from '@adecore/ui';
import { Type } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { createNodeAction, createTextAction } from '@/action-port/person-actions';
import { AgentSubmenus } from '@/agents/AgentMenus';
import type { Point } from '@/canvas-model/math';
import { usePressPlace } from '@/state/places';
import { shownFolderOf, useProject } from '@/state/project';
import { useUi } from '@/state/ui';
import { NODE_KIND_ICONS } from '@/surface/canvas/node-icons';
import { ADD_NODE_ROWS } from '@/surface/canvas/shortcuts';
import { RowKbd } from '@/surface/RowKbd';

/* What a person can put on the main canvas itself, where they right-clicked, else in free space near the middle of what it shows. */
export function GroundAddItems({ at }: { at?: () => Point }) {
    const { t } = useTranslation(['canvas', 'shell']);
    const pressPlace = usePressPlace();
    // A file comes out of the open folder, which is that of the window's own project here.
    const hasFolder = useProject((state) => shownFolderOf(state.current) !== null);

    const item = (kind: keyof typeof ADD_NODE_ROWS) => (
        <Menu.Item key={kind} onClick={() => void createNodeAction(kind, { at: at?.() }, pressPlace())}>
            <Icon icon={NODE_KIND_ICONS[kind]} size={14} /> {t(`kinds.${kind}`)} <RowKbd row={ADD_NODE_ROWS[kind]} />
        </Menu.Item>
    );

    return (
        <>
            <AgentSubmenus
                onPick={(target, provider, account) => void createNodeAction(target, { provider: provider.kind, account, at: at?.() }, pressPlace())}
            />
            {(['terminal', 'chat', 'browser', 'group'] as const).map(item)}
            {hasFolder && (
                <Menu.Item onClick={() => useUi.getState().openFilePicker({ kind: 'mainCanvas', at: at?.() ?? null })}>
                    <Icon icon={NODE_KIND_ICONS.file} size={14} /> {t('canvasMenu.file')}
                </Menu.Item>
            )}
            <Menu.Separator />
            {item('note')}
            <Menu.Item onClick={() => void createTextAction(at?.())}>
                <Icon icon={Type} size={14} /> {t('kinds.text')} <Menu.Hint>{t('menu.doubleClick')}</Menu.Hint>
            </Menu.Item>
        </>
    );
}
