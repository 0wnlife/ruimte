import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { settle } from '@adecore/editor-react/testing';
import { FakeEditorEngine } from '@adecore/editor/fake';
import type { WorkspaceEdit } from '@adecore/lsp';
import { mountDraftEditor } from '@/files/draft-editor';
import { TextDrafts, useTextDrafts, type DraftLink } from '@/state/text-drafts';
import { useToasts } from '@/state/toasts';
import { installWorkspaceRegistries } from '@/wiring/workspace-registries';
import { FakeLanguageTransport } from './fake-daemon';
import { draftFiles } from './project-files';
import { createEditorLanguage } from './ruimte-editor-language';
import { RuimteProject } from './ruimte-project';

// An editor is drawn only in a workspace, whose chunk installs this before it draws one (`App.tsx`).
installWorkspaceRegistries();

const GREETING = '/work/app/src/greeting.ts';
const MAIN = '/work/app/src/main.ts';
const greetingUri = `file://${GREETING}`;
const mainUri = `file://${MAIN}`;

function greetingText(name: string) {
    return `export function greet() {}\nexport function ${name}() {}\n`;
}

function mainText(name: string) {
    return `import { greet, ${name} } from './greeting';\ngreet();\n${name}();\n`;
}

/* The edit TypeScript answers a rename of `from` to `to` with: the declaration and the import and call of main.ts. */
function renameEdit(from: string, to: string): WorkspaceEdit {
    const word = (line: number, character: number) => ({
        range: { start: { line, character }, end: { line, character: character + from.length } },
        newText: to
    });
    return { changes: { [greetingUri]: [word(1, 16)], [mainUri]: [word(0, 16), word(2, 0)] } };
}

/* A machine with the two files on disk, whose `fs.read` and `fs.write` the drafts and the edit go through. */
function setup() {
    const disk = new Map([
        [GREETING, { text: greetingText('greetAll'), mtime: 1 }],
        [MAIN, { text: mainText('greetAll'), mtime: 1 }]
    ]);
    let clock = 1;
    const written: [string, string | null][] = [];
    const link: DraftLink = {
        read: async (path) => ({ kind: 'text', path, ...disk.get(path)! }) as never,
        write: async (path, text, _expectedMtime, editOf) => {
            written.push([path, editOf]);
            clock += 1;
            disk.set(path, { text, mtime: clock });
            return { mtime: clock } as never;
        },
        projectOpen: async () => undefined
    };
    const drafts = new TextDrafts(() => link);
    const transport = new FakeLanguageTransport();
    transport.answers.set('fs.read', ((payload: { path: string }) => ({ kind: 'text', path: payload.path, ...disk.get(payload.path)! })) as never);
    const project = new RuimteProject(transport, 'p1', '/work/app', draftFiles('local', transport, 'p1', drafts));
    return { disk, drafts, transport, project, written };
}

beforeEach(() => {
    useToasts.setState({ toasts: [] });
    useTextDrafts.setState({ rows: {} });
});

afterEach(() => {
    useTextDrafts.setState({ rows: {} });
});

describe('a rename that changes a file no editor holds', () => {
    test('lets the servers read the unsaved text of that file, and a rename back leaves both files as they were', async () => {
        const { disk, drafts, transport, project } = setup();
        const editor = new FakeEditorEngine().mount({} as HTMLElement, { text: greetingText('greetAll'), theme: 'light' });
        const language = createEditorLanguage(project, editor, greetingUri, 'typescript');
        await language.document.ready;

        expect(await project.language.applyWorkspaceEdit(renameEdit('greetAll', 'greetEveryone'))).toEqual({ applied: true });
        await settle();
        expect(drafts.draft('local', MAIN)?.text).toBe(mainText('greetEveryone'));
        expect(transport.documents.get('src/main.ts')?.text).toBe(mainText('greetEveryone'));
        expect(useToasts.getState().toasts).toHaveLength(1);

        expect(await project.language.applyWorkspaceEdit(renameEdit('greetEveryone', 'greetAll'))).toEqual({ applied: true });
        await settle();
        expect(editor.getText()).toBe(greetingText('greetAll'));
        expect(drafts.isUnsaved('local', MAIN)).toBe(false);
        expect(disk.get(MAIN)!.text).toBe(mainText('greetAll'));
        expect(transport.documents.has('src/main.ts')).toBe(false);
        expect(useToasts.getState().toasts).toEqual([]);

        language.dispose();
        project.dispose();
    });

    test("reaches a server of a person's own, once the machine says which files it serves", async () => {
        const { drafts, transport, project } = setup();
        drafts.stage('local', '/work/app/flake.nix', { text: 'old', mtime: 1 }, 'new');
        await settle();
        expect(transport.documents.has('flake.nix')).toBe(false);

        transport.answers.set('language.status', () => ({
            servers: [{ server: 'custom-nix', title: 'Nix', state: 'running', documents: 0, languages: ['nix'], patterns: ['*.nix'] }]
        }));
        await project.status.refresh();
        await settle();
        expect(transport.documents.get('flake.nix')).toMatchObject({ text: 'new' });
        project.dispose();
    });

    test('goes away from the toast once Save all wrote it, and the servers read it from disk again', async () => {
        const { disk, transport, project } = setup();
        const editor = new FakeEditorEngine().mount({} as HTMLElement, { text: greetingText('greetAll'), theme: 'light' });
        const language = createEditorLanguage(project, editor, greetingUri, 'typescript');
        await language.document.ready;

        await project.language.applyWorkspaceEdit(renameEdit('greetAll', 'greetEveryone'));
        await settle();
        useToasts.getState().toasts[0]!.action!.run();
        await settle();

        expect(disk.get(MAIN)!.text).toBe(mainText('greetEveryone'));
        expect(useToasts.getState().toasts).toEqual([]);
        expect(transport.documents.has('src/main.ts')).toBe(false);

        language.dispose();
        project.dispose();
    });

    test('is saved as the edit of that server, in the file no editor holds and in the open one, and typing after it as the own text', async () => {
        const { drafts, project, written } = setup();
        // The surface that draws the file.
        drafts.hold('local', GREETING);
        const { editor, unmount } = mountDraftEditor(
            new FakeEditorEngine(),
            {} as HTMLElement,
            drafts,
            { endpointId: 'local', path: GREETING, disk: { text: greetingText('greetAll'), mtime: 1 } },
            { theme: 'light' }
        );
        const language = createEditorLanguage(project, editor, greetingUri, 'typescript');
        await language.document.ready;

        await project.language.applyWorkspaceEdit(renameEdit('greetAll', 'greetEveryone'));
        expect(await drafts.save('local', GREETING)).toBe(true);
        expect(await drafts.save('local', MAIN)).toBe(true);
        expect(written).toEqual([
            [GREETING, 'p1'],
            [MAIN, 'p1']
        ]);

        drafts.edit('local', GREETING, 'typed\n');
        expect(await drafts.save('local', GREETING)).toBe(true);
        expect(written.at(-1)).toEqual([GREETING, null]);

        // An edit that does not fit changes nothing, so the typing stays the person's.
        drafts.edit('local', GREETING, 'typed on\n');
        expect(await project.language.applyWorkspaceEdit(renameEdit('greetAll', 'greetEveryone'))).toMatchObject({ applied: false });
        expect(await drafts.save('local', GREETING)).toBe(true);
        expect(written.at(-1)).toEqual([GREETING, null]);

        language.dispose();
        unmount();
        project.dispose();
    });

    test('goes away from the toast when the file is saved some other way', async () => {
        const { drafts, project } = setup();
        await project.language.applyWorkspaceEdit(renameEdit('greetAll', 'greetEveryone'));
        await settle();
        expect(useToasts.getState().toasts).toHaveLength(1);

        await drafts.save('local', MAIN);
        await drafts.save('local', GREETING);
        expect(useToasts.getState().toasts).toEqual([]);
        project.dispose();
    });
});
