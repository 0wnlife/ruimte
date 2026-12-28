import { IconButton, WorkspaceRail } from '@adecore/ui';
import { GalleryVerticalEnd } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PanelButton } from '@/shell/PanelButton';
import { useToolbarPanels } from '@/shell/panels';
import { isScratchProject, useProject } from '@/state/project';
import { useShownSidebarPane, useUi } from '@/state/ui';
import { useKeyOf } from '@/surface/shortcut-overrides';

/* The rail beside the sidebar: each button shows its pane there, and closes the sidebar while its pane is the one in view. */
export function SidebarRail() {
    const { t } = useTranslation('shell');
    const open = useUi((s) => s.sidebarOpen);
    const pane = useShownSidebarPane();
    const scratch = useProject((s) => isScratchProject(s.current));
    const entries = useToolbarPanels(scratch, 'sidebar');
    const sidebarKey = useKeyOf('sidebar');

    return (
        <WorkspaceRail aria-label={t('sidebar.rail')}>
            <IconButton
                icon={GalleryVerticalEnd}
                label={t('sidebar.views')}
                kbd={sidebarKey}
                tooltipSide="right"
                active={open && pane === 'views'}
                onClick={() => useUi.getState().toggleSidebarPane('views')}
            />
            {entries.map((entry) => (
                <PanelButton key={entry.kind} entry={entry} active={open && pane === entry.kind} tooltipSide="right" />
            ))}
        </WorkspaceRail>
    );
}
