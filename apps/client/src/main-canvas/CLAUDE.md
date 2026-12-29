# Main canvases

A main canvas holds canvases and has no project; each canvas keeps the project attached to it. The machine stores which canvases stand together and where (`packages/contracts/src/main-canvas.ts`). This folder has its rules, its camera and its commands; `shell/MainCanvasPlane.tsx` draws it.

- What joining, leaving, moving and taking apart do is decided in `rules.ts`, which answers the changes of one save. Every change goes through the machine's `MainCanvasSaves` (`saves.ts`): one at a time, each on what the one before it left, and each a step for undo. So what a change depends on is read in the work given to `save`, never before it, and it names the main canvas the person acted on.
- Undo takes back only its own step, and the key only those of the main canvas on screen. When someone else changed one of its main canvases since, it says so and changes nothing (`history.ts`). A step the machine refuses for good is let go, and a toast undoes on the machine the step was made on, whichever is on screen by then.
- Its canvases may be of several projects, all on the machine that keeps the main canvas. The window has one project of its own; every other one is a guest with stores and a connection of its own (`workspace/guests.ts`), open for as long as a canvas of it stands on the main canvas on screen.
- At most one canvas has the focus, and its project is in front (`state/front.ts`). `useDocument`, `useProject`, `defaultCanvases` and every other reader that names no project follow the one in front. What is about the window or its grid reads `defaultDocumentStore` and `defaultProjectStore`, and what looks over everything on screen goes through `state/places.ts`.
- Two projects may each have a canvas `main`, so a canvas is named by its project and view (`CanvasRef`, `canvasKeyOf`), and a cell by `cellIdOf`.
- A project that is closed shows a card in place of its canvas, and opens only once the person presses it. A project that is in use on its machine opens by itself.
- The grid is always of the window's own project. A guest that opens a view, a file or another canvas so becomes the project of the window (`takeover.ts`).
- There is one camera (`camera.ts`), and every canvas on the main canvas looks through it, shifted by its place. Going to a node on a canvas so moves the whole main canvas.
- Whatever works on something on a canvas (going to a node, a file dropped on it, an action that adds to it) brings that canvas in front with `showInPlace`, which gives it the focus on the main canvas. Only picking the canvas itself opens it alone, and a view that takes the place of the main canvas hands back the way to it (`ShownInGrid`).
- The prompts of all its canvases stand in one stack, in an overlay box of the main canvas itself.
- Which main canvas takes a canvas is one rule for the menu, the palette and every drop (`canJoin` in `targets.ts`).
- A frame goes around what its canvas holds and grows with it (`frames.ts`), so its size is never stored.
- `sync.ts` holds what is on screen against the machine's list, and decides which project is in front. Which main canvas a project had open, and its camera, are this browser's (`shown.ts`).
- An auxiliary window shows no main canvas. A canvas that stands in one keeps its place here with the way to that window.
- In what a person reads, a canvas is removed from a main canvas and a main canvas is taken apart. Neither is ever called deleting, since every canvas stays.
