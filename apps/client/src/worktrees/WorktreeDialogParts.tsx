import { Button, Field, FieldHint, Segmented, Switch } from '@adecore/ui';
import type { WorktreeMergeStrategy } from '@ruimte/contracts';
import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { focusChat } from '@/plan/plan-actions';
import { useSettings } from '@/state/settings';
import { nodeNames } from '@/worktree-rules/worktree-rows';
import { MERGE_STRATEGIES, mergeStrategyLabel, mergeStrategyLine } from '@/worktrees/worktree-merge';

/* The parts the merge and remove dialogs of a worktree and of a set of worktrees have in common. */

export function CommitFirstRow({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
    const { t } = useTranslation('shell');

    return (
        <div className="mt-4">
            <label className="flex items-center justify-between gap-3">
                <span className="text-sm text-text">{t('merge.commitFirst')}</span>
                <Switch label={t('merge.commitFirst')} checked={checked} onCheckedChange={onChange} />
            </label>
            {!checked && <FieldHint>{t('merge.commitFirstHint')}</FieldHint>}
        </div>
    );
}

/* The strategy is remembered on this client, so the field reads and writes it itself. */
export function MergeStrategyField() {
    const { t } = useTranslation('shell');
    const strategy = useSettings((state) => state.worktreeMergeStrategy);

    return (
        <Field group label={t('merge.strategy')} hint={mergeStrategyLine(strategy)} className="mt-4">
            <Segmented
                label={t('merge.strategy')}
                value={strategy}
                options={MERGE_STRATEGIES.map((value) => ({ id: value, label: mergeStrategyLabel(value) }))}
                onValueChange={(value: WorktreeMergeStrategy) => useSettings.getState().update({ worktreeMergeStrategy: value })}
            />
        </Field>
    );
}

/* Who worked in what is merged and what the merge does to it, with a way to that chat, which a hidden agent has nowhere else. */
export function WorkedByLine({ stops, chat, onOpen }: { stops: string | null; chat: { id: string; title: string } | null; onOpen(): void }) {
    const { t } = useTranslation(['shell', 'panels']);

    if (stops === null && chat === null) {
        return null;
    }

    return (
        <div className="mt-2 flex items-start justify-between gap-3 text-sm">
            <p className={clsx('min-w-0', stops === null ? 'text-text-muted' : 'text-status-needs-you')}>{stops ?? t('merge.madeBy', { name: chat?.title })}</p>
            {chat !== null && (
                <Button
                    size="xs"
                    className="shrink-0"
                    onClick={() => {
                        onOpen();
                        focusChat(chat.id);
                    }}
                >
                    {t('panels:file.agent.openChat')}
                </Button>
            )}
        </div>
    );
}

/* Why a removal stops an agent first: the nodes working there, or an agent the machine said is still working. */
export function StoppingNote({ working }: { working: readonly { title: string; kind: string }[] }) {
    const { t } = useTranslation('shell');

    return (
        <span className="mt-2 block text-sm text-status-needs-you">
            {working.length > 0 ? t('removeWorktree.working', { count: working.length, names: nodeNames(working) }) : t('removeWorktree.agentWorking')}
        </span>
    );
}
