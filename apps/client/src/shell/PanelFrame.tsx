import { ErrorBoundary, LazyBoundary, PanelHeader, type PanelHeaderVariant } from '@adecore/ui';
import { createElement, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SlotRow } from '@/extensions/SlotSurfaces';
import { panelLabel, usePanelEntry } from '@/shell/panels';
import type { PanelKind } from '@/state/ui';
import { PanelHeaderProvider } from '@/surface/PanelHeaderSlot';
import { PanelTitle } from '@/surface/PanelTitle';

interface PanelFrameProps {
    kind: PanelKind;
    variant: PanelHeaderVariant;
    headerClassName?: string;
    /* At the end of the header, after the panel's own controls. */
    close?: ReactNode;
}

/* A panel under its header, whichever column it stands in. */
export function PanelFrame({ kind, variant, headerClassName, close }: PanelFrameProps) {
    const { t } = useTranslation('shell');
    const entry = usePanelEntry(kind);
    const [leading, setLeading] = useState<HTMLElement | null>(null);
    const [titleSignal, setTitleSignal] = useState<HTMLElement | null>(null);
    const [trailing, setTrailing] = useState<HTMLElement | null>(null);

    return (
        <>
            <PanelHeader variant={variant} className={headerClassName}>
                <div ref={setLeading} className="contents" />
                <div ref={setTitleSignal} className="panel-title-signal hidden" />
                <PanelTitle>{entry === undefined ? t('panel.fallback') : panelLabel(entry)}</PanelTitle>
                {/* The panel's own controls, between its name and the close button. */}
                <SlotRow place="panelHeader" context={{ panel: kind }} />
                <div ref={setTrailing} className="peer flex grow shrink-0 items-center gap-2" />
                {close}
            </PanelHeader>
            <PanelHeaderProvider hosts={{ leading, titleSignal, trailing }}>
                <ErrorBoundary label={t('panel.failed')} resetKeys={[kind]} className="min-h-0 grow">
                    <LazyBoundary fallback={<div className="min-h-0 grow" />}>{entry !== undefined && createElement(entry.component)}</LazyBoundary>
                </ErrorBoundary>
            </PanelHeaderProvider>
        </>
    );
}
