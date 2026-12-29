import { readChatPreferences } from '@adecore/agents-react/chat';
import { useChats, useProvidersStore } from '@adecore/agents-react/state';
import { copyText, ErrorBoundary, messageOf, useThemeScope } from '@adecore/ui';
import * as format from '@adecore/ui/format';
import { ActionRefusal } from '@ruimte/actions';
import {
    assertShape,
    copyContentProblem,
    copyContentRefusal,
    EXTENSION_FILE_MAX_BYTES,
    extensionActionCall,
    extensionAgentStatus,
    extensionCallPermission,
    extensionChatOf,
    extensionErrorCodeOf,
    extensionProjectPath,
    extensionWord,
    wordsOver,
    writeBytesProblem,
    type ExtensionWords,
    fileTooLargeMessage,
    isArgumentErrorCode,
    isPathBelow,
    lazyComponentProblem,
    missingPermissionMessage,
    pickFileProblem,
    printProblem,
    renderKindPermissions,
    renderMemberPermissions,
    renderPermissions,
    renderProblem,
    renderUnavailable,
    resolveStoredPath,
    saveFileProblem,
    type ExtensionActionInput,
    type ExtensionActionName,
    type ExtensionActionOutput,
    type ExtensionDatabaseValue,
    type ExtensionErrorCode,
    type ExtensionManifest,
    type ExtensionRenderFormat,
    type ExtensionResult,
    type NodeAccent,
    type ReadRequestMap,
    type RuntimeMode
} from '@ruimte/contracts';
import i18next from 'i18next';
import { Package, type LucideIcon } from 'lucide-react';
import type { ReactNode, SyntheticEvent } from 'react';
import {
    createContext,
    createElement,
    lazy,
    Suspense,
    use,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
    type ComponentType
} from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';
import { accentColor } from '@/canvas-model/accents';
import { clipboardTypesMissing, NO_CLIPBOARD, writeClipboardItem } from '@/clipboard';
import { folderWatches } from '@/controllers/fs-watch';
import { databaseConnections } from '@/database/connections';
import { desktop, type DesktopBridge } from '@/desktop/bridge';
import { nodeIdsOf, runAction, trackRun, useActionRuns } from '@/extensions/action-runs';
import { assertShortcut } from '@/extensions/action-shortcuts';
import { useAgentOf, useSubagentsOf } from '@/extensions/agent-hooks';
import { useCanvasViewOf } from '@/extensions/canvas-view';
import { onClientEvent, type ClientEvents } from '@/extensions/client-events';
import { sendDevLog } from '@/extensions/dev-log';
import { DevReport } from '@/extensions/DevReport';
import { ExtensionGlyph } from '@/extensions/ExtensionTile';
import { addFileIcons } from '@/extensions/file-icons';
import { openBusyToast, type OpenBusyToast } from '@/extensions/host/busy-toast';
import { ClosedProject, ExtensionPlaces, namedPlace, placeOfContext, UnclearProject } from '@/extensions/host/extension-places';
import {
    readExtensionStorage,
    removeExtensionStorage,
    settingKey,
    storageKey,
    useExtensionStorage,
    watchExtensionStorage,
    writeExtensionStorage
} from '@/extensions/host/extension-storage';
import { ExtensionChat } from '@/extensions/host/ExtensionChat';
import { askHost, openOverlay, type OpenOverlay } from '@/extensions/host/host-dialog-state';
import { useMachineStorage } from '@/extensions/host/machine-storage';
import { namedIcon } from '@/extensions/host/named-icon';
import { extensionRequest } from '@/extensions/machine-request';
import { baseContext, nodeInfoIn, useNodeInfo, useNodeSources, type NodeInfo } from '@/extensions/slots';
import { focusView } from '@/extensions/view-focus';
import { sanitizeForeignHtml } from '@/foreign-html';
import { basenameOf } from '@/paths/file-path';
import { revealNode } from '@/project/views';
import { exportKindRegistry, filePathOf, subjectKind, type ExportSubject, type KindExportRequest } from '@/registry/export-kinds';
import {
    fileDocumentView,
    RENDER_IMAGE_WIDTH,
    RenderError,
    renderExport,
    type DocumentFileReader,
    type RenderTarget,
    type TakenDocument
} from '@/render-port/render-port';
import { canvasOfNode, useCanvas, useCanvasStore, type CanvasState } from '@/state/canvas';
import { canvasInReach } from '@/state/canvas-target';
import { currentEndpointId, useEndpointId } from '@/state/current-endpoint';
import { viewOfNode, shownViewIds, useDocument } from '@/state/document';
import { onDrawnChatShow } from '@/state/drawn-chat-shows';
import {
    contribute,
    useContributions,
    type ExtensionSurfaceProps,
    type NodeLayerProps,
    type SettingField,
    type SettingGroup,
    type SlotEntry,
    type SlotMenuItem,
    type SlotName
} from '@/state/extension-registry';
import { ProjectStoresContext } from '@/state/front';
import { endpointKey } from '@/state/keys';
import { useNodeInViewport } from '@/state/node-in-view';
import { usePressPlace, placeInFront, settledPlace, stillHolds, useCellPlace } from '@/state/places';
import { useProject } from '@/state/project';
import { nodeStatus, nodeWaitAsk, useSessions } from '@/state/sessions';
import { isUnsavedDraft, useTextDrafts } from '@/state/text-drafts';
import { useTheme as useUiTheme } from '@/state/theme';
import { useToasts } from '@/state/toasts';
import { useUi } from '@/state/ui';
import { nodesOfViewIn } from '@/state/view-nodes';
import { defaultWorkspaceStores, useProjectStores } from '@/state/workspace';
import { CellViewContext, focusedEditor, type WorkspaceStores } from '@/state/workspace-stores';
import { IS_STATION } from '@/station';
import { canvasParts, selectedParts } from '@/surface/canvas-members';
import { openFileLink } from '@/surface/panels/file-links';
import { machineTransport, TransportError, type Transport } from '@/transport';
import { FileBytesError, readFileWithin } from '@/transport-api/file-bytes';
import { fireAndForget, orNull } from '@/transport-api/transport';
import { Turns } from '@/transport-api/turns';
import { machineAnswers } from '@/transport/features';
import { uploadPieces } from '@/transport/upload-pieces';
import { useFocusedMachine } from '@/workspace/connections';
import type * as PublicClient from '../../../../../packages/extension/client';

export interface LoadedExtension {
    manifest: ExtensionManifest;
    // Where its files are on the app's origin, ending in a slash.
    base: string;
    // Its `assets/icon.svg`, for a surface that names no Lucide icon of its own.
    iconUrl?: string | null;
    // Linked by `ruimte extension dev`, so what it says also goes to that terminal.
    dev?: boolean;
    disposers: (() => void)[];
    // Shipped inside the client (`extensions/built-ins.ts`), which only the host may grant more than an installed one.
    builtIn?: boolean;
    // A built-in's words come with the client's own build, by language, rather than from `base`.
    words?: Readonly<Record<string, () => Promise<{ default: object }>>>;
}

const usePanelParams = create<{ params: Record<string, unknown> }>(() => ({ params: {} }));

type UsageLimitsResult = ReadRequestMap['usage.limits']['result'];
type ExtensionRefusal = Extract<ExtensionResult<never>, { ok: false }>;
type ServerClient<Server> = PublicClient.ServerClient<Server>;
type LazyComponent<Props = {}> = PublicClient.LazyComponent<Props>;
type Surface<Props = {}> = PublicClient.Surface<Props>;

/* `launches.start` for `launch.start`: each action of one area, by its verb. */
type MachineCalls<Name extends ExtensionActionName> = {
    [Action in Name as Action extends `${string}.${infer Verb}` ? Verb : never]: (
        input?: ExtensionActionInput<Action>
    ) => Promise<ExtensionResult<ExtensionActionOutput<Action>>>;
};

const ExtensionContext = createContext<LoadedExtension | null>(null);
const NodeContext = createContext<string | null>(null);

/* A surface's icon: the Lucide one it names, or the extension's own mark in the ink around it. */
function iconOf(name: string | undefined, extension: LoadedExtension): LucideIcon {
    const { iconUrl } = extension;

    if (name === undefined && iconUrl !== undefined && iconUrl !== null) {
        // oxlint-disable-next-line react/only-export-components -- Made per extension, and never hot-reloaded.
        const Mark = ({ size, className }: { size?: number | string; className?: string }) => (
            <ExtensionGlyph url={iconUrl} size={Number(size ?? 16)} {...(className === undefined ? {} : { className })} />
        );

        return Mark as unknown as LucideIcon;
    }

    return name === undefined ? Package : namedIcon(name);
}

function useExtension(): LoadedExtension {
    const extension = useContext(ExtensionContext);

    if (extension === null) {
        throw new Error('This hook only works inside something an extension draws');
    }

    return extension;
}

function frameHostFor(extension: LoadedExtension, path: string): ComponentType {
    // oxlint-disable-next-line react/only-export-components -- Made per extension, and never hot-reloaded.
    return function ExtensionFrame() {
        const { t } = useTranslation('settings');
        const { transport } = useFocusedMachine();
        const frame = useRef<HTMLIFrameElement>(null);

        // The one way out of a frame: it asks, and this answers with what a client of this machine may do.
        useEffect(() => {
            const listen = (event: MessageEvent<{ ruimte?: number; method?: string; args?: unknown[] }>) => {
                if (event.source !== frame.current?.contentWindow || event.data.ruimte === undefined || event.data.method === undefined) {
                    return;
                }

                const { ruimte: callId, method, args = [] } = event.data;

                void extensionRequest(transport, 'extension.call', { id: extension.manifest.id, method, args })
                    .then(({ result }) => frame.current?.contentWindow?.postMessage({ ruimte: callId, result }, '*'))
                    .catch((e: unknown) => frame.current?.contentWindow?.postMessage({ ruimte: callId, error: String(e) }, '*'));
            };

            window.addEventListener('message', listen);

            return () => window.removeEventListener('message', listen);
        }, [transport]);

        if (IS_STATION) {
            return <p className="p-3 text-sm text-text-muted">{t('extensions.frameDesktopOnly')}</p>;
        }

        return (
            <iframe
                ref={frame}
                title={extension.manifest.name}
                src={`${extension.base}${path}`}
                sandbox="allow-scripts allow-forms"
                className="h-full w-full border-0"
            />
        );
    };
}

const placesByExtension = new WeakMap<LoadedExtension, ExtensionPlaces>();

function placesOf(extension: LoadedExtension): ExtensionPlaces {
    const known = placesByExtension.get(extension);

    if (known !== undefined) {
        return known;
    }

    const places = new ExtensionPlaces();

    placesByExtension.set(extension, places);

    return places;
}

/*
 * Says which project a surface stands in, unless it is part of the window and follows the front, such as a panel. Drawn
 * before the surface itself, so its effect runs before any of the extension's own.
 */
// oxlint-disable-next-line react/only-export-components -- Part of every surface of an extension, and never hot-reloaded.
function DrawnIn({ extension }: { extension: LoadedExtension }): null {
    const inCell = useContext(CellViewContext) !== null;
    const place = useCellPlace() ?? (inCell ? defaultWorkspaceStores : null);
    const projectId = useProject((state) => state.current?.projectId ?? null);

    useLayoutEffect(() => {
        if (place !== null) {
            placesOf(extension).drewIn(place);
        }
    }, [extension, place, projectId]);

    return null;
}

// What a person does on a surface that its own handlers may answer with a call.
const PRESSES = [
    'onClickCapture',
    'onAuxClickCapture',
    'onDoubleClickCapture',
    'onContextMenuCapture',
    'onPointerDownCapture',
    'onPointerMoveCapture',
    'onPointerUpCapture',
    'onPointerOverCapture',
    'onPointerOutCapture',
    'onMouseDownCapture',
    'onMouseMoveCapture',
    'onMouseUpCapture',
    'onMouseOverCapture',
    'onMouseOutCapture',
    'onTouchStartCapture',
    'onTouchEndCapture',
    'onWheelCapture',
    'onKeyDownCapture',
    'onKeyUpCapture',
    'onBeforeInputCapture',
    'onInputCapture',
    'onChangeCapture',
    'onSubmitCapture',
    'onFocusCapture',
    'onBlurCapture',
    'onCopyCapture',
    'onCutCapture',
    'onPasteCapture',
    'onDragStartCapture',
    'onDragOverCapture',
    'onDragEndCapture',
    'onDropCapture'
] as const;

/*
 * Says which project a press on the surface is of before the extension's own handlers hear it, so an extension that names
 * none keeps working. React brings the presses inside a menu or dialog of the surface past here as well, wherever that
 * is drawn. The wrapper has no box, so the surface lies where it did without one.
 */
// oxlint-disable-next-line react/only-export-components -- Part of every surface of an extension, and never hot-reloaded.
function PressedIn({ extension, children }: { extension: LoadedExtension; children: ReactNode }): ReactNode {
    const placeOfPress = usePressPlace();
    const note = (event: SyntheticEvent): void => placesOf(extension).pressedIn(placeOfPress(), event.nativeEvent);

    return (
        <span className="contents" {...Object.fromEntries(PRESSES.map((press) => [press, note]))}>
            {children}
        </span>
    );
}

/* What every surface of an extension sits in: its own name for the hooks, and a boundary of its own so a failure stays in its rectangle. */
function surfaceOf<Props extends object>(extension: LoadedExtension, surface: Surface<Props>): ComponentType<Props & ExtensionSurfaceProps> {
    const Body =
        'frame' in surface
            ? (frameHostFor(extension, surface.frame) as unknown as ComponentType<Props>)
            : (lazy(surface.component) as unknown as ComponentType<Props>);

    // oxlint-disable-next-line react/only-export-components -- Made per extension, and never hot-reloaded.
    return function ExtensionSurface(props) {
        const { t } = useTranslation('shell');

        return (
            <ExtensionContext value={extension}>
                <NodeContext value={props.nodeId ?? null}>
                    <DrawnIn extension={extension} />
                    <ErrorBoundary label={t('extensions.surfaceFailed', { name: extension.manifest.name })} resetKeys={[extension.base]} compact>
                        <DevReport id={extension.manifest.id} dev={extension.dev === true}>
                            <PressedIn extension={extension}>
                                <Suspense fallback={null}>{createElement(Body as ComponentType<object>, props)}</Suspense>
                            </PressedIn>
                        </DevReport>
                    </ErrorBoundary>
                </NodeContext>
            </ExtensionContext>
        );
    };
}

/*
 * A node whose data an older `dataVersion` stored, moved up by the extension's `migrate` before it draws, and saved
 * with the version it is now. A node from before any version counts as 1. Inside the surface, so a throw stays there.
 */
function migratedNode(load: LazyComponent, version: number, migrate: (stored: unknown, from: number) => unknown): LazyComponent {
    return async () => {
        const { default: Inner } = await load();

        // oxlint-disable-next-line react/only-export-components -- Made per extension, and never hot-reloaded.
        function MigratedNode(props: object) {
            const nodeId = useContext(NodeContext);
            const raw = useCanvas((state) => (nodeId === null ? undefined : state.nodes[nodeId]?.raw));
            const store = useCanvasStore();
            const from = typeof raw?.dataVersion === 'number' ? raw.dataVersion : 1;
            const stale = nodeId !== null && raw !== undefined && from < version;
            const data = stale ? migrate(raw.data, from) : undefined;

            useEffect(() => {
                if (stale) {
                    store.getState().updateExtensionNode(nodeId, { data, dataVersion: version });
                }
            }, [stale, store, nodeId, data]);

            return stale ? null : createElement(Inner, props);
        }

        return { default: MigratedNode };
    };
}

type PublicSlots = Partial<
    Record<SlotName, true | ((context: never) => boolean | { title?: string; icon?: string; disabled?: boolean | string; badge?: string; order?: number })>
>;

function assertLazy(surface: { component?: unknown; frame?: unknown }, what: string): void {
    assertShape(lazyComponentProblem(surface, what));
}

/* Where a new node goes: right of the one it is about, as a person would drag it. */
function besideNode(canvas: CanvasState, nodeId: string | undefined): { x: number; y: number } {
    const anchor = nodeId === undefined ? undefined : canvas.nodes[nodeId];

    return anchor === undefined ? { x: 0, y: 0 } : { x: anchor.x + anchor.w + 240, y: anchor.y + anchor.h / 2 };
}

/* Ends a call of the API with a Result of this code. Only the host throws it, and only the host catches it. */
class Refused extends Error {
    readonly code: ExtensionErrorCode;

    constructor(code: ExtensionErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

/* The most the shell takes of a save stream at once. */
const SAVE_PIECE_BYTES = 1024 * 1024;

/*
 * Bytes an extension made, written where a person points the save dialog, on this computer. The shell writes them beside
 * the target and takes its name only at `end`, so a save that breaks off, or whose extension goes meanwhile, leaves the
 * file that was there as it was. Null when the person canceled.
 */
async function savedFile(file: { name: string; bytes: Uint8Array; mime: string }, assertLive: () => void): Promise<string | null> {
    if (file.bytes.length > EXTENSION_FILE_MAX_BYTES) {
        throw new Refused('limit', fileTooLargeMessage(file.name));
    }

    const stream = desktop()?.saveFileStream;

    if (stream === undefined) {
        throw new Refused('unavailable', 'Saving a file needs the desktop app');
    }

    // Taken before the first await, so what the extension changes in its array meanwhile is not what lands on disk.
    const bytes = file.bytes.slice();
    const id = await stream.begin(file.name, file.mime);

    if (id === null) {
        return null;
    }

    try {
        for (let offset = 0; offset < bytes.length; offset += SAVE_PIECE_BYTES) {
            assertLive();
            // A copy per piece: a view would carry its whole buffer across to the shell.
            await stream.write(id, bytes.slice(offset, offset + SAVE_PIECE_BYTES));
        }

        assertLive();

        return await stream.end(id);
    } catch (e) {
        await fireAndForget('save-stream:abort', stream.abort(id));

        throw e;
    }
}

/* The file a person picks in the open dialog, read once by the shell; no lasting access to its path. Null when they canceled. */
async function pickedFile(extensions: readonly string[]): Promise<{ name: string; bytes: Uint8Array; path: string } | null> {
    const bridge = desktop();

    if (bridge?.openFile === undefined) {
        throw new Refused('unavailable', 'Picking a file needs the desktop app');
    }

    const opened = await bridge.openFile({ extensions: [...extensions] });

    if (opened === null) {
        return null;
    }

    if (opened.kind === 'too-large') {
        throw new Refused('limit', fileTooLargeMessage(opened.name));
    }

    if (opened.kind === 'not-a-file') {
        throw new Refused('refused', `${opened.name} is not a regular file`);
    }

    if (opened.kind === 'unreadable') {
        throw new Refused('refused', `${opened.name} could not be read`);
    }

    return { name: opened.name, bytes: opened.bytes, path: opened.path };
}

/*
 * What becomes of a document a render took: the call's `deliver`, and a check that throws `unavailable` before anything
 * is drawn when `deliver` could not take a document of that format here.
 */
interface Delivery {
    deliver: KindExportRequest['deliver'];
    assertDelivers: (format: TakenDocument['format']) => void;
}

/*
 * A render's delivery: an HTML document as its bytes, which needs no shell, and a PDF or a PNG printed or captured by
 * the shell. A shell from before PNGs names no `renderFormats` and would answer a png `failed`, so a format it does not
 * name is `unavailable` before anything is drawn for it. A window that moved meanwhile gets no bytes.
 */
function renderDelivery(between: () => void): Delivery {
    return {
        assertDelivers: (format) => {
            if (format !== 'html') {
                shellRender(format);
            }
        },
        deliver: async (document) => {
            if (document.format === 'html') {
                return new TextEncoder().encode(document.html);
            }

            const printed = await shellRender(document.format)(document);

            between();

            if (!printed.ok) {
                throw new RenderError(printed.code, printed.message);
            }

            return printed.bytes;
        }
    };
}

function shellRender(format: Exclude<TakenDocument['format'], 'html'>): NonNullable<DesktopBridge['renderDocument']> {
    const shell = desktop();
    const render = shell?.renderDocument;

    if (shell === null || render === undefined) {
        throw new RenderError('unavailable', `Rendering to ${format.toUpperCase()} needs the desktop app`);
    }

    const formats: readonly string[] = shell.renderFormats ?? ['pdf'];

    if (!formats.includes(format)) {
        throw new RenderError('unavailable', `This desktop app cannot render to ${format.toUpperCase()}; update Ruimte to render one`);
    }

    return render;
}

/*
 * A print's delivery: the document a PDF would be, opened in the system's print dialog of the shell's render window.
 * What the person did there is the answer, and a print that went is a print, whatever the window did meanwhile.
 */
function printDelivery(): Delivery {
    return {
        assertDelivers: () => void shellPrint(),
        deliver: async (document) => {
            // The render window prints what it would put in a PDF, laid out on its pages.
            if (document.format !== 'pdf') {
                throw new RenderError('unavailable', `A ${document.format} document is not printed`);
            }

            const printed = await shellPrint()({ html: document.html, page: document.page });

            if (!printed.ok) {
                throw new RenderError(printed.code, printed.message);
            }

            return new Uint8Array();
        }
    };
}

function shellPrint(): NonNullable<DesktopBridge['printDocument']> {
    const print = desktop()?.printDocument;

    if (print === undefined) {
        throw new RenderError('unavailable', 'Printing needs the desktop app');
    }

    return print;
}

/* The bytes of a render, refused past the most of a file an extension writes: the document is bound, but its PDF is not. */
function renderedWithinLimit(bytes: Uint8Array): Uint8Array {
    if (bytes.byteLength > EXTENSION_FILE_MAX_BYTES) {
        throw new Refused('limit', fileTooLargeMessage('The document'));
    }

    return bytes;
}

/*
 * The SVG with the fonts its text is set in. Here and not in the kinds, so a canvas carries each font once however many
 * drawings it holds.
 */
async function withFonts(svg: Uint8Array): Promise<Uint8Array> {
    const { embedSvgFonts } = await import('@/svg-fonts');

    return new TextEncoder().encode(await embedSvgFonts(new TextDecoder().decode(svg)));
}

/* A PNG is twice as sharp as its layout unless the call says otherwise, so it still reads dropped into a document. */
const RENDER_DEFAULT_SCALE = 2;

/* Some nodes of one canvas, in the order it stacks them; a node of another canvas or of none fails the whole call. */
function renderedSelection(place: WorkspaceStores, ids: readonly string[]): ExportSubject {
    const { views } = place.document.getState();
    const nodesOfView = nodesOfViewIn(place);
    const wanted = new Set(ids);

    for (const view of views) {
        const nodes = nodesOfView(view).filter((node) => wanted.has(node.id));

        if (nodes.length === wanted.size) {
            return { from: 'nodes', view, ...selectedParts(view, nodes, place) };
        }
    }

    const known = new Set(views.flatMap((view) => nodesOfView(view).map((node) => node.id)));
    const missing = ids.find((id) => !known.has(id));

    if (missing !== undefined) {
        throw new Refused('not-found', `There is no node ${missing} in this project`);
    }

    throw new Refused('unavailable', 'The nodes are not all on one canvas');
}

type NamedRenderTarget = { node: { id: string } } | { nodes: readonly { id: string }[] } | { view: { id: string } };

/* What a render, or any other call, names of a project; nothing for a file, a component or HTML. */
function namedBy(target: object): readonly string[] {
    const { node, nodes, view } = target as { node?: { id: string }; nodes?: readonly { id: string }[]; view?: { id: string } };

    return [...(node === undefined ? [] : [node]), ...(nodes ?? []), ...(view === undefined ? [] : [view])].map((each) => each.id);
}

/* The node or view a render names, in the project the call began in: a node on any canvas of it, never one elsewhere. */
function renderedSubject(place: WorkspaceStores, target: NamedRenderTarget): ExportSubject {
    const { views } = place.document.getState();
    const nodesOfView = nodesOfViewIn(place);

    if ('nodes' in target) {
        return renderedSelection(
            place,
            target.nodes.map((node) => node.id)
        );
    }

    if ('view' in target) {
        const view = views.find((candidate) => candidate.id === target.view.id);

        if (view === undefined) {
            throw new Refused('not-found', `There is no view ${target.view.id} in this project`);
        }

        return { from: 'view', view, ...canvasParts(view, place) };
    }

    // A canvas on screen holds its nodes as they are now; one off screen as the document has them.
    const live = canvasOfNode(target.node.id, place)?.getState().nodes[target.node.id];

    if (live !== undefined) {
        return { from: 'node', node: live };
    }

    for (const view of views) {
        const node = nodesOfView(view).find((candidate) => candidate.id === target.node.id);

        if (node !== undefined) {
            return { from: 'node', node };
        }
    }

    throw new Refused('not-found', `There is no node ${target.node.id} in this project`);
}

/* A component of an extension as the stage draws it: under its own name for the hooks, and with no boundary, so a throw fails the render. */
function renderedComponent<Props>(extension: LoadedExtension, place: WorkspaceStores, load: LazyComponent<Props>, props: Props | undefined): RenderTarget {
    const wrapped = async () => {
        const { default: Inner } = await load();

        // oxlint-disable-next-line react/only-export-components -- Made per render, and never hot-reloaded.
        function Rendered(inner: object) {
            return (
                <ProjectStoresContext value={place}>
                    <ExtensionContext value={extension}>
                        <NodeContext value={null}>
                            <DrawnIn extension={extension} />
                            {createElement(Inner as ComponentType<object>, inner)}
                        </NodeContext>
                    </ExtensionContext>
                </ProjectStoresContext>
            );
        }

        return { default: Rendered };
    };

    return { kind: 'component', load: wrapped, ...(props === undefined ? {} : { props: props as object }) };
}

/*
 * A file a person edits in Ruimte and did not save yet is printed as the machine holds it, so they hear before it goes
 * that the export is not what they see.
 */
function warnUnsaved(extension: LoadedExtension, endpointId: string, path: string): void {
    if (isUnsavedDraft(useTextDrafts.getState().rows[endpointKey(endpointId, path)])) {
        useToasts.getState().show({
            kind: 'success',
            title: i18next.t('shell:extensions.renderUnsaved', { name: extension.manifest.name, file: basenameOf(path) })
        });
    }
}

type PublicHost = typeof PublicClient.host;

const CLIPBOARD_TYPES = { text: 'text/plain', html: 'text/html', png: 'image/png' } as const;

/*
 * Formats of one thing on the clipboard as one entry, through the same writer as the content actions. The HTML is
 * cleaned as HTML from outside, and its text goes along where the extension gave none, so a plain field pastes words.
 */
async function copiedContent(content: PublicClient.ClipboardContent): Promise<void> {
    const refusal = copyContentRefusal(content);

    if (refusal !== null) {
        throw new Refused(refusal.code, refusal.message);
    }

    const html = content.html === undefined ? undefined : sanitizeForeignHtml(content.html);
    const text = content.text ?? (html === undefined ? undefined : textOfHtml(html));
    const blobs: Partial<Record<keyof typeof CLIPBOARD_TYPES, Blob>> = {
        ...(text === undefined ? {} : { text: new Blob([text], { type: CLIPBOARD_TYPES.text }) }),
        ...(html === undefined ? {} : { html: new Blob([html], { type: CLIPBOARD_TYPES.html }) }),
        // A copy, so what the extension changes in its array meanwhile is not what is pasted.
        ...(content.png === undefined ? {} : { png: new Blob([content.png.slice()], { type: CLIPBOARD_TYPES.png }) })
    };
    const formats = Object.keys(blobs) as (keyof typeof CLIPBOARD_TYPES)[];
    const missing = clipboardTypesMissing(formats.map((format) => CLIPBOARD_TYPES[format]));

    if (missing.length > 0) {
        throw new Refused('unavailable', `This window cannot copy ${formats.filter((format) => missing.includes(CLIPBOARD_TYPES[format])).join(', ')}`);
    }

    try {
        await writeClipboardItem(Object.fromEntries(formats.map((format) => [CLIPBOARD_TYPES[format], blobs[format] as Blob])));
    } catch (e) {
        throw clipboardRefusal(e);
    }
}

/* What the cleaned HTML reads as text, parsed where nothing runs or loads; a style's rules are no words. */
function textOfHtml(html: string): string {
    const parsed = new DOMParser().parseFromString(html, 'text/html');

    for (const style of [...parsed.querySelectorAll('style')]) {
        style.remove();
    }

    return (parsed.body.textContent ?? '').trim();
}

/*
 * A failed write as an extension reads it: no clipboard or a format the window cannot hold is `unavailable`, the browser
 * or the system saying no (no focus, no permission) is `refused`, and anything else, such as a picture that would not
 * decode, stays a failure.
 */
function clipboardRefusal(e: unknown): unknown {
    if (e instanceof ActionRefusal && e.code === NO_CLIPBOARD) {
        return new Refused('unavailable', e.message);
    }

    const name = (e as { name?: unknown } | null)?.name;
    const message = e instanceof Error ? e.message : String(e);

    if (name === 'NotAllowedError' || name === 'SecurityError') {
        return new Refused('refused', `The clipboard refused the copy: ${message}`);
    }

    if (name === 'NotSupportedError') {
        return new Refused('unavailable', `This window cannot copy that: ${message}`);
    }

    return e;
}

/*
 * The machine and project a call began on, taken before its first await. Every later step goes over this one link and
 * into this one project, never what is in front by then, and a step after an await is refused once the project is gone.
 */
interface CallScope {
    readonly place: WorkspaceStores;
    readonly endpointId: string;
    readonly link: Transport;
    readonly projectId: string | null;
    readonly folder: string | null;
}

function callScope(place: WorkspaceStores): CallScope {
    const endpointId = currentEndpointId();
    const { current } = place.project.getState();

    return { place, endpointId, link: machineTransport(endpointId), projectId: current?.projectId ?? null, folder: current?.folder ?? null };
}

function assertScope(scope: CallScope): void {
    if (currentEndpointId() !== scope.endpointId || !stillHolds(scope.place, scope.projectId)) {
        throw new Refused('unavailable', 'The window moved to another machine or project during this call');
    }
}

function openProjectId({ projectId }: Pick<CallScope, 'projectId'>): string {
    if (projectId === null) {
        throw new Refused('no-project', 'This needs an open project');
    }

    return projectId;
}

function projectFolder({ folder }: CallScope): string {
    if (folder === null) {
        throw new Refused('no-project', 'This needs a project with a folder');
    }

    return folder;
}

/* A file request stays inside the project folder, whatever an extension asks for. */
function inProject(scope: CallScope, path: string): string {
    const full = extensionProjectPath(projectFolder(scope), path);

    if (full === null) {
        throw new Refused('outside-project', `${path} is outside the project folder`);
    }

    return full;
}

/* The same for a read, where the machine also holds the real path, past any symlink, to the real project folder. */
function readInProject(scope: CallScope, path: string): { path: string; within: string } {
    return { path: inProject(scope, path), within: projectFolder(scope) };
}

/*
 * `within` is an optional field a machine from before it leaves out without a word, so a symlink would lead there out
 * of the project. It came in the release that brought the extension API, which is what says a machine holds to it.
 */
function assertBoundedFiles(link: Transport): void {
    if (!machineAnswers(link.connection, 'extension.call')) {
        throw new Refused('unavailable', 'This machine cannot keep a file request inside the project folder');
    }
}

/*
 * A request that came after `within` was there names itself in `features`, so a machine from before it says no here rather
 * than answer `unknown-request`, which an extension would read as nothing more than `unavailable` anyway.
 */
function assertAnswers(link: Transport, request: 'fs.readBytes' | 'fs.writeBytesStart'): void {
    if (!machineAnswers(link.connection, request)) {
        throw new Refused('unavailable', 'This machine cannot read or write bytes of a project file');
    }
}

/*
 * Byte uploads of this window that run at once, across its extensions; the rest wait their turn. A machine keeps four
 * uploads and 64 MiB of bytes per client and pushes out the oldest past that, so two of at most 32 MiB never push out one
 * another, however large a batch an extension starts.
 */
const byteUploads = new Turns(2);

/* A file past what one read or upload holds is `limit` to an extension, whichever end found it. */
function overLimit(e: unknown): unknown {
    return e instanceof TransportError && e.code === 'too-large' ? new Refused('limit', e.message) : e;
}

/* Every byte of a file inside the project, up to the bound of the API, under the code an extension reads. */
async function readWholeFile(link: Transport, read: { path: string; within: string }, between: () => void): Promise<Uint8Array> {
    try {
        return (await readFileWithin(link, read, { maxBytes: EXTENSION_FILE_MAX_BYTES, between })).bytes;
    } catch (e) {
        if (!(e instanceof FileBytesError)) {
            throw e;
        }

        throw new Refused(e.code, e.code === 'limit' ? fileTooLargeMessage(read.path) : e.message);
    }
}

/*
 * The canvas a call works on that names no node: the one in use, or else the one of this project used last among those in
 * sight, since a person may be on a canvas of another project beside it. Null where the project shows none.
 */
function canvasInSight(place: WorkspaceStores): CanvasState | null {
    const inUse = focusedEditor(place.canvases).getState();

    if (inUse.viewId !== null) {
        return inUse;
    }

    const state = place.document.getState();
    const view = canvasInReach(state);

    return view !== null && shownViewIds(state).includes(view.id) ? (place.canvases.peek(view.id)?.getState() ?? null) : null;
}

function canvasInUse(place: WorkspaceStores): CanvasState {
    const canvas = canvasInSight(place);

    if (canvas === null) {
        throw new Refused('no-canvas', 'This needs a canvas in front');
    }

    return canvas;
}

/* The canvas on screen that holds these nodes: the one in use when it has any of them, else that of the first one found. */
function canvasHolding(place: WorkspaceStores, nodes: readonly { id: string }[]): CanvasState | null {
    const inUse = focusedEditor(place.canvases).getState();

    if (nodes.some((node) => inUse.nodes[node.id] !== undefined)) {
        return inUse;
    }

    return (
        nodes
            .map((node) => canvasOfNode(node.id, place))
            .find((canvas) => canvas !== null)
            ?.getState() ?? null
    );
}

function canvasOfNamed(place: WorkspaceStores, nodes: readonly { id: string }[]): CanvasState {
    const canvas = canvasHolding(place, nodes);

    if (canvas === null) {
        throw new Refused('not-found', 'None of these nodes is on the canvas in front');
    }

    return canvas;
}

/* Where a chat of an extension goes: beside the node it names, on the canvas in use, or on that of the project on the main canvas. */
function canvasForAgent(place: WorkspaceStores, near: readonly { id: string }[]): string | null {
    const { views, activeViewId, plane } = place.document.getState();
    const [beside] = near;
    const holder = beside === undefined ? null : viewOfNode(views, nodesOfViewIn(place), beside.id);
    // A node that is a view of its own stands beside nothing, so then it is the canvas in use as well.
    const viewId = holder?.kind === 'canvas' ? holder.id : activeViewId;

    if (views.find((view) => view.id === viewId)?.kind === 'canvas') {
        return viewId;
    }

    return plane === null ? null : (canvasInSight(place)?.viewId ?? null);
}

/* The project a call works in, from the nodes and views it names. Throws where that could be the wrong one. */
type CallIn = (ids?: readonly string[]) => WorkspaceStores;

/* The canvas a new node goes on and where: that of the node it goes beside, or the one in use. */
function spotFor(callIn: CallIn, near: readonly { id: string }[] | undefined): { canvas: CanvasState; at: { x: number; y: number } } {
    const beside = near?.[0]?.id;
    const place = callIn(beside === undefined ? [] : [beside]);
    const canvas = canvasHolding(place, near ?? []) ?? canvasInUse(place);

    return { canvas, at: besideNode(canvas, beside) };
}

function assertInFront(place: WorkspaceStores): void {
    if (place !== placeInFront()) {
        throw new Refused('unavailable', 'The database connections are read of the project in front only');
    }
}

function createdNode(nodeId: string | null): { id: string } {
    if (nodeId === null) {
        throw new Refused('no-canvas', 'This needs a canvas in front');
    }

    return { id: nodeId };
}

/*
 * What an agent reads of one node of a project, only when it is of this kind: each kind takes its own
 * permission, so a chat's id handed to `terminals.read` reads nothing. The machine skips another kind before it reads;
 * one from before `kind` reads it all the same, which the check here then drops.
 */
async function readNodeText(scope: CallScope, nodeId: string, kind: 'terminal' | 'chat'): Promise<string> {
    const { sources } = await extensionRequest(scope.link, 'extension.contextRead', { projectId: openProjectId(scope), nodeIds: [nodeId], kind });
    const source = sources[0];

    if (source?.kind !== kind) {
        throw new Refused('not-found', `No ${kind} ${nodeId} in this project`);
    }

    return source.text;
}

/* A chat as `server/` reads it, also one in a view of its own. A machine from before that request only reads one on a canvas. */
async function readChatText(scope: CallScope, chatId: string): Promise<string> {
    const { link } = scope;

    if (!machineAnswers(link.connection, 'extension.chatRead')) {
        return readNodeText(scope, chatId, 'chat');
    }

    return (await extensionRequest(link, 'extension.chatRead', { chatId })).text;
}

function nodeStore(place: WorkspaceStores, node: { id: string }): CanvasState {
    const store = canvasOfNode(node.id, place)?.getState();

    if (store === undefined) {
        throw new Refused('not-found', `No node ${node.id} on a canvas of this window`);
    }

    return store;
}

const wordsCache = new Map<string, Promise<ExtensionWords>>();

function wordsOf(extension: LoadedExtension, language: string): Promise<ExtensionWords> {
    const own = extension.words;
    const key = own === undefined ? `${extension.base}${language}` : `${extension.manifest.id}\n${language}`;
    let words = wordsCache.get(key);

    if (words === undefined) {
        const read = (name: string): Promise<ExtensionWords> =>
            own === undefined
                ? fetch(`${extension.base}locales/${name}.json`)
                      .then((answer) => (answer.ok ? (answer.json() as Promise<ExtensionWords>) : {}))
                      .catch(() => ({}))
                : (own[name]?.().then(({ default: loaded }) => loaded as ExtensionWords) ?? Promise.resolve({}));

        words = Promise.all([read('en'), read(language)]).then(([english, spoken]) => wordsOver(english, spoken));
        wordsCache.set(key, words);
    }

    return words;
}

/* Where the words of an extension's settings section live in i18next, which the settings navigation and its search read. */
function wordsNamespaceOf(id: string): string {
    return `extension-${id}`;
}

/*
 * The words of an extension in i18next, in English for the search and in the language in front, again for each language a
 * person picks until the answer stops it.
 */
function followWordsInI18next(extension: LoadedExtension): () => void {
    const namespace = wordsNamespaceOf(extension.manifest.id);
    const load = (language: string): void => {
        void wordsOf(extension, language).then((words) => i18next.addResourceBundle(language, namespace, words, true, true));
    };

    load('en');
    load(i18next.language);
    i18next.on('languageChanged', load);

    return () => {
        i18next.off('languageChanged', load);

        for (const language of Object.keys(i18next.store.data)) {
            i18next.removeResourceBundle(language, namespace);
        }
    };
}

/*
 * The one place that decides whether an extension may stand in the settings navigation with a section of its own: only one
 * Ruimte ships itself. Never the manifest's publisher, which anyone can write; a store that proves an extension is Ruimte's
 * own could widen this later.
 */
function grantsSettingsSection(extension: LoadedExtension): boolean {
    return extension.builtIn === true;
}

const ARRANGE_GAP = 40;
const NEW_NODE_SIZE = { width: 420, height: 300 };

function hasPermission(extension: LoadedExtension, permission: string): boolean {
    return Object.hasOwn(extension.manifest.permissions ?? {}, permission);
}

/* A hook has no Result to answer, so a missing permission fails the surface that draws it. */
function hookPermission(extension: LoadedExtension, hook: 'useAgents' | 'useAgent' | 'useSubagents' | 'useUsageLimits' | 'Chat'): void {
    const permission = extensionCallPermission(hook);

    if (permission !== null && !hasPermission(extension, permission)) {
        throw new Error(missingPermissionMessage(extension.manifest.name, permission));
    }
}

type Settle = <Value>(what: string, run: () => Promise<Value>) => Promise<ExtensionResult<Value>>;

interface KeptServer {
    methods: unknown;
    subscribe(listener: () => void): () => void;
    version(): number;
    stop(): void;
}

function callServer(
    extension: LoadedExtension,
    transport: Pick<Transport, 'request' | 'connection'>,
    settle: Settle,
    method: string,
    args: unknown[]
): Promise<ExtensionResult<unknown>> {
    return settle(`server ${method}`, () =>
        extensionRequest(transport, 'extension.call', { id: extension.manifest.id, method, args }).then(({ result }) => result)
    );
}

/*
 * The `.use()` of a server method suspends, so its answers are kept by what was asked. `reload` drops one, and the link
 * coming back drops them all, a failure too, so every surface that read one asks again.
 */
function serverClient(
    extension: LoadedExtension,
    transport: Pick<Transport, 'request' | 'connection' | 'status' | 'subscribeStatus'>,
    settle: Settle
): KeptServer {
    const cache = new Map<string, Promise<ExtensionResult<unknown>>>();
    const listeners = new Set<() => void>();
    let version = 0;
    const call = (method: string, args: unknown[]): Promise<ExtensionResult<unknown>> => callServer(extension, transport, settle, method, args);
    const dropped = (): void => {
        version += 1;

        for (const listener of listeners) {
            listener();
        }
    };
    let open = transport.status === 'open';
    const stop = transport.subscribeStatus((status) => {
        const reopened = status === 'open' && !open;

        open = status === 'open';

        if (reopened && cache.size > 0) {
            cache.clear();
            dropped();
        }
    });
    const methods = new Proxy(
        {},
        {
            get(_target, method) {
                if (typeof method !== 'string') {
                    return undefined;
                }

                return Object.assign((...args: unknown[]) => call(method, args), {
                    use(...args: unknown[]) {
                        const key = JSON.stringify([method, args]);
                        let pending = cache.get(key);

                        if (pending === undefined) {
                            pending = call(method, args);
                            cache.set(key, pending);
                        }

                        return use(pending);
                    },
                    reload(...args: unknown[]) {
                        if (cache.delete(JSON.stringify([method, args]))) {
                            dropped();
                        }
                    }
                });
            }
        }
    );

    return {
        methods,
        subscribe(listener) {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        version: () => version,
        stop
    };
}

/* `live` says whether the load this API belongs to is still in place; once it is not, what the extension adds is let go at once. */
export function clientApiFor(extension: LoadedExtension, live: () => boolean = () => true) {
    const { id } = extension.manifest;
    const servers = new WeakMap<object, KeptServer>();
    const places = placesOf(extension);
    const reportFailure = (what: string) => (text: string) => {
        if (extension.dev === true) {
            sendDevLog(id, 'error', [`${what}: ${text}`]);
        }
    };
    // Wraps an extension's listener, so what it throws reaches the terminal of `extension dev` as well.
    const reported =
        <Event,>(what: string, listener: (event: Event) => void) =>
        (event: Event): void => {
            try {
                listener(event);
            } catch (e) {
                reportFailure(what)(messageOf(e));

                throw e;
            }
        };
    // A value the extension stored that was not kept, which a person would otherwise only miss after a reload.
    const storageFailed = (text: string): void => {
        reportFailure('useStorage')(text);
        useToasts.getState().show({ kind: 'error', title: i18next.t('shell:extensions.storageFailed', { name: extension.manifest.name }), description: text });
    };
    /*
     * Why a call came back without its answer, under the code an extension reads. A refusal is no throw, so the terminal
     * of `extension dev` is where a person still sees it. An argument of the wrong shape is the one thing that throws.
     */
    const refusalOf = (what: string, e: unknown): ExtensionRefusal => {
        if (e instanceof TypeError) {
            throw e;
        }

        if (e instanceof TransportError && isArgumentErrorCode(e.code)) {
            throw new TypeError(`${what}: ${e.message}`);
        }

        const error =
            e instanceof UnclearProject || e instanceof ClosedProject
                ? { code: 'unavailable' as const, message: e.message }
                : e instanceof Refused
                  ? { code: e.code, message: e.message }
                  : e instanceof TransportError
                    ? { code: extensionErrorCodeOf(e.code), message: e.message }
                    : { code: 'failed' as const, message: e instanceof Error ? e.message : String(e) };

        reportFailure(what)(`${error.code}: ${error.message}`);

        return { ok: false, error };
    };
    const permit = (permission: string): void => {
        if (!hasPermission(extension, permission)) {
            throw new Refused('permission-denied', missingPermissionMessage(extension.manifest.name, permission));
        }
    };
    /*
     * What a `<FileDocument>` reads in a surface: a file of the project it is drawn in under `files.read`, failing under
     * the code an extension reads.
     */
    const readDocumentFile = async (stores: WorkspaceStores, path: string): ReturnType<DocumentFileReader> => {
        try {
            permit('files.read');

            const scope = callScope(settledPlace(stores));
            const read = readInProject(scope, path);

            assertAnswers(scope.link, 'fs.readBytes');

            const { bytes, mime } = await readFileWithin(scope.link, read, { maxBytes: EXTENSION_FILE_MAX_BYTES, between: () => assertScope(scope) });

            return { bytes, mime };
        } catch (e) {
            throw e instanceof Refused ? new RenderError(e.code, e.message) : e;
        }
    };
    // A call is named by its path in the API, which `EXTENSION_CLIENT_PERMISSIONS` gives the permission of, asked first.
    const permitCall = (what: string): void => {
        const permission = extensionCallPermission(what);

        if (permission !== null) {
            permit(permission);
        }
    };
    // A callback of a load that was taken down or replaced reads, writes and changes nothing any more.
    const withdrawn = (): Refused => new Refused('unavailable', `${extension.manifest.name} was turned off or replaced`);
    const assertLive = (): void => {
        if (!live()) {
            throw withdrawn();
        }
    };
    // For a step after an await, which stops once the window moved or the load went.
    const stillOn = (scope: CallScope) => (): void => {
        assertScope(scope);
        assertLive();
    };
    const whileLive =
        <Args extends unknown[]>(run: (...args: Args) => void) =>
        (...args: Args): void => {
            if (live()) {
                run(...args);
            }
        };
    // `host.copy` answers nothing for plain text, so a refusal of the browser stays quiet.
    const copyPlainText = whileLive((text: string) => void copyText(text));
    const ask = (request: Parameters<typeof askHost>[0]): ReturnType<typeof askHost> => (live() ? askHost(request) : Promise.resolve(null));
    const attempt = <Value,>(what: string, run: () => Value): ExtensionResult<Value> => {
        try {
            assertLive();
            permitCall(what);

            return { ok: true, value: run() };
        } catch (e) {
            return refusalOf(what, e);
        }
    };
    const settle: Settle = async (what, run) => {
        try {
            assertLive();
            permitCall(what);

            const value = await run();

            // Its answer reaches no code of a load that went meanwhile.
            assertLive();

            return { ok: true, value };
        } catch (e) {
            return refusalOf(what, e);
        }
    };
    /*
     * A target drawn on the stage of this window, on the machine and project the call began on, or painted by its kind,
     * and taken as one document of `format` that `delivery` hands on. What the target and its kind read is asked first,
     * every part of it before anything is drawn. Every step up to `deliver` is refused once the window shows another
     * project or the extension went; `deliver` gets the same check for what comes after it.
     */
    const exportTarget = async <Props,>(
        callIn: CallIn,
        call: 'render' | 'print',
        target: PublicClient.RenderTarget<Props>,
        options: PublicClient.PrintOptions & { width?: number; scale?: number },
        format: string,
        delivery: (between: () => void) => Delivery
    ): Promise<Uint8Array> => {
        for (const permission of renderPermissions(target)) {
            permit(permission);
        }

        const scope = callScope(callIn(namedBy(target)));
        const subject = 'node' in target || 'nodes' in target || 'view' in target ? renderedSubject(scope.place, target) : null;
        const kind = subject === null ? null : subjectKind(subject);

        for (const permission of (kind === null ? null : renderKindPermissions(kind)) ?? []) {
            permit(permission);
        }

        // A canvas reads what each of its nodes reads, so one node the extension may not read fails it whole.
        for (const permission of subject === null || subject.from === 'node' || kind !== 'canvas'
            ? []
            : renderMemberPermissions(subject.nodes.map((node) => node.kind))) {
            permit(permission);
        }

        const unavailable = renderUnavailable(kind, format);

        if (unavailable !== null) {
            throw new Refused('unavailable', call === 'print' && kind !== null ? `A ${kind} cannot be printed` : unavailable);
        }

        const known = format as ExtensionRenderFormat;
        const { folder } = scope;
        const between = stillOn(scope);
        const { deliver, assertDelivers } = delivery(between);
        const common = {
            within: folder ?? '',
            link: scope.link,
            theme: options.theme ?? useUiTheme.getState().resolved,
            page: options.page ?? {},
            privatePaths: folder === null ? [] : [folder],
            between,
            deliver,
            ...(options.css === undefined ? {} : { css: options.css })
        };

        try {
            if (subject !== null && kind !== null) {
                const exporter = exportKindRegistry.find(kind);

                if (exporter === undefined || scope.projectId === null) {
                    throw new Refused('unavailable', `A ${kind} cannot be rendered in this window`);
                }

                // A kind that paints this format itself needs no delivery of a document; `renderUnavailable` gave svg to no other.
                if (known !== 'svg' && exporter.onStage) {
                    assertDelivers(known);
                }

                const stored = kind === 'file' ? filePathOf(subject) : null;
                const path = stored === null || folder === null ? null : resolveStoredPath(folder, stored);

                if (path !== null) {
                    warnUnsaved(extension, scope.endpointId, path);
                }

                const bytes = await exporter.export({
                    ...common,
                    subject,
                    format: known,
                    scale: options.scale ?? RENDER_DEFAULT_SCALE,
                    projectId: scope.projectId,
                    endpointId: scope.endpointId,
                    ...(options.width === undefined ? {} : { width: options.width }),
                    ...(options.title === undefined ? {} : { title: options.title })
                });

                return renderedWithinLimit(known === 'svg' ? await withFonts(bytes) : bytes);
            }

            // Only a drawing, a diagram or a canvas of those renders to SVG, and `renderUnavailable` already refused the rest.
            if (known === 'svg') {
                throw new Refused('unavailable', 'This target cannot be rendered to svg');
            }

            assertDelivers(known);

            let staged: RenderTarget;

            if ('file' in target) {
                const read = readInProject(scope, target.file);

                assertAnswers(scope.link, 'fs.readBytes');
                warnUnsaved(extension, scope.endpointId, read.path);
                staged = { kind: 'file', path: read.path };
            } else if ('component' in target) {
                staged = renderedComponent(extension, scope.place, target.component, target.props);
            } else if ('html' in target) {
                staged = { kind: 'html', html: target.html };
            } else {
                throw new Refused('unavailable', 'This target cannot be rendered');
            }

            const title = options.title ?? ('file' in target ? basenameOf(target.file) : undefined);

            return renderedWithinLimit(
                await renderExport({
                    ...common,
                    target: staged,
                    format: known,
                    ...(known === 'png' ? { image: { width: options.width ?? RENDER_IMAGE_WIDTH, scale: options.scale ?? RENDER_DEFAULT_SCALE } } : {}),
                    ...(title === undefined ? {} : { title })
                })
            );
        } catch (e) {
            throw e instanceof RenderError ? new Refused(e.code, e.message) : e;
        }
    };
    const exportCalls = (callIn: CallIn): PublicClient.ProjectApi['host'] => ({
        render<Props = {}>(target: PublicClient.RenderTarget<Props>, options: PublicClient.RenderOptions) {
            assertShape(renderProblem(target, options));

            // The document itself needs no shell, so a browser makes an HTML one as well.
            return settle('host.render', () => exportTarget(callIn, 'render', target, options, options.format, renderDelivery));
        },
        print<Props = {}>(target: PublicClient.RenderTarget<Props>, options?: PublicClient.PrintOptions) {
            assertShape(printProblem(target, options));

            // Taken as for a PDF, since the same render window prints it; what the person did in the dialog is the answer.
            // Light unless asked otherwise: a dark window would fill every sheet with ink.
            return settle('host.print', async () => {
                await exportTarget(callIn, 'print', target, { ...options, theme: options?.theme ?? 'light' }, 'pdf', printDelivery);
            });
        }
    });
    const machineActions = <Name extends ExtensionActionName>(callIn: CallIn, names: readonly Name[]): MachineCalls<Name> =>
        Object.fromEntries(
            names.map((action) => [
                action.slice(action.indexOf('.') + 1),
                (input: object = {}) =>
                    // The machine checks the permission too; this one only saves the trip.
                    settle(extensionActionCall(action), async () => {
                        const scope = callScope(callIn());
                        const { output } = await extensionRequest(scope.link, 'extension.action', { id, projectId: openProjectId(scope), action, input });

                        return output;
                    })
            ])
        ) as MachineCalls<Name>;
    /* A slot names its icon by a word; what a host draws is the icon itself. */
    const slotsOf = (slots: PublicSlots): SlotEntry['slots'] =>
        Object.fromEntries(
            Object.entries(slots).map(([place, slot]) => [
                place,
                slot === true
                    ? true
                    : (context: object) => {
                          const answer = (slot as (context: object) => boolean | { icon?: string })(context);

                          return typeof answer === 'object' && answer.icon !== undefined ? { ...answer, icon: iconOf(answer.icon, extension) } : answer;
                      }
            ])
        ) as SlotEntry['slots'];
    /* Disposes with the extension, or earlier through what this answers, which then leaves nothing held. */
    const hold = (dispose: () => void): (() => void) => {
        if (!live()) {
            dispose();

            return () => undefined;
        }

        extension.disposers.push(dispose);

        return () => {
            const at = extension.disposers.indexOf(dispose);

            if (at !== -1) {
                extension.disposers.splice(at, 1);
                dispose();
            }
        };
    };
    // The toasts this load was handed, so `saveFile` turns no toast of another extension or an earlier load into a save.
    const busyToasts = new WeakMap<PublicClient.BusyToast, OpenBusyToast>();
    // Where `useStorage` keeps a key on this computer, which `storage` reads and writes too.
    const computerKey = (key: string): string => storageKey(id, key);
    const add = <Kind extends Parameters<typeof contribute>[0]>(kind: Kind, item: Parameters<typeof contribute<Kind>>[1]): (() => void) => {
        if (!live()) {
            return () => undefined;
        }

        const dispose = contribute(kind, item);

        extension.disposers.push(dispose);

        return dispose;
    };

    /*
     * What a person starts in one project: a row of a slot or a menu, a template, a command. `context` names the project
     * where one was opened in a place, and otherwise it is the one in front as it starts.
     */
    const started =
        <Args extends unknown[], Answer>(run: (...args: Args) => Answer) =>
        (...args: Args): Answer => {
            const [context] = args;

            return places.runIn(placeOfContext(typeof context === 'object' && context !== null ? context : {}), () => run(...args));
        };
    /* A menu's own rows run in the project the menu was opened in. */
    const startedItems = (items: readonly SlotMenuItem[], context: object): readonly SlotMenuItem[] =>
        items.map((item) => {
            if (item === 'separator' || 'actionId' in item) {
                return item;
            }

            return 'items' in item
                ? { ...item, items: startedItems(item.items, context) }
                : { ...item, run: () => places.runIn(placeOfContext(context), () => item.run()) };
        });
    const addView = (place: WorkspaceStores, view: { id: string; title: string }, params: unknown): void => {
        place.document.getState().addExtensionView(view.title, id, view.id, params);
    };
    /* Of a call that answers nothing, a refusal only reaches the terminal of `extension dev`. */
    const quietly =
        <Args extends unknown[]>(what: string, run: (...args: Args) => void) =>
        (...args: Args): void => {
            if (!live()) {
                return;
            }

            try {
                run(...args);
            } catch (e) {
                refusalOf(what, e);
            }
        };

    const windowApi = {
        definePanel<Params>(panel: { id: string; title: string; icon?: string; minWidth?: number } & Surface<{ params: Params }>) {
            assertLazy(panel, `definePanel ${panel.id}`);

            const kind = `extension:${id}/${panel.id}` as const;
            const Body = surfaceOf(extension, panel) as ComponentType<{ params: Params | undefined }>;
            let title = panel.title;
            let badge: string | null = null;
            // A panel's label is read when it draws, so a change has to make the rail draw again.
            const relabel = (): void => useContributions.setState(({ panels }) => ({ panels: [...panels] }));

            add('panels', {
                kind,
                icon: iconOf(panel.icon, extension),
                minWidth: panel.minWidth ?? 280,
                toolbar: true,
                group: 'extensions',
                label: () => (badge === null ? title : `${title} (${badge})`),
                badge: () => badge,
                component: function ExtensionPanel() {
                    const params = usePanelParams((state) => state.params[kind]) as Params | undefined;

                    return createElement(Body, { params });
                }
            });

            return {
                open: whileLive((params?: Params) => {
                    usePanelParams.setState(({ params: all }) => ({ params: { ...all, [kind]: params } }));
                    useUi.getState().setPanel({ open: true, kind });
                }),
                close: whileLive(() => useUi.getState().setPanel({ open: false })),
                setBadge: whileLive((text: string | null) => {
                    badge = text;
                    relabel();
                }),
                setTitle: whileLive((next: string) => {
                    title = next;
                    relabel();
                })
            };
        },
        defineSidebarCard(card: { id: string; title: string; component: LazyComponent }) {
            assertLazy(card, `defineSidebarCard ${card.id}`);
            add('sidebarCards', { id: `${id}/${card.id}`, title: card.title, component: surfaceOf(extension, card) as ComponentType });
        },
        defineView<Params>(view: { id: string; title: string; icon?: string } & Surface<{ params: Params }>) {
            assertLazy(view, `defineView ${view.id}`);

            const open = quietly(`${view.id}.open`, (params?: Params, options: { project?: { id: string } } = {}) => {
                addView(namedPlace(options) ?? places.current(), view, params);
            });
            const openInFront = whileLive(() => addView(placeInFront(), view, undefined));

            add('extensionViews', {
                id: `${id}/${view.id}`,
                title: view.title,
                icon: iconOf(view.icon, extension),
                component: surfaceOf(extension, view) as ComponentType<{ params: unknown }>,
                open: openInFront
            });
            add('commands', {
                id: `extension:${id}/view/${view.id}`,
                // Read when the palette builds its rows, which it does again after a language change.
                get title() {
                    return i18next.t('shell:extensions.newView', { name: view.title });
                },
                run: openInFront
            });

            return { open };
        },
        defineNode<Data>(
            node: {
                id: string;
                title: string;
                icon?: string;
                size?: { width: number; height: number };
                initialData?: Data;
                dataVersion?: number;
                migrate?: (stored: PublicClient.Json, from: number) => Data;
                addFrom?: PublicSlots;
            } & Surface
        ) {
            assertLazy(node, `defineNode ${node.id}`);

            const { migrate, dataVersion } = node;
            const surface: Surface =
                'component' in node && migrate !== undefined && dataVersion !== undefined
                    ? { component: migratedNode(node.component, dataVersion, migrate as (stored: unknown, from: number) => unknown) }
                    : node;
            const size = node.size ?? NEW_NODE_SIZE;
            const initialData = node.initialData ?? {};

            add('extensionNodes', {
                id: `${id}/${node.id}`,
                title: node.title,
                icon: iconOf(node.icon, extension),
                component: surfaceOf(extension, surface) as ComponentType<ExtensionSurfaceProps>,
                size,
                initialData,
                ...(dataVersion === undefined ? {} : { dataVersion })
            });
            // Adding is an action like any other, so an extension chooses where it shows; by default where a person adds nodes.
            add('slotEntries', {
                id: `${id}/node/${node.id}`,
                kind: 'action',
                title: node.title,
                addsNode: true,
                icon: iconOf(node.icon, extension),
                slots: slotsOf(node.addFrom ?? { canvasMenu: true, commandPalette: true }),
                run: (context) => {
                    focusedEditor(placeOfContext(context).canvases)
                        .getState()
                        .addExtensionNode(id, node.id, node.title, size, initialData, node.dataVersion, (context as { at?: { x: number; y: number } }).at);
                }
            });
        },
        defineCanvasOverlay(overlay: { id: string; component: LazyComponent | LazyComponent<NodeLayerProps>; space?: 'screen' | 'canvas' | 'node' }) {
            assertLazy(overlay, `defineCanvasOverlay ${overlay.id}`);

            // The props are those of its space, which the canvas hands it: `node` for a node's layer, none otherwise.
            const Body = surfaceOf(extension, overlay as Surface<object>) as ComponentType;
            const space = overlay.space ?? 'screen';

            if (space !== 'screen' && space !== 'canvas' && space !== 'node') {
                throw new TypeError(`defineCanvasOverlay ${overlay.id}: space is screen, canvas or node`);
            }

            // The canvas draws the wrapper of each node, at that node's z-index (`NodeLayers`).
            if (space === 'node') {
                add('canvasLayers', { id: `${id}/${overlay.id}`, place: 'node', component: Body as ComponentType<NodeLayerProps> });

                return;
            }

            add('canvasLayers', {
                id: `${id}/${overlay.id}`,
                place: space,
                component:
                    space === 'screen'
                        ? (Body as ComponentType<{ z: number }>)
                        : // oxlint-disable-next-line react/only-export-components -- Made per extension, and never hot-reloaded.
                          ({ z }: { z: number }) => (
                              // In the canvas's own coordinates, over every node, letting every press through but what it takes.
                              <div className="pointer-events-none absolute top-0 left-0" style={{ zIndex: z }}>
                                  <Body />
                              </div>
                          )
            });
        },
        defineFileViewer(viewer: {
            id: string;
            title: string;
            extensions: string[];
            component: LazyComponent<{ file: PublicClient.FileInfo & { text: string | null } }>;
        }) {
            assertLazy(viewer, `defineFileViewer ${viewer.id}`);
            add('fileViewers', {
                id: `${id}/${viewer.id}`,
                title: viewer.title,
                extensions: viewer.extensions.map((name) => name.toLowerCase()),
                component: surfaceOf(extension, viewer) as ComponentType<{ file: { path: string; name: string; extension: string; text: string | null } }>
            });
        },
        defineMarkdownBlock(block: { language: string; component: LazyComponent<{ source: string }> }) {
            assertLazy(block, `defineMarkdownBlock ${block.language}`);
            add('markdownBlocks', {
                id: `${id}/${block.language}`,
                language: block.language,
                component: surfaceOf(extension, block) as ComponentType<{ source: string }>
            });
        },
        defineOverlay<Params, Result>(overlay: {
            id: string;
            title: string;
            size?: 'sm';
            component: LazyComponent<{ params: Params; close: (result?: Result) => void }>;
        }) {
            assertLazy(overlay, `defineOverlay ${overlay.id}`);

            const component = surfaceOf(extension, overlay) as unknown as OpenOverlay['component'];
            const closers = new Set<(result?: unknown) => void>();

            hold(() => closers.forEach((close) => close()));

            return {
                open(params: Params): Promise<Result | null> {
                    if (!live()) {
                        return Promise.resolve(null);
                    }

                    const { result, close } = openOverlay({ title: overlay.title, size: overlay.size, component, params });

                    closers.add(close);

                    return result.finally(() => closers.delete(close)) as Promise<Result | null>;
                },
                close: () => closers.forEach((close) => close())
            };
        },
        defineToolResult(result: { id: string; tools: string[]; component: LazyComponent<{ call: PublicClient.ToolCall }> }) {
            assertLazy(result, `defineToolResult ${result.id}`);
            add('toolResults', {
                id: `${id}/${result.id}`,
                tools: result.tools,
                component: surfaceOf(extension, result) as ComponentType<{ call: { name: string; input: unknown; output: string | null; state: string } }>
            });
        },
        definePaletteSource(source: {
            id: string;
            title: string;
            search: (query: string) => Promise<readonly { id: string; title: string; detail?: string; run: () => void }[]>;
        }) {
            add('paletteSources', {
                id: `${id}/${source.id}`,
                title: source.title,
                search: (query) => places.runIn(placeInFront(), () => source.search(query)),
                onFailure: reportFailure(source.id)
            });
        },
        defineSlashCommand(command: { name: string; description: string; run: (args: string) => string | Promise<string> }) {
            add('slashCommands', {
                id: `${id}/${command.name}`,
                name: command.name,
                description: command.description,
                expand: started(async (args) => command.run(args))
            });
        },
        defineReference(reference: {
            id: string;
            title: string;
            list: () => Promise<readonly { id: string; name: string }[]>;
            read: (item: { id: string; name: string }) => Promise<string>;
        }) {
            add('references', {
                id: `${id}/${reference.id}`,
                title: reference.title,
                list: started(() => reference.list()),
                read: (item) => places.runIn(placeInFront(), () => reference.read(item)),
                onFailure: reportFailure(reference.id)
            });
        },
        defineDiffViewer(viewer: { id: string; title: string; extensions: string[]; component: LazyComponent<{ file: PublicClient.FileInfo; diff: string }> }) {
            assertLazy(viewer, `defineDiffViewer ${viewer.id}`);
            add('diffViewers', {
                id: `${id}/${viewer.id}`,
                title: viewer.title,
                extensions: viewer.extensions.map((name) => name.toLowerCase()),
                component: surfaceOf(extension, viewer) as ComponentType<{ file: { path: string; name: string; extension: string }; diff: string }>
            });
        },
        defineFileIcon(icon: { extensions: string[]; path: string }) {
            hold(addFileIcons(`${extension.base}${icon.path}`, icon.extensions));
        },
        defineVoiceAction<Input extends object>(action: {
            id: string;
            description: string;
            parameters?: object;
            run: (input: Input) => string | Promise<string>;
        }) {
            add('voiceActions', {
                id: `${id}/${action.id}`,
                description: action.description,
                parameters: action.parameters ?? { type: 'object', properties: {} },
                // Filled by the model after `parameters`, the shape the extension typed `Input` by.
                run: (input) => places.runIn(placeInFront(), async () => action.run(input as Input))
            });
        },
        defineTemplate(template: {
            id: string;
            title: string;
            icon?: string;
            create: (context: PublicClient.BaseContext & { at: { x: number; y: number } }) => void | Promise<void>;
        }) {
            add('slotEntries', {
                id: `${id}/template/${template.id}`,
                kind: 'action',
                addsNode: true,
                title: template.title,
                ...(template.icon === undefined ? {} : { icon: iconOf(template.icon, extension) }),
                slots: { canvasMenu: true },
                // The canvas menu tells a template where it was opened.
                run: started(template.create as (context: object) => void | Promise<void>),
                onFailure: reportFailure(template.id)
            });
        },
        defineCommand(command: { id: string; title: string; run: () => void | Promise<void> }) {
            add('commands', {
                id: `extension:${id}/${command.id}`,
                title: command.title,
                run: started(() => command.run()),
                onFailure: reportFailure(command.id)
            });
        },
        defineExtensionSettings(
            settings:
                | { component: LazyComponent; keywords?: string[]; section?: PublicClient.SettingsSection }
                | { fields: SettingField[] }
                | { groups: SettingGroup[] }
        ) {
            if ('fields' in settings || 'groups' in settings) {
                const groups = 'groups' in settings ? settings.groups : [{ fields: settings.fields }];

                add('extensionSchemas', { id, groups, fields: groups.flatMap((group) => group.fields) });

                return;
            }

            assertLazy(settings, `defineExtensionSettings ${id}`);

            const component = surfaceOf(extension, settings) as ComponentType;
            const { section } = settings;

            if (section !== undefined && section.group !== 'workspace' && section.group !== 'ai') {
                throw new TypeError(`defineExtensionSettings ${id}: a section stands in the group workspace or ai`);
            }

            if (section !== undefined && grantsSettingsSection(extension)) {
                const words = wordsNamespaceOf(id);

                hold(followWordsInI18next(extension));

                add('settingsSections', {
                    id,
                    icon: iconOf(section.icon, extension),
                    group: section.group,
                    ...(section.after === undefined ? {} : { after: section.after }),
                    labelKey: `${words}:${section.label}`,
                    descriptionKey: `${words}:${section.description}`,
                    component,
                    search: (section.search ?? []).map((row) => ({ id: row.id, label: `${words}:${row.label}`, description: `${words}:${row.description}` }))
                });

                return;
            }

            if (section !== undefined) {
                reportFailure('defineExtensionSettings')(
                    'a section of its own in the settings is for the extensions Ruimte ships; this page stays under Extensions'
                );
            }

            add('extensionSettings', { id, component, keywords: settings.keywords ?? [] });
        },
        defineAction(action: {
            id: string;
            title: string;
            icon?: string;
            shortcut?: string;
            slots?: PublicSlots;
            run: (context: never) => void | Promise<void>;
        }) {
            if (action.shortcut !== undefined) {
                assertShortcut(action.shortcut);
            }

            const entry: SlotEntry = {
                id: `${id}/${action.id}`,
                kind: 'action',
                title: action.title,
                ...(action.icon === undefined ? {} : { icon: iconOf(action.icon, extension) }),
                ...(action.shortcut === undefined ? {} : { shortcut: action.shortcut }),
                slots: slotsOf(action.slots ?? {}),
                run: started(action.run as (context: object) => void | Promise<void>),
                onFailure: reportFailure(action.id)
            };

            add('slotEntries', entry);

            return {
                actionId: entry.id,
                run: (context?: object) => {
                    if (!live()) {
                        return Promise.resolve();
                    }

                    // From code, so its project is the one it names, else that of what it is about, as for any other call.
                    const about = attempt(entry.id, () => baseContext(namedPlace(context ?? {}) ?? places.holding(nodeIdsOf(context ?? {}))));

                    return about.ok
                        ? runAction(entry, { ...about.value, ...context, project: about.value.project }, 'code')
                        : runAction({ ...entry, run: () => Promise.reject(new Error(about.error.message)) }, context ?? {}, 'code');
                },
                useRunning: () => useActionRuns((state) => state.runs.some((run) => run.actionId === entry.id))
            };
        },
        defineMenu<Place extends PublicClient.SlotName>(menu: {
            id: string;
            title: string;
            icon?: string;
            slots: PublicClient.Slots<Place>;
            items: PublicClient.MenuItem[] | ((context: PublicClient.ContextOf<Place>) => PublicClient.MenuItem[]);
        }) {
            add('slotEntries', {
                id: `${id}/${menu.id}`,
                kind: 'menu',
                title: menu.title,
                ...(menu.icon === undefined ? {} : { icon: iconOf(menu.icon, extension) }),
                slots: slotsOf(menu.slots as PublicSlots),
                // An item is a handle this host made, a separator or a plain row, whatever the slot.
                items: (context: object) =>
                    startedItems(
                        typeof menu.items === 'function'
                            ? (menu.items as (context: object) => readonly SlotMenuItem[])(context)
                            : (menu.items as readonly SlotMenuItem[]),
                        context
                    ),
                onFailure: reportFailure(menu.id)
            });
        },
        defineWidget<Place extends PublicClient.SlotName>(widget: {
            id: string;
            slots: PublicClient.Slots<Place>;
            component: LazyComponent<{ context: PublicClient.ContextOf<Place> }>;
        }) {
            assertLazy(widget, `defineWidget ${widget.id}`);
            add('slotEntries', {
                id: `${id}/${widget.id}`,
                kind: 'widget',
                title: widget.id,
                slots: slotsOf(widget.slots as PublicSlots),
                component: surfaceOf(extension, widget) as ComponentType<{ context: object; nodeId?: string | undefined }>,
                onFailure: reportFailure(widget.id)
            });
        },
        useServer<Server>(): ServerClient<Server> {
            const extensionNow = useExtension();
            const { transport } = useFocusedMachine();
            // Kept per machine, or `.use()` would ask again on every render and never settle.
            let server = servers.get(transport);

            if (server === undefined) {
                const kept = serverClient(extensionNow, transport, settle);

                server = kept;
                servers.set(transport, kept);
                hold(kept.stop);
            }

            // Drawn again when a kept answer is dropped, so `.use()` asks once more.
            useSyncExternalStore(server.subscribe, server.version);

            return server.methods as ServerClient<Server>;
        },
        getServer<Server>(): PublicClient.ServerCalls<Server> {
            const methods = new Proxy(
                {},
                {
                    get(_target, method) {
                        if (typeof method !== 'string') {
                            return undefined;
                        }

                        // The machine in front when it is called, not when `getServer` was.
                        return (...args: unknown[]) => callServer(extension, machineTransport(currentEndpointId()), settle, method, args);
                    }
                }
            );

            return methods as PublicClient.ServerCalls<Server>;
        },
        useServerEvent<Payload>(name: string, listener: (payload: Payload) => void) {
            const extensionNow = useExtension();
            const { transport } = useFocusedMachine();

            useEffect(
                () =>
                    transport.on('extension.message', (message) => {
                        if (message.id === extensionNow.manifest.id && message.name === name) {
                            // What `emit` was given in `server/`, which only the extension knows the shape of.
                            listener(message.payload as Payload);
                        }
                    }),
                [extensionNow, transport, name, listener]
            );
        },
        useUsageLimits() {
            hookPermission(useExtension(), 'useUsageLimits');

            const { transport } = useFocusedMachine();
            const [limits, setLimits] = useState<UsageLimitsResult | null>(null);

            useEffect(() => {
                let current = true;

                // Without a machine there are no limits to show until `usage.limitsChanged` brings some.
                void orNull('usage.limits', transport.request('usage.limits', {})).then((next) => {
                    if (current && next !== null) {
                        setLimits(next);
                    }
                });

                const stop = transport.on('usage.limitsChanged', setLimits);

                return () => {
                    current = false;
                    stop();
                };
            }, [transport]);

            return (limits?.providers ?? []).map((provider) => ({
                provider: provider.kind,
                plan: provider.plan,
                windows: provider.windows.map((window) => ({ label: window.label, used: window.used, resetsAt: window.resetsAt }))
            }));
        },
        useNodeData<Data>(): [Data, (next: Data) => void] {
            const nodeId = useContext(NodeContext);

            if (nodeId === null) {
                throw new Error('useNodeData only works in a node');
            }

            const data = useCanvas((state) => state.nodes[nodeId]?.raw?.data) as Data;
            const store = useCanvasStore();

            return [data, whileLive((next: Data) => store.getState().updateExtensionNode(nodeId, { data: next }))];
        },
        useStorage<Value>(key: string, initial: Value, scope: 'computer' | 'project' | 'machine' = 'computer'): [Value, (next: Value) => void] {
            const extensionNow = useExtension();
            const full = storageKey(extensionNow.manifest.id, key);
            const local = useExtensionStorage(full, initial);
            const { transport, endpointId } = useFocusedMachine();
            const projectId = useProject((state) => state.current?.projectId ?? '');
            const remoteKey = scope === 'computer' ? null : scope === 'project' ? `project:${projectId}:${key}` : key;
            const remote = useMachineStorage(transport, endpointId, extensionNow.manifest.id, remoteKey, initial, storageFailed);
            const writeLocal = (next: Value): void => {
                if (!writeExtensionStorage(full, next)) {
                    storageFailed(`storage ${key}: this computer refused to keep it`);
                }
            };

            return scope === 'computer' ? [local, whileLive(writeLocal)] : [remote[0], whileLive(remote[1])];
        },
        useProject() {
            const projectId = useProject((state) => state.current?.projectId ?? '');
            const name = useProject((state) => state.current?.name ?? '');

            return { id: projectId, name };
        },
        useActiveView() {
            return { id: useDocument((state) => state.activeViewId ?? '') };
        },
        useSelection() {
            const selection = useCanvas((state) => state.selection);
            const sources = useNodeSources();

            return selection.map((id) => nodeInfoIn(sources, id));
        },
        useSetting<Value>(key: string): Value {
            const extensionNow = useExtension();
            const fields = useContributions((state) => state.extensionSchemas.find((schema) => schema.id === extensionNow.manifest.id)?.fields);
            const initial = fields?.find((field) => field.key === key)?.default;

            return useExtensionStorage(settingKey(extensionNow.manifest.id, key), initial as Value);
        },
        useMachine() {
            return { id: useFocusedMachine().endpointId };
        },
        useTheme() {
            const window = useUiTheme((state) => state.resolved);

            // Inside a `ThemeScope`, and so in a render, the side that is drawn there.
            return { side: useThemeScope() ?? window };
        },
        Chat(props: { id: string }) {
            hookPermission(useExtension(), 'Chat');

            return <ExtensionChat {...props} />;
        },
        // Bound to this extension, wherever it is drawn: its reader and its permissions, never those of the surface around it.
        FileDocument({ path }: { path: string }) {
            const View = fileDocumentView();

            if (View === null) {
                throw new Error('This window draws no file document');
            }

            const denied = hasPermission(extension, 'files.read') ? null : missingPermissionMessage(extension.manifest.name, 'files.read');
            // In full, since the pictures and links of a document count from its folder, which a bare name does not have. A path
            // outside the project stays as it was given, for the read to refuse.
            const stores = useProjectStores();
            const folder = useProject((state) => state.current?.folder);
            const full = folder === undefined ? path : (extensionProjectPath(folder, path) ?? path);

            // The view loads with the first document; until then a render waits on it, as on what it reads.
            return (
                <Suspense fallback={<span data-render-pending="the file document" />}>
                    <View path={full} read={(file) => readDocumentFile(stores, file)} denied={denied} />
                </Suspense>
            );
        },
        useChat(chatId: string) {
            const endpointId = useEndpointId();
            const info = useChats((state) => state.statusByKey[endpointKey(endpointId, chatId)]?.info);

            return info === undefined ? null : extensionChatOf(info);
        },
        useNode(nodeId: string) {
            return useNodeInfo(nodeId);
        },
        useCanvasView<Value>(select: (view: PublicClient.CanvasView) => Value): Value {
            return useCanvasViewOf(select);
        },
        useInView(node: { id: string }) {
            return useNodeInViewport(node.id);
        },
        nodeColorValue(color: NodeAccent): string {
            const value = accentColor(color);

            if (value === undefined) {
                throw new TypeError(`nodeColorValue: ${String(color)} is no accent of Ruimte`);
            }

            return value;
        },
        useNodes(filter?: (node: NodeInfo) => boolean) {
            const sources = useNodeSources();
            const nodes = Object.keys(sources.canvas.nodes).map((id) => nodeInfoIn(sources, id));

            return filter === undefined ? nodes : nodes.filter(filter);
        },
        useViews() {
            return useDocument((state) => state.views).map((view) => ({ id: view.id, kind: view.kind, name: view.name ?? '' }));
        },
        useLocale() {
            const extensionNow = useExtension();
            const { i18n } = useTranslation();
            const words = use(wordsOf(extensionNow, i18n.language));

            return {
                language: i18n.language,
                format,
                t: (key: string, values?: Record<string, string | number>) => extensionWord(words, i18n.language, key, values)
            };
        },
        useEvent<Name extends keyof ClientEvents>(name: Name, listener: (event: ClientEvents[Name]) => void) {
            useEffect(() => onClientEvent(name, listener), [name, listener]);
        },
        // Stopped with the extension too, or one turned off or built again keeps listening.
        onEvent<Name extends keyof ClientEvents>(name: Name, listener: (event: ClientEvents[Name]) => void): () => void {
            return hold(onClientEvent(name, reported(`onEvent ${name}`, listener)));
        },
        useAgents() {
            hookPermission(useExtension(), 'useAgents');

            const nodes = useCanvas((state) => state.nodes);
            const sessions = useSessions((state) => state.byKey);
            const chats = useChats((state) => state.activityByKey);
            const endpointId = useEndpointId();

            return Object.values(nodes)
                .filter((node) => node.kind === 'chat' || node.kind === 'terminal')
                .map((node) => ({
                    id: node.id,
                    title: node.title,
                    status: extensionAgentStatus(nodeStatus(node, sessions, chats, endpointId), nodeWaitAsk(node, sessions, chats, endpointId) !== null)
                }));
        },
        storage: {
            get<Value extends PublicClient.Json>(key: string): Value | undefined {
                return readExtensionStorage(computerKey(key)) as Value | undefined;
            },
            set: (key: string, value: PublicClient.Json) =>
                attempt('storage.set', () => {
                    if (!writeExtensionStorage(computerKey(key), value)) {
                        throw new Refused('limit', `storage ${key}: this computer refused to keep it`);
                    }
                }),
            delete: (key: string) => attempt('storage.delete', () => removeExtensionStorage(computerKey(key))),
            watch(key: string, listener: () => void): () => void {
                return hold(watchExtensionStorage(computerKey(key), whileLive(listener)));
            }
        },
        useAgent(target: { id: string }) {
            hookPermission(useExtension(), 'useAgent');

            return useAgentOf(target.id);
        },
        useSubagents(chat: { id: string }) {
            hookPermission(useExtension(), 'useSubagents');

            return useSubagentsOf(chat.id);
        },
        // A chat scope is named after its machine, so this reads the machine in front from anywhere, inside a chat or not.
        useProviders() {
            const endpointId = useEndpointId();
            const providers = useProvidersStore((state) => state.byScope[endpointId]?.providers);

            return (providers ?? []).map((provider) => ({ id: provider.kind, name: provider.name }));
        },
        host: {
            async busy<Value>(
                work: { title: string; nodes?: { id: string }[]; toast?: boolean },
                run: (signal: AbortSignal, toast?: PublicClient.BusyToast) => Value | Promise<Value>
            ) {
                assertLive();

                const tracked = { actionId: null, title: work.title, nodeIds: (work.nodes ?? []).map((node) => node.id) };

                if (work.toast !== true) {
                    return trackRun(tracked, (signal) => run(signal));
                }

                const toast = openBusyToast(work.title);
                busyToasts.set(toast.handle, toast);
                const close = hold(toast.close);

                try {
                    return await trackRun(tracked, (signal) => run(signal, toast.handle));
                } finally {
                    close();
                }
            },
            notify: whileLive((text: string, options?: { tone?: 'neutral' | 'error'; action?: { title: string; run: () => void } }) => {
                useToasts.getState().show({
                    kind: options?.tone === 'error' ? 'error' : 'success',
                    title: text,
                    ...(options?.action === undefined ? {} : { action: { label: options.action.title, run: options.action.run } })
                });
            }),
            pickFolder: (initial?: string) => (live() ? (desktop()?.pickFolder?.(initial) ?? Promise.resolve(null)) : Promise.resolve(null)),
            saveFile: (file: { name: string; bytes: Uint8Array; mime: string; announce?: PublicClient.BusyToast }) => {
                assertShape(saveFileProblem(file, (toast) => busyToasts.has(toast as PublicClient.BusyToast)));

                const toast = file.announce === undefined ? undefined : busyToasts.get(file.announce);

                return settle('host.saveFile', async () => {
                    const path = await savedFile(file, assertLive);

                    if (path !== null) {
                        toast?.saved(path);
                    }

                    return path;
                });
            },
            pickFile: (options?: { extensions?: string[] }) => {
                assertShape(pickFileProblem(options));

                return settle('host.pickFile', () => pickedFile(options?.extensions ?? []));
            },
            ...exportCalls((ids = []) => places.holding(ids)),
            openSettings: whileLive(() => {
                const own = useContributions.getState().settingsSections.some((section) => section.id === id);

                useUi.getState().setSettings({ open: true, section: own ? id : 'extensions' });
            }),
            confirm: async ({ title, body, danger }: { title: string; body: string; danger?: boolean }) =>
                (await ask({ title, body, ...(danger === undefined ? {} : { danger }) })) !== null,
            prompt: ({ title, placeholder, initial }: { title: string; placeholder?: string; initial?: string }) =>
                ask({ title, field: { ...(placeholder === undefined ? {} : { placeholder }), ...(initial === undefined ? {} : { initial }) } }),
            async pick<Item>({ title, items, label }: { title: string; items: readonly Item[]; label: (item: Item) => string }) {
                const answer = await ask({ title, choices: items.map(label) });

                return answer === null ? null : (items[Number(answer)] ?? null);
            },
            openUrl: whileLive((url: string) => {
                window.open(url, '_blank', 'noopener');
            }),
            copy: ((content: unknown) => {
                if (typeof content !== 'object' || content === null) {
                    copyPlainText(content as string);

                    return;
                }

                assertShape(copyContentProblem(content));

                return settle('host.copy', () => copiedContent(content as PublicClient.ClipboardContent));
            }) as PublicHost['copy']
        }
    };
    /* Every call that works in one project, which `callIn` finds from the nodes and views a call names. */
    const projectApi = (callIn: CallIn) => ({
        files: {
            readText: (path: string) =>
                settle('files.readText', async () => {
                    const scope = callScope(callIn());
                    const read = readInProject(scope, path);

                    assertBoundedFiles(scope.link);

                    const answer = await scope.link.request('fs.read', read);

                    if (answer.kind !== 'text') {
                        throw new Refused('refused', `${path} is not a text file`);
                    }

                    return answer.text;
                }),
            write: (path: string, text: string) =>
                settle('files.write', async () => {
                    const scope = callScope(callIn());
                    const full = inProject(scope, path);
                    const within = projectFolder(scope);

                    assertBoundedFiles(scope.link);

                    const existing = await orNull('fs.read', scope.link.request('fs.read', { path: full, within }));

                    // The path and mtime are of the first machine's file; written on another, they could overwrite a file there.
                    stillOn(scope)();

                    if (existing?.kind !== 'text') {
                        await scope.link.request('fs.create', { path: full, kind: 'file', text, within });
                    } else {
                        await scope.link.request('fs.write', { path: full, text, expectedMtime: existing.mtime, within });
                    }
                }),
            readBytes: (path: string) =>
                settle('files.readBytes', async () => {
                    const scope = callScope(callIn());
                    const read = readInProject(scope, path);

                    assertAnswers(scope.link, 'fs.readBytes');

                    try {
                        // Every piece goes to the machine the call began on, and a window that moved meanwhile ends it.
                        return await readWholeFile(scope.link, read, stillOn(scope));
                    } catch (e) {
                        throw overLimit(e);
                    }
                }),
            writeBytes: (path: string, bytes: Uint8Array, options?: { replace?: boolean }) => {
                assertShape(writeBytesProblem(bytes, options));

                // Taken now, so what the extension changes in its array while the pieces go is not what lands. An array over
                // the limit is never copied, so handing over a gigabyte by mistake costs the window nothing.
                const held = bytes.byteLength > EXTENSION_FILE_MAX_BYTES ? null : bytes.slice();

                return settle('files.writeBytes', async () => {
                    const scope = callScope(callIn());
                    const full = inProject(scope, path);
                    const within = projectFolder(scope);

                    if (held === null) {
                        throw new Refused('limit', fileTooLargeMessage(path));
                    }

                    assertAnswers(scope.link, 'fs.writeBytesStart');

                    const between = stillOn(scope);

                    return byteUploads.run(async () => {
                        // A window that moved, or a load that went, while this waited its turn starts nothing.
                        between();

                        try {
                            const { uploadId } = await scope.link.request('fs.writeBytesStart', {
                                path: full,
                                within,
                                size: held.byteLength,
                                ...(options?.replace === true ? { replace: true } : {})
                            });

                            await uploadPieces(scope.link, uploadId, held, between);

                            try {
                                between();
                            } catch (e) {
                                void fireAndForget('fs.writeAbort', scope.link.request('fs.writeAbort', { uploadId }));
                                throw e;
                            }

                            await scope.link.request('fs.writeCommit', { uploadId });
                        } catch (e) {
                            throw overLimit(e);
                        }
                    });
                });
            },
            list: (folder: string) =>
                settle('files.list', async () => {
                    const scope = callScope(callIn());
                    const list = readInProject(scope, folder);

                    assertBoundedFiles(scope.link);

                    const { entries } = await scope.link.request('fs.list', list);

                    return entries.map((entry) => ({ path: entry.path, name: entry.name, kind: entry.kind }));
                }),
            watch: (path: string, listener: () => void) =>
                attempt('files.watch', () => {
                    const scope = callScope(callIn());
                    const full = inProject(scope, path);
                    // On the machine that holds the watch, so a path of the same name on another never wakes it.
                    const stopListening = scope.link.on('fs.changed', ({ root, changedPaths }) => {
                        // A watcher above it that could not name every change may have changed it too.
                        const unnamed = changedPaths === undefined && isPathBelow(root, full);

                        if (root === full || unnamed || changedPaths?.some((changed) => changed === full || isPathBelow(full, changed))) {
                            listener();
                        }
                    });
                    // Counted with every other reader of the folder, so letting go of it leaves the files panel's watch alone.
                    const held = folderWatches.watch(scope.endpointId, full, listener);

                    return hold(() => {
                        stopListening();
                        held.release();
                    });
                }),
            open: quietly('files.open', (path: string) => {
                const { place, folder, endpointId } = callScope(callIn());

                void openFileLink(folder, { path, directory: false }, place, endpointId);
            })
        },
        git: {
            status: (options?: { repository?: string }) =>
                settle('git.status', async () => {
                    const scope = callScope(callIn());
                    const status = await scope.link.request('git.status', { cwd: inProject(scope, options?.repository ?? '.') });

                    return {
                        repository: status.repo,
                        root: status.root,
                        branch: status.branch,
                        upstream: status.upstream,
                        ahead: status.ahead,
                        behind: status.behind,
                        files: status.files.map((file) => ({
                            path: file.path,
                            state: file.state,
                            status: file.status,
                            added: file.added,
                            deleted: file.deleted,
                            binary: file.binary
                        })),
                        truncated: status.truncated
                    };
                }),
            diff: (options: { path: string; repository?: string; staged?: boolean }) =>
                settle('git.diff', async () => {
                    const scope = callScope(callIn());
                    const diff = await scope.link.request('git.diff', {
                        cwd: inProject(scope, options.repository ?? '.'),
                        scope: 'worktree',
                        path: options.path,
                        omitNewText: true,
                        ...(options.staged === undefined ? {} : { staged: options.staged })
                    });

                    return { path: diff.path, diff: diff.diff, added: diff.added, deleted: diff.deleted, binary: diff.binary, kind: diff.kind ?? null };
                }),
            log: (options?: { repository?: string; limit?: number }) =>
                settle('git.log', async () => {
                    const scope = callScope(callIn());
                    const { commits } = await scope.link.request('git.log', { cwd: inProject(scope, options?.repository ?? '.'), limit: options?.limit ?? 30 });

                    // Git writes an author date in seconds; everything else an extension reads is in milliseconds.
                    return commits.map((commit) => ({
                        hash: commit.hash,
                        shortHash: commit.shortHash,
                        subject: commit.subject,
                        author: commit.author,
                        at: commit.at * 1000,
                        refs: commit.refs
                    }));
                })
        },
        launches: machineActions(callIn, ['launch.list', 'launch.read', 'launch.start', 'launch.restart', 'launch.stop']),
        routines: machineActions(callIn, ['routine.list', 'routine.run', 'routine.pause', 'routine.resume']),
        artifacts: machineActions(callIn, ['artifact.list', 'artifact.read', 'artifact.publish']),
        browser: machineActions(callIn, ['browser.inspect', 'browser.navigate', 'browser.back', 'browser.forward', 'browser.reload', 'browser.screenshot']),
        devices: machineActions(callIn, ['device.list', 'device.inspect', 'device.screenshot', 'device.tap', 'device.launch']),
        terminals: {
            read: (terminal: { id: string }) =>
                settle('terminals.read', () => {
                    return readNodeText(callScope(callIn([terminal.id])), terminal.id, 'terminal');
                }),
            // Opens a shell and types nothing: only a person types in a terminal.
            open: (options?: { title?: string; cwd?: string; near?: { id: string }[] }) =>
                attempt('terminals.open', () => {
                    const { canvas, at } = spotFor(callIn, options?.near);

                    return createdNode(
                        canvas.addNode('terminal', at, {
                            ...(options?.title === undefined ? {} : { title: options.title }),
                            ...(options?.cwd === undefined ? {} : { cwd: options.cwd })
                        })
                    );
                })
        },
        database: {
            connections: () =>
                settle('database.connections', async () => {
                    const scope = callScope(callIn());

                    // The list this window keeps is of the project in front alone.
                    assertInFront(scope.place);

                    const connections = await databaseConnections.ready();

                    assertInFront(scope.place);
                    stillOn(scope)();

                    // `ready` answers null for the Chats project too, which has no connections to read.
                    if (connections === null && databaseConnections.store.getState().status === 'failed') {
                        throw new Refused('unavailable', 'The database connections could not be read');
                    }

                    return (connections ?? []).map(({ id: connectionId, name }) => ({ id: connectionId, name }));
                }),
            query: (connection: string, sql: string) =>
                settle('database.query', async () => {
                    const scope = callScope(callIn());
                    const { columns, rows, hasMore } = await extensionRequest(scope.link, 'extension.databaseQuery', {
                        projectId: openProjectId(scope),
                        connection,
                        sql
                    });

                    // The machine sends the cells as its databases read them; the wire only leaves them open for a newer kind.
                    return { columns, rows: rows as ExtensionDatabaseValue[][], hasMore };
                })
        },
        chats: {
            list: () =>
                settle('chats.list', async () => {
                    const { chats } = await machineTransport(currentEndpointId()).request('chat.list', { omitCommands: true });

                    return chats.filter((chat) => chat.hidden !== true).map(extensionChatOf);
                }),
            read: (chatId: string) =>
                settle('chats.read', () => {
                    return readChatText(callScope(callIn([chatId])), chatId);
                }),
            send: (chatId: string, text: string) =>
                settle('chats.send', async () => {
                    await machineTransport(currentEndpointId()).request('chat.send', { chatId, text });
                })
        },
        views: {
            open: quietly('views.open', (view: { id: string }) => {
                callIn([view.id]).document.getState().setActiveView(view.id);
            }),
            focus: quietly('views.focus', (view: { id: string }) => focusView(view.id, callIn([view.id]).document)),
            createCanvas: (name: string) =>
                attempt('views.createCanvas', () => {
                    const scope = callScope(callIn());

                    openProjectId(scope);

                    return { id: scope.place.document.getState().addCanvasView(name) };
                }),
            rename: (view: { id: string }, name: string) =>
                attempt('views.rename', () => {
                    const document = callIn([view.id]).document.getState();

                    if (!document.views.some((each) => each.id === view.id)) {
                        throw new Refused('not-found', `No view ${view.id} in this project`);
                    }

                    document.renameView(view.id, name);
                })
        },
        context: {
            read: (of: { nodes?: { id: string }[]; view?: { id: string } }) =>
                settle('context.read', async () => {
                    const scope = callScope(callIn(namedBy(of)));
                    const { sources } = await extensionRequest(scope.link, 'extension.contextRead', {
                        projectId: openProjectId(scope),
                        ...(of.nodes === undefined ? {} : { nodeIds: of.nodes.map((node) => node.id) }),
                        ...(of.view === undefined ? {} : { viewId: of.view.id })
                    });

                    return sources;
                })
        },
        agents: {
            run: (options: { prompt: string; context?: string[]; provider?: string }) =>
                settle('agents.run', async () => {
                    const scope = callScope(callIn());
                    const { text } = await extensionRequest(scope.link, 'extension.agentRun', {
                        prompt: [options.prompt, ...(options.context ?? [])].join('\n\n'),
                        ...(options.provider === undefined ? {} : { provider: options.provider }),
                        projectId: openProjectId(scope)
                    });

                    return { text };
                }),
            // Each piece is a Result, so a run that fails ends with its reason rather than a throw out of the loop.
            async *stream(options: {
                prompt: string;
                context?: string[];
                provider?: string;
                signal?: AbortSignal;
            }): AsyncGenerator<ExtensionResult<{ text: string }>> {
                // The run, its chunks and its stop stay on the machine and project it began in, whatever the window shows next.
                const ready = attempt('agents.stream', () => {
                    const { link, projectId } = callScope(callIn());

                    return { link, projectId: openProjectId({ projectId }) };
                });

                if (!ready.ok) {
                    yield ready;

                    return;
                }

                // Aborted before it began: no abort event comes any more, so the run would start and never be stopped.
                if (options.signal?.aborted === true) {
                    return;
                }

                const { link, projectId } = ready.value;
                const runId = crypto.randomUUID();
                const pieces: string[] = [];
                let wake = (): void => undefined;
                let done = false;
                const stop = link.on('extension.agentChunk', (chunk) => {
                    if (chunk.runId === runId) {
                        pieces.push(chunk.text);
                        wake();
                    }
                });
                const finished = settle('agents.stream', () =>
                    extensionRequest(link, 'extension.agentStream', {
                        runId,
                        prompt: [options.prompt, ...(options.context ?? [])].join('\n\n'),
                        ...(options.provider === undefined ? {} : { provider: options.provider }),
                        projectId
                    })
                ).finally(() => {
                    done = true;
                    wake();
                });

                let stopped = false;
                const stopRun = (): void => void fireAndForget('extensionRequest', extensionRequest(link, 'extension.agentStop', { runId }));
                // A run stopped says no more, also of a piece the machine sent before it heard so.
                const abort = (): void => {
                    stopped = true;
                    stopRun();
                    wake();
                };

                options.signal?.addEventListener('abort', abort);
                // A load taken down stops reading, and the run behind it stops with the loop.
                const letGo = hold(() => wake());

                try {
                    while ((!done || pieces.length > 0) && live() && !stopped) {
                        const text = pieces.shift();

                        if (text !== undefined) {
                            yield { ok: true, value: { text } };
                        } else if (!done) {
                            await new Promise<void>((resolve) => {
                                wake = resolve;
                            });
                        }
                    }

                    if (!live() || stopped) {
                        return;
                    }

                    const outcome = await finished;

                    if (!outcome.ok) {
                        yield outcome;
                    }
                } finally {
                    stop();
                    letGo();
                    options.signal?.removeEventListener('abort', abort);

                    // A loop that broke off leaves no one to read the rest, so the process stops with it.
                    if (!done && !stopped) {
                        stopRun();
                    }
                }
            },
            // A chat a person can see, follow and stop: on a canvas of the project, or a view of its own with none in front.
            start: (options: {
                prompt?: string;
                provider?: string;
                title?: string;
                mode?: RuntimeMode;
                near?: { id: string }[];
                folder?: string;
                hidden?: boolean;
            }) =>
                settle('agents.start', async () => {
                    const near = options.near ?? [];
                    const scope = callScope(callIn(near.map((node) => node.id)));
                    // A chat in another project's folder is a view of that project, and one the extension draws stands on no canvas.
                    const viewId = options.folder === undefined && options.hidden !== true ? canvasForAgent(scope.place, near) : null;
                    const beside = near[0]?.id;
                    const { nodeId } = await extensionRequest(scope.link, 'extension.agentStart', {
                        id,
                        projectId: openProjectId(scope),
                        ...(viewId === null ? {} : { viewId }),
                        ...(viewId !== null && beside !== undefined ? { beside } : {}),
                        ...(options.provider === undefined ? {} : { provider: options.provider }),
                        ...(options.title === undefined ? {} : { title: options.title }),
                        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
                        // Without a mode of the extension's own, the chat starts in the one the person picked for new chats, as a chat they open does.
                        mode: options.mode ?? readChatPreferences().runtimeMode,
                        ...(options.folder === undefined ? {} : { folder: options.folder }),
                        ...(options.hidden === true ? { hidden: true } : {})
                    });

                    return { id: nodeId };
                }),
            // Stopped with the extension too, so a chat of one turned off opens as a view of its own again.
            onShow(listener: (chat: { id: string }) => void): () => void {
                return hold(
                    onDrawnChatShow(
                        id,
                        reported('agents.onShow', (chatId: string) => listener({ id: chatId }))
                    )
                );
            }
        },
        canvas: {
            createNote: (note: { title?: string; text: string; near?: { id: string }[]; color?: NodeAccent }) =>
                attempt('canvas.createNote', () => {
                    const { canvas, at } = spotFor(callIn, note.near);
                    const created = createdNode(canvas.addNode('note', at, note.title === undefined ? {} : { title: note.title }));

                    canvas.updateNode(created.id, { body: note.text });

                    if (note.color !== undefined) {
                        canvas.setNodeColor(created.id, note.color);
                    }

                    return created;
                }),
            createFile: (path: string, options?: { near?: { id: string }[] }) =>
                attempt('canvas.createFile', () => {
                    const { canvas, at } = spotFor(callIn, options?.near);

                    return createdNode(canvas.addNode('file', at, { path }));
                }),
            createBrowser: (url: string, options?: { near?: { id: string }[] }) =>
                attempt('canvas.createBrowser', () => {
                    const { canvas, at } = spotFor(callIn, options?.near);

                    return createdNode(canvas.addNode('browser', at, { url }));
                }),
            createNode: <Data,>(type: string, options?: { data?: Data; title?: string; near?: { id: string }[] }) => {
                const contribution = useContributions.getState().extensionNodes.find((node) => node.id === `${id}/${type}`);

                // A type the extension never defined is its own mistake, as a wrong argument is.
                if (contribution === undefined) {
                    throw new TypeError(`${extension.manifest.name} has no node ${type}`);
                }

                return attempt('canvas.createNode', () => {
                    const { canvas, at } = spotFor(callIn, options?.near);

                    return createdNode(
                        canvas.addExtensionNode(
                            id,
                            type,
                            options?.title ?? contribution.title,
                            contribution.size,
                            options?.data ?? contribution.initialData,
                            contribution.dataVersion,
                            options?.near === undefined ? undefined : at
                        )
                    );
                });
            },
            update: (node: { id: string }, patch: { title?: string; x?: number; y?: number; width?: number; height?: number }) =>
                attempt('canvas.update', () => {
                    const store = nodeStore(callIn([node.id]), node);
                    const current = store.nodes[node.id];

                    // A node of an extension is kept as `unknown`, which `renameNode` leaves alone; its title lives in `raw`.
                    if (patch.title !== undefined && current.kind === 'unknown') {
                        store.updateExtensionNode(node.id, { title: patch.title });
                    } else if (patch.title !== undefined) {
                        store.renameNode(node.id, patch.title);
                    }

                    store.resizeNode(node.id, { x: patch.x ?? current.x, y: patch.y ?? current.y, w: patch.width ?? current.w, h: patch.height ?? current.h });
                }),
            writeNote: (node: { id: string }, text: string) =>
                attempt('canvas.writeNote', () => {
                    nodeStore(callIn([node.id]), node).updateNode(node.id, { body: text });
                }),
            arrange: (nodes: { id: string }[], layout: 'row' | 'column' | 'grid') =>
                attempt('canvas.arrange', () => {
                    const store = canvasOfNamed(callIn(nodes.map((node) => node.id)), nodes);
                    const placed = nodes.flatMap((node) => {
                        const current = store.nodes[node.id];

                        return current === undefined ? [] : [current];
                    });
                    const first = placed[0]!;

                    const columns = layout === 'row' ? placed.length : layout === 'column' ? 1 : Math.ceil(Math.sqrt(placed.length));
                    const width = Math.max(...placed.map((node) => node.w));
                    const height = Math.max(...placed.map((node) => node.h));

                    placed.forEach((node, index) => {
                        store.resizeNode(node.id, {
                            x: first.x + (index % columns) * (width + ARRANGE_GAP),
                            y: first.y + Math.floor(index / columns) * (height + ARRANGE_GAP),
                            w: node.w,
                            h: node.h
                        });
                    });
                }),
            // A person confirms, as anywhere a node goes away.
            remove: (nodes: { id: string }[]) =>
                settle('canvas.remove', async () => {
                    const place = callIn(nodes.map((node) => node.id));
                    const store = canvasOfNamed(place, nodes);
                    const ids = nodes.map((node) => node.id).filter((nodeId) => store.nodes[nodeId] !== undefined);

                    const words = { count: ids.length, extension: extension.manifest.name };
                    const asked = await askHost({
                        title: i18next.t('shell:extensions.removeNodes.title', words),
                        body: i18next.t('shell:extensions.removeNodes.body', words),
                        danger: true
                    });

                    // A person who said yes to a load that went meanwhile removes nothing for it.
                    assertLive();

                    if (asked === null) {
                        throw new Refused('refused', 'The person kept them');
                    }

                    // On the canvas it asked about, which may have left the screen while the person read the question.
                    const kept = canvasOfNode(ids[0] ?? '', place)?.getState();

                    if (kept === undefined) {
                        throw new Refused('not-found', 'These nodes went while the person was asked');
                    }

                    kept.select(ids);
                    kept.deleteSelected();
                }),
            group: (nodes: { id: string }[]) =>
                attempt('canvas.group', () => {
                    const canvas = canvasHolding(callIn(nodes.map((node) => node.id)), nodes);
                    const groupId = canvas?.groupSelection(nodes.map((node) => node.id)) ?? null;

                    if (groupId === null) {
                        throw new Refused('refused', 'These nodes make no group on the canvas in front');
                    }

                    return { id: groupId };
                }),
            link: (from: { id: string }, to: { id: string }) =>
                attempt('canvas.link', () => {
                    const store = nodeStore(callIn([from.id]), from);

                    if (store.nodes[to.id] === undefined) {
                        throw new Refused('not-found', `No node ${to.id} on the canvas of ${from.id}`);
                    }

                    // A line that is there already is what was asked for.
                    if (store.addEdge(from.id, to.id) === null && !store.edges.some((edge) => edge.from === from.id && edge.to === to.id)) {
                        throw new Refused('refused', 'No line goes from a node to itself, or to or from a folded one');
                    }
                }),
            unlink: (from: { id: string }, to: { id: string }) =>
                attempt('canvas.unlink', () => {
                    const store = nodeStore(callIn([from.id]), from);
                    const edges = store.edges.filter((each) => (each.from === from.id && each.to === to.id) || (each.from === to.id && each.to === from.id));

                    if (edges.length > 0) {
                        store.removeEdges(edges.map((edge) => edge.id));
                    }
                }),
            select: quietly('canvas.select', (nodes: { id: string }[]) => {
                const ids = nodes.map((node) => node.id);

                const place = callIn(ids);

                (ids.length === 0 ? canvasInUse(place) : canvasOfNamed(place, nodes)).select(ids);
            }),
            reveal: quietly('canvas.reveal', (target: { id: string }) => {
                revealNode(target.id, callIn([target.id]));
            })
        }
    });

    return {
        ...windowApi,
        ...projectApi((ids = []) => places.holding(ids)),
        forProject(project: { id: string }): PublicClient.ProjectApi {
            const callIn: CallIn = () => {
                const place = namedPlace({ project });

                if (place === null) {
                    throw new ClosedProject('This names no project');
                }

                return place;
            };

            return { ...projectApi(callIn), host: exportCalls(callIn) };
        }
        // Held to the public types, so a change to one side breaks the check rather than an extension.
    } satisfies typeof PublicClient;
}
