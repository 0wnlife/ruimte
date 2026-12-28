import { WorkspaceRailSeparator } from '@adecore/ui';
import { Fragment } from 'react';
import { useRoutineList } from '@/routines/routine-list';
import { RoutinesButton } from '@/routines/RoutinesButton';
import { PanelButton } from '@/shell/PanelButton';
import { useToolbarPanels, type PanelGroup } from '@/shell/panels';
import { useEndpointId } from '@/state/current-endpoint';
import { isScratchProject, useProject } from '@/state/project';
import { useShownPanel } from '@/state/ui';

const GROUPS: readonly PanelGroup[] = ['project', 'connected', 'made', 'extensions'];

/* The panel toggles in the right rail, one group under the other, and the Routines clock beside Output. */
export function PanelControls() {
    const panel = useShownPanel();
    const scratch = useProject((s) => isScratchProject(s.current));
    const entries = useToolbarPanels(scratch, 'panel');
    const routinesShown = useRoutineList(useEndpointId()) !== null;

    const groups = GROUPS.map((key) => ({ key, entries: entries.filter((entry) => entry.group === key) })).filter(
        (group) => group.entries.length > 0 || (group.key === 'made' && routinesShown)
    );

    return (
        <>
            {groups.map((group, index) => (
                <Fragment key={group.key}>
                    {index > 0 && <WorkspaceRailSeparator />}
                    {group.entries.map((entry) => (
                        <PanelButton key={entry.kind} entry={entry} active={panel.open && panel.kind === entry.kind} tooltipSide="left" />
                    ))}
                    {group.key === 'made' && <RoutinesButton />}
                </Fragment>
            ))}
        </>
    );
}
