# Main canvases

A main canvas holds canvases and has no project; each canvas keeps the project attached to it. The machine stores which canvases stand together and where (`packages/contracts/src/main-canvas.ts`). This folder has its rules, its camera and its commands; `shell/MainCanvasPlane.tsx` draws it.

- What joining, leaving, moving and taking apart do is decided in `rules.ts`, which answers the changes of one save. Every change goes through the machine's `MainCanvasSaves` (`saves.ts`): one at a time, each on what the one before it left, and each a step for undo. So what a change depends on is read in the work given to `save`, never before it, and it names the main canvas the person acted on.
- Undo takes back only its own step, and the key only those of the main canvas on screen. When someone else changed one of its main canvases since, it says so and changes nothing (`history.ts`). A step the machine refuses for good is let go, and a toast undoes on the machine the step was made on, whichever is on screen by then.
- There is one camera (`camera.ts`), and every canvas on the main canvas looks through it, shifted by its place. Going to a node on a canvas so moves the whole main canvas.
- Whatever works on something on a canvas (going to a node, a file dropped on it, an action that adds to it) brings that canvas in front with `showInPlace`, which gives it the focus on the main canvas. Only picking the canvas itself opens it alone, and a view that takes the place of the main canvas hands back the way to it (`ShownInGrid`).
- The prompts of all its canvases stand in one stack, in an overlay box of the main canvas itself.
- Which main canvas takes a canvas is one rule for the menu, the palette and every drop (`takesCanvasesOf` in `targets.ts`): only one whose canvases all have the open project attached.
- A frame goes around what its canvas holds and grows with it (`frames.ts`), so its size is never stored.
- `sync.ts` holds what is on screen against the machine's list. Which main canvas a project had open, and its camera, are this browser's (`shown.ts`).
- An auxiliary window shows no main canvas. A canvas that stands in one keeps its place here with the way to that window.
- In what a person reads, a canvas is removed from a main canvas and a main canvas is taken apart. Neither is ever called deleting, since every canvas stays.
