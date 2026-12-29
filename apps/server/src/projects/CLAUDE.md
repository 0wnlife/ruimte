# Project, drawing and diagram files

The root `CLAUDE.md` names the invariants; this file holds how the two files keep them.

## The two files

- The private file (`.ruimte/private/project.json`) holds the monotonic `rev`, the sidebar order over both files, and per shared node the fields that cannot travel: `resume`, `runtimeMode`, `worktree`, any absolute path, and a name a session gave (the shared file carries the name of the kind). The daemon writes the `.gitignore` beside it once.
- The shared file is written only when its text changes, so moving a private node leaves `git status` alone.
- Schemas parse loose and the types stay the known fields (`keepingUnknown`, `packages/contracts/src/project.ts`). A duplicate copies unknown keys, and a node becoming a view (and back) carries them, so a later field must stay correct when an older Ruimte copies it along.
- A new kind is only safe to write once the previous release already kept unknown kinds. A new field is written only from the release after the first one that keeps it.
- A new stored field goes at the end of its schema. An older release writes the shared file in the key order it read, so the same order keeps a private change out of `git status`.
- A loose `.pick()` of a node goes through `pickKeepingUnknown`, which drops the keys it did not pick, since loose would keep them unchecked.
- A field that is one person's on a shared view lives in the overlay and is named in the private file's `overlayFields`. A Ruimte that does not know it keeps it in the overlay and never reads it from the shared file. `overlayFields` acts only on keys this version does not know, so a newer release cannot turn off a field an older one depends on. `mergeFiles` returns them, `OpenProject` remembers them, and every write passes them to `splitContent`, so a save, a verb and an outside edit all keep them out of the shared file.
- A drawing or diagram file follows its view between `.ruimte/<kind>s/` and `.ruimte/private/<kind>s/`, so a private drawing never sits in git.
- A view's image (`iconImage`) is a blob named by its SHA-256 digest in `.ruimte/view-icons/` or `.ruimte/private/view-icons/`, on the side of its view (`view-icons.ts`), and only under the seven extensions the daemon writes. Nothing is read, written, stamped or removed there unless every folder from the project folder down is a plain folder, with no symlink, not even one between the two sides.
    - Every daemon write puts a blob on its view's side before the document names it there, and takes back what it put there when the write fails. A private blob reaches the shared folder only for a view that write shares or for a person's undo of that view's image; opening a project, an outside change or a save that only names another image never copies one.
    - The shared folder keeps only what a shared view wears: a blob it no longer names moves to the private folder at once. A private blob goes at once only when the last view that wore it moved to the shared side; any other waits, stamped now, and is swept on open or close after seven days, so an undo still finds it. A document that was missing or set aside sweeps nothing.
    - The icon route and `bytes.read` serve a blob only when its bytes hash to the digest asked for. A file put there by hand is not picked up: only a document names a view's image.
- A project file whose `version` is newer than this build is refused (`project-too-new`) and left untouched, never set aside as `.corrupt`. The same holds for a drawing and a diagram.

## Holding and closing

- A client with `project.watch` on also hears `project.listChanged` when the shared or the private file of a project no client holds changes from outside, or a file its icon is derived from (`isIconInput`, after which the identity cache lets go of the folder) (`project-folder-watch.ts`, watching the registry's folders only while a client watches, through `watchFolderChain`, which watches a `.ruimte`, private or icon folder again once it is made or made anew, and a project folder that was missing once the registry changes); a machine from before that is read every 15 s by the sidebar.
- Clients with a project open hold it (`ProjectHolds`) while their socket lives. Only they hear `project.changed`; every other client hears `project.summary` with its sidebar rows (`announceChange`). `closedAt` in the registry is the machine's own fact, and the sidebar an agent reads filters on it.
- Closing (`ProjectStore.closeProject`) ends the sessions the document holds, read off the index, so a project nobody has on screen closes the same way.

## Chats outside a project

- A chat outside any project is a chat view in the machine's Chats project at `$RUIMTE_HOME/scratch`, in a folder of its own that no screen shows (`scratch-project.ts`, `scratch` on a summary, `apps/client/src/project/new-chat.ts`). It leaves only through `chat.move` (`apps/server/src/chat/CLAUDE.md`).

## Nodes on another machine

- Which node runs on another machine lives in `RemoteStore` under `$RUIMTE_HOME/remote`, never in a project file. `ProjectStore` lays it over a document as `machine` only on the way out (open, `project.changed`); the index and every verb see none. A save that names none keeps the binding, a node leaving the document takes it along, and a verb's change keeps the store's machines and drops any other.
- A canvas kept for another machine's nodes is `hidden` the same way. `splitContent` and `mergeFiles` drop it from both files, and a save that shares one is refused (`hidden-view-shared`). A hidden chat view is stored.
- A save binds a node to another machine only for a terminal, chat or device node that started nothing here (no live session, chat record or lineage), never to this machine's own id, and never to another machine than the one it is bound to (`remote-node-invalid`).

## Nodes that run in another project

- Which node of a canvas runs in another project of this machine lives in `PlacedStore` under `$RUIMTE_HOME/placed/<projectId>.json`, never in a project file (`placed-store.ts`, on the model of `RemoteStore`). `ProjectStore` lays it over a document as `runsIn: { projectId, name, folder }` only on the way out, with the name and folder the registry holds; the index, every verb and both files see none (`withoutPlacements`, `withoutMachine` in `project-split.ts`). A save that names none keeps the binding, `runsIn: null` takes it back, a node leaving the document takes it along, and a verb's `runsIn` is dropped.
- A save places a node only for a terminal or chat, never together with `machine`, never in its own project, the Chats project or one the registry does not know, and only changes or takes back a binding of a node that started nothing, or whose live session or chat already works inside the folder it is placed in (the client starts the node before its first save lands) (`placed-node-invalid`). Such a node stays a node on a canvas, like one on another machine.
- `ProjectMutation.bindProjects` is the daemon's own way to place a node it adds: a child that `agent_start`, `agent_team` or `agent_fork` opens from a placed node inherits the placement.
- `ProjectStore.placementOf` is where a start reads the project a node runs in; its folder is null for a project the registry no longer knows, which approves and starts nothing in the canvas project's folder instead.

## Projects that live in an environment

- A project is a folder on the machine or a folder inside an instance of an environment, never mounted. The instance is the registry entry's `location` (`$RUIMTE_HOME/projects.json`), never `project.json`; its `folder` is then the POSIX path inside. An entry is the project at a place only for the same instance and path (`entryAt`), so a path inside never matches a folder on the machine of the same name.
- Every read, write and watch of the project files goes through the project's `ProjectFs` (`project-disk.ts`): the machine's own disk keeps the calls it always made (durable `writeAtomic`, a busy-retrying rename), a project inside goes through its instance's file guest (`ProjectFsSource.fsAt`, from the environments). The rev discipline is the same on both: an atomic write is a temporary file and a rename through the port, and the pending-save intent of `project-write.ts` lives inside too.
- An instance that is not ready reaches nothing: the open, a read and a verb fail with `environment-not-ready` and the reason, and Ruimte never starts it. The list shows such a project unavailable without reaching inside, and every client hears its summary again when its instance turns ready or not (`onReadyChange`). No project keeps a file system: every operation asks for the one its instance has now, and an instance that turns ready has its open projects watched and read again and the others indexed (`readAgain`). An open asks the environments to `admit` the path first, so the guest's jail holds it.
- Inside, a project's icon is derived and served through its instance while that is ready (`project-identity.ts`, `iconImage`, `icon-route.ts`), with the size cap, magic bytes and SVG rules of the machine, cached apart from the same path on the machine. It has no split of a pre-split file through git on the machine. Its first open takes a name from `.idea/.name` inside, read through its `ProjectFs` (`readIdeaName`). The index marks it (`inside` of `ProjectIndex.set`), so `projectOfFolder` and `folders` never answer it for a folder on the machine with the same path. `heldFolders` (what a client's file requests on the machine may reach) leaves it out, since its path names a folder inside; whether a client holds a project is asked by its id (`holdsProject`).
