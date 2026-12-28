import { IconButton, Menu } from '@adecore/ui';
import { ArrowDownUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { NODE_SORTS, NODE_SORT_THENS, sortHasGroups, type NodeSort, type NodeSortThen } from '@/canvas-model/node-sort';
import { useSettings } from '@/state/settings';

/* The order of a canvas's nodes in the list, the same choice Settings has under Views. */
export function SortMenu() {
    const { t } = useTranslation('settings');
    const sort = useSettings((s) => s.sidebarNodeSort);
    const then = useSettings((s) => s.sidebarNodeSortThen);
    const update = useSettings((s) => s.update);

    return (
        <Menu.Root>
            <IconButton icon={ArrowDownUp} size="sm" label={t('views.canvas.sidebarSort.label')} render={<Menu.Trigger />} />
            <Menu.Popup align="end">
                <Menu.RadioGroup value={sort} onValueChange={(value: NodeSort) => update({ sidebarNodeSort: value })}>
                    {NODE_SORTS.map((value) => (
                        <Menu.RadioItem key={value} value={value}>
                            {t(`views.canvas.sidebarSort.options.${value}`)}
                        </Menu.RadioItem>
                    ))}
                </Menu.RadioGroup>
                {sortHasGroups(sort) && (
                    <>
                        <Menu.Separator />
                        <Menu.Label>{t('views.canvas.sidebarSortThen.label')}</Menu.Label>
                        <Menu.RadioGroup value={then} onValueChange={(value: NodeSortThen) => update({ sidebarNodeSortThen: value })}>
                            {NODE_SORT_THENS.map((value) => (
                                <Menu.RadioItem key={value} value={value}>
                                    {t(`views.canvas.sidebarSortThen.options.${value}`)}
                                </Menu.RadioItem>
                            ))}
                        </Menu.RadioGroup>
                    </>
                )}
            </Menu.Popup>
        </Menu.Root>
    );
}
