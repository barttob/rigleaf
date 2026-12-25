# Rigleaf

Rigleaf implements **roadmap steps 01–21**, from the deformation proof and SVG editor through local project recovery, runtime asset compilation, and standalone Canvas 2D playback. The typed player package includes an optional React wrapper. Steps 17–19 cover SVG baking, editor export controls and adaptive sampling; step 20 records cross-engine compatibility and fidelity; step 21 adds measured performance budgets, schemas, demo assets and the release acceptance run. Later additions are two-bone IK, point editing, shape keys, color and draw-order channels, state machines, components, and the AI assistant.

## Setup and checks

Use Node.js 24.x and npm. Dependencies are locked in `package-lock.json`. Earcut (ISC) triangulates polygons; Clipper (Boost Software License 1.0) unions vector stroke outlines. The editor bundles the Inter variable font (OFL 1.1) in `editor/fonts/`. esbuild (MIT), Playwright (Apache-2.0), and Clipper typings are development-only tools.

```sh
npm ci
npx playwright install chromium firefox webkit
npm run check
```

`npm run typecheck` checks strict TypeScript without emitting files. `npm test` covers math, geometry, SVG serialization/import, artwork/history, rig authoring, rigid/weighted binding, manual weight correction, clip/timeline models, project validation/roundtrips, and autosave ordering/failures. It also covers IK, shape keys, state machines, components, rig guides, the runtime asset, baking, schemas and AI recipes and changes. `npm run test:browser` covers proof, importer, workspace, artwork edits, rigs, both binding modes, weight correction, timeline authoring, project download/open, and real IndexedDB recovery/failure behavior. It also covers export, the player, baking, the assistant, compatibility, release acceptance and performance. `npm run test:import` checks types/import behavior; `npm run test:editor` checks types and affected math/model/editor browser workflows. `npm run check` runs all checks. `npm run package:player` builds the player package. No lint command is configured.

`Dockerfile` builds a static copy of the editor and serves it with nginx; `/` redirects to `/editor/`. It includes the kitchen example. **Ask AI** does not work there, because it needs the local server from `npm run dev`.

## Desktop workspace and artwork edits (steps 04–05)

```sh
npm run dev
```

Open `http://127.0.0.1:2137/editor/`, create an empty artboard or click **Import SVG** and choose a supported file such as `fixtures/import-primitives.svg`. There is no hardcoded imported artwork. Import fills an empty active artboard and otherwise adds an independent artboard; **Place SVG** adds artwork to the current board. Blocked imports show actionable diagnostics and preserve all existing artboards, selection, and view.

- Select a layer or painted path to synchronize the hierarchy, outline, and inspector. Shift/Ctrl/Cmd-click toggles multi-selection; tree Shift+arrows extends it. Group disclosure buttons and tree arrows navigate; stage selection opens ancestors. The artboard context selects its canvas settings, not editable artwork.
- **V** selects Select/Move; drag artwork to translate it. **R** selects Rotate and **S** Scale. **P** edits points, **B** draws bones and **W** paints weights. Rotation/corner handles also perform real pivot transforms. The inspector edits artboard-space X/Y, rotation by degrees, and independent X/Y scale percentages (negative values mirror). Rotation/scale pivot around the initial selection center. Numeric fields preview while focused; Enter or blur commits, Escape cancels. Selecting a parent and its child transforms the parent only, never twice.
- Wheel zoom anchors at the pointer; +/− zoom at the viewport center. **F** or **Fit** fits the artboard. **H**, middle-drag, or Space-drag pans without editing. Escape clears idle selection; tree arrows/Home/End/Enter/Space navigate and select.
- Drag either panel separator, or focus it and use Left/Right (Shift for a larger step), Home, or End. Resize limits retain a useful canvas. Zoom ranges from 1% to 6400%, so Fit can fill the canvas with a small icon.
- Completed edits autosave locally; the footer distinguishes pending, saving, saved, and failed checkpoints. Reload restores this tab's project from its last completed local autosave. **Save project** still downloads an independent editable `.rigleaf.json` backup; **Open project** restores one. Invalid projects and blocked SVG imports retain the current document. Hidden/locked items remain inspectable in the hierarchy but cannot be hit or edited on the stage.

The editor uses plain TypeScript DOM modules with no framework dependency. `src/editor/document.ts` owns the immutable edits and selection of one artboard; `workspace.ts` owns the artboards and one ordered, bounded history for the whole project; `main.ts` coordinates controls/tree state; `stage.ts` safely renders normalized artwork with camera and capture-preserving edit refresh; `panels.ts` owns editor-only layout. Imported source remains unchanged and separate. The stage, player and SVG exporter share the same evaluated geometry.

`editor/theme.css` centralizes the layered near-black palette (leaf-green accent, blue canvas selection), typography (bundled Inter), spacing, component sizes, radii, icon size, and panel dimensions/limits; `editor/workspace.css` consumes those tokens and lays out the shell. The top bar holds the logo, stage tools, Setup/Pose/Animate modes, the project name, history, shortcuts, **Ask AI** and file actions; one contextual bar above the canvas holds panel toggles (**Shift+F** hides both side panels), artwork actions, rig toggles and zoom; the timeline splits into tracks and a key editor when it is wide enough. Breakpoints (1280px icon-only file buttons, 1100px narrower panels, 850px and 740px tighter top bar, 760px-high compact spacing, 680px timeline container split) stay literal in `workspace.css` because CSS custom properties cannot be used in media/container queries. `panels.ts` hides the side panels in Animate below 1040px and shows one at a time below 850px. The editor needs a window of at least 640 × 560 px; no mobile-authoring support is claimed.

### Artboard management

Projects contain independent artboards with their own artwork, skeleton, bindings, weights, clips, and editor context. Add an empty board, switch boards, rename, duplicate, or delete one using the artboard controls. Deleting first asks in an in-app dialog that names the board. It is a single undo step: Undo (Ctrl/⌘+Z) restores the board with its artwork, rig, bindings, weights, clips and view, and Redo deletes it again without asking. The last board cannot be deleted. Switching preserves each board's camera and selection; it does not merge artwork or rig coordinates.

**Import SVG** fills the active board when it is empty (adopting the SVG's size, metadata and source) and otherwise opens a new board; **Place SVG** adds the file into the open board as one new group in artboard coordinates (one undo). Inactive boards appear as static previews beside the active board; click one to switch. Drag the active board's right, bottom, or corner handle to resize it (whole units, one undo).

**Place SVG** keeps the canvas size, even on a blank board, and puts the artwork in the middle of the visible part of the artboard. Files drawn on a canvas of the artboard's own size keep their position, so separately exported layers still line up. **Import** adopts the SVG size on an empty board. Fit follows the available stage space when you return to an artboard; manual zoom stays manual.

Edit the project name in the top bar (Enter applies, Escape cancels). **Projects → Duplicate current project** opens an independent local copy with fresh history. **Save** or **Ctrl/Cmd+S** downloads an editable backup, separate from browser autosave.

Width and height change the canvas extent only: artwork transforms, bone positions, contour samples, and animation keys are not scaled. Artwork outside a smaller canvas is retained. Board changes participate in project history and the same save/autosave workflow as artwork edits.

Focused artboard acceptance: `node --test tests/editor-workspace.test.ts tests/editor-artboards.browser.test.ts`.

### Keyboard shortcuts window

Press **?**, click the keyboard button next to Undo/Redo, or choose **Keyboard shortcuts** from the canvas context menu to open a window listing every shortcut. The list is grouped into General, Tools, Artwork and bones, Canvas, Points, Animate, Timeline, Layers and Skeleton lists, Number fields, Context menus, and Panel dividers. Modifier names follow the platform (⌘/⌥ on Apple, Ctrl/Alt elsewhere). The filter field matches both actions and key names. Escape clears a non-empty filter, then closes the window. The list comes from one catalog, `src/editor/shortcuts.ts`. Update it whenever a handler changes. `tests/editor-shortcuts.browser.test.ts` checks that every catalog group and shortcut is shown, the filtering, the three ways to open it, and that the V, H, R, S and B tool keys work.

### Context menus

Right-click (or press the Menu key / Shift+F10) to open a menu for the thing under the pointer. Like a left click, a right-click selects that target first. Each item runs the same command as the matching toolbar, inspector or timeline control, with the same permissions and disabled states and the same undo entry. Disabled items show what applies but isn't allowed right now, for example artwork edits in Pose or Animate.

| Target | Items |
| --- | --- |
| Artwork on the stage or a row in **Layers** | Rename, Duplicate, Delete, Edit points, Group/Ungroup, Bring forward/Send backward, Hide/Show and Lock/Unlock for the clicked layer, **Bind rigidly to ›** (bone submenu with the current target checked), Detach rigid binding, Bind with weights / Resample, Detach weights, Key transform and Play (in Animate), Fit view |
| A bone on the stage or in **Skeleton** | Rename bone, Delete bone and descendants, Reset pose, Edit weights, Key transform and Play (in Animate), Hide skeleton |
| Empty canvas | Import SVG, Place SVG (plus Open a project / Open example before anything is open), Undo/Redo with the action name, Deselect, Fit/Zoom, skeleton and mesh toggles, Key transform and Play (in Animate), Keyboard shortcuts |
| A timeline key or summary diamond | Duplicate keys at playhead, Delete keys, **Easing ›** Linear / Stepped / Ease in / Ease out / Ease in-out / Overshoot, Key channel at playhead, Key transform |
| An empty timeline lane | Key channel at playhead, Key transform, Play/Pause |
| An inactive artboard preview | Open, Place in this artboard, Rename, Duplicate, Delete artboard |
| A row in the Projects window | Open / Return to project, Delete… (with the in-app confirmation) |

Text fields keep the browser's own menu. In the menu, arrow keys, Home/End and type-ahead move between items; Right/Left open and close a submenu; Enter runs an item; Escape closes the menu. Keys pressed while the menu is open never reach editor shortcuts. The menu closes on an outside press, wheel, window resize or focus loss. It is a manual popover (`src/editor/context-menu.ts`). Inside a modal dialog it is mounted in that dialog, because the rest of the page is inert. `tests/editor-context-menu.browser.test.ts` covers every target except an empty timeline lane.

### Layer commands and history

The toolbar provides Duplicate, Delete, Group/Ungroup, Bring forward, Send backward, Undo, and Redo. Rename the selected layer in the inspector (**F2** focuses it, and Enter or Escape returns to its row in the list); names are plain text. Per-layer eye and lock controls explicitly hide/show or lock/unlock, including recovery of hidden/locked layers. Operations on protected selections reject atomically; a locked descendant also protects a selected group from transform/structural changes.

Grouping wraps selected **siblings** under a neutral group at the first selected position, preserving selected and remaining sibling order. Cross-parent grouping is rejected rather than dropping inherited clipping/compositing. Ungroup rejects animated groups, groups with pointer actions, and cases where flattening would change keyed child transforms, opacity or clipping. Duplicates retain geometry, paint, clips, bindings and animation tracks with fresh subtree IDs; they initially overlay their source. Later children are in front; reorder controls operate within each selected parent.

History keeps the latest 100 commands, restoring both scene and selection. One pointer drag, focused numeric-field edit, or held-arrow nudge is one entry. Exact no-ops, camera navigation, and selection changes do not create entries or discard redo. Escape/pointer cancellation rolls back previews. A new committed edit clears redo; fresh IDs are not reused across undo branches.

Drop SVG files or a project file onto the window to open them; pasting copied SVG markup imports it too.

Cut, copy and paste work on layers and, with the timeline focused, on selected keys (pasted at the playhead). A layer pasted in its own artboard returns to its group and stacking position with its attachments, weights and animation, even after the original was deleted.

Duplicating or pasting a whole character, meaning every layer attached to its skeleton, also copies its bones and keys, so the two move and animate separately. Pasting it into another artboard brings the skeleton, weights and animation along. Keys join that artboard's clip of the same name and length, or arrive as a new clip. Copying only part of a character keeps it on the same bones within its artboard; in another artboard that part arrives without bones, and the status message says so. Deleting or cutting a character's artwork keeps its skeleton, ready for the artwork to be pasted back, and selects it: press **Delete** again to remove it too.

Undo and Redo name the edit, and the artboard when it is a different one.

In Setup, moving, rotating or evenly resizing artwork takes its skeleton along when everything attached to that skeleton is selected. Turn off **Move its skeleton too** in the inspector to adjust artwork against its bones. Flipping a character horizontally or vertically (a scale of −100%) mirrors its skeleton and keys too, so it faces and moves the other way. Stretching leaves bones in place, so existing animation may no longer fit. Setup edits to bones or artwork shift existing keys with them, so the authored motion relative to the rest position stays the same.

In Setup, drag a layer row to restack it within its group. A mouse-clicked button or checkbox does not keep keyboard focus, so Space never repeats it; controls reached with Tab work as usual.

In Animate, clip events appear as flags on the time ruler. Click a flag to jump to the event and select it for removal.

In Animate, **,** and **.** step one frame (with Shift, ten), **Home/End** jump to the clip's ends, and tapping **Space** on the canvas or timeline plays or pauses. Holding Space on the canvas still pans. On a touchscreen, two fingers zoom and pan.

Shortcuts (Ctrl or Cmd): **Z** undo, **Shift+Z/Y** redo, **X/C/V** cut/copy/paste, **A** select all, **D** duplicate, **G** group, **Shift+G** ungroup, **] / [** forward/backward (add Shift for front/back). **Delete/Backspace** deletes. Stage arrow keys nudge layers or the selected bone by 1 artboard unit, Shift by 10. Text/number inputs retain their normal text shortcuts while editing.

Numeric boxes also support vertical scrubbing: drag upward to increase or downward to decrease, hold **Shift** for finer or **Ctrl/Cmd** for coarser steps, and press **Escape** to cancel. The timeline's **Frame** field is excluded. A click without dragging retains ordinary text entry. Each completed drag is one editing gesture.

Focused acceptance: `npm run test:editor` covers numerical nested-space transforms and command invariants, then real multi-selection, fields/drags/handles, all layer actions, visibility/locking, undo/redo grouping, navigation, blocked imports, and static clipping.

## Skeleton and Pose mode (step 06)

Import artwork, choose **New root** or **B**, and drag a bone on the canvas in **Setup**. A selected bone continues the chain from its tip; choose **New root** again (or clear selection) to begin a separate root. The skeleton hierarchy and stage synchronize selection. Bodies, starting joints, and tips can be selected independently. **Add child bone** in the inspector continues a chain without drawing. From the keyboard, **New root** places a bone along the selected artwork, or across the middle of the artboard, ready to adjust with the numeric fields. Bone names and positive lengths are editable in the inspector; Parent choices disable self/descendants, and the model rejects cycles/missing parents atomically.

Setup displays/edits local rest transforms. **Pose** displays separate local pose matrices; rotate a bone by its body or tip, hold **Shift** on the tip to stretch it, nudge with the arrow keys, or use the length, local X/Y and rotation fields. Children follow their parent. They stay on the tip of a stretched bone without being stretched themselves. Dragging a joint that sits on its parent's tip, such as an elbow, bends the parent bone in every mode. Hold **Alt** to pull the joint off its parent instead. Pose stretching changes pose scale without changing rest lengths or bind data. **Reset pose** restores all local pose matrices from rest; mode switching itself never changes either configuration. The skeleton toggle hides only the overlay and disables hidden bone edits, retaining authored state and pose.

Setup tip edits rotate/resize a bone; changing its length moves directly connected child origins to the new tip, while deliberately offset children retain offsets. Rest edits retain existing local pose deltas. New children start with identity local pose deltas so they also follow an already-posed parent. Reparenting preserves both rest and posed world configurations rather than snapping joints. Delete removes a bone's **whole subtree** and its keys, and reports how many layers were detached or reweighted and which bones lost their IK; structural undo/redo restores stable IDs and selection.

Rig edits, pose/reset, and artwork edits share the same 100-entry history. Continuous fields/drags commit once; Escape/capture cancellation rolls back. Setup enables artwork editing; Pose allows artwork inspection/navigation but rejects artwork mutations. All bone coordinates are in artboard units, independent of imported artwork's nested transforms.

`src/rig/authoring.ts` stores stable-ID bone parents and separate pose matrices, compiles parent-first engine bones with `createSkeleton`, and evaluates poses in `evaluateRig`, including stretch and two-bone IK. Rest compilation is cached by immutable bone-array identity so posing does not repeatedly invert unchanged rest data. `ArtworkDocument` owns the rig and shared history; `stage.ts` draws the evaluated overlay and `rig-controls.ts` owns skeleton hierarchy/inspector controls.

Skeleton authoring remains useful without attachments. Unbound artwork stays fixed while posing; rigid attachments follow one bone, while weighted contours bend across several bones.

### Importing the supplied character rigs

Import a matching SVG from `test_assets/characters/`, return to **Setup**, then use **Import guide** beside **New root** in the Skeleton panel to choose its `test_assets/rig-guides/*.rig-guide.json`. The command appends the guide's bones with fresh stable IDs and applies its explicit rigid targets in one undoable edit. Existing unrelated bones, clips, and artwork are retained. The result is ordinary editable rig/binding data, included in project save/reopen and autosave.

The guides use `format: "rigleaf-rig-guide"`, `version: 1`, `coordinate_system: "svg-user"`, the source `viewBox`, a character identifier, `notes` text (required), and named bones with `parent`, `start`, `end`, and `target`. A guide holds up to 256 bones and 256 KiB. Endpoints are absolute SVG-user coordinates after nested artwork transforms; import maps them through the normalized root/viewBox exactly once. Child starts need not coincide with parent tips. This preserves branched shoulder/hip offsets, mirrored robot artwork, and Scribble's negative viewBox origin.

`target` is a unique original SVG element ID for a **rigid attachment**; `null` explicitly means a skeleton-only bone. Targets must be inside the group `<character>-artwork` and must not be bound yet. A target does not specify weights or automatically bind nearby artwork. Duplicate torso/dress ownership in the original suggestions is resolved in the supplied guides. Skeleton-only parts can be bound with the weighted controls separately; guide import deliberately does not guess weight assignments.

Rig guides are untrusted JSON: malformed/version-mismatched files, cycles, missing parents, ambiguous/missing artwork targets, incompatible character/viewBox coordinates, invalid endpoints, and resource-limit violations reject atomically. Import never mounts source metadata as markup.

### Example project

In the **Projects** window (click the Rigleaf logo), **Example: Kitchen friends**, or **Open example** on the empty canvas, opens `examples/kitchen/kitchen.rigleaf-project.json`. The file is checked by the project codec like any opened file, and each board is fitted to the window once. Edits are autosaved as a new local project, so the committed example never changes.

| Artboard | Shows |
| --- | --- |
| Kitchen | Placed artboards that run their own states, connected inputs (`day`, `party`), day and night colors, a clickable window |
| Teapot | A spout that bends across three bones, colors that heat up, a mouth shape key |
| Clock | IK legs with planted feet, clip events, a blink layer that runs beside every state |
| Flower | A bending stem and leaves, petals that close with shape keys, a state machine with sleep and wake transitions |
| Toaster | A placed artboard that changes its draw order in mid-air, a bending cord |
| Toast | The slice placed in the toaster |

`npm run player` serves `/examples/kitchen/`, a page that plays all of them from one asset.

`npm run demo:kitchen` (`scripts/example-kitchen.ts`) rebuilds the project, the player asset and the posters from the drawings in `examples/kitchen/art/`. Rigs and clips use the recipe formats of `ai/RIGGING.md` and `ai/ANIMATION.md`; colors, shape keys, draw order, state machines and placed artboards are added on top. The build fails if any recipe check warns, for example about a fold, an unreachable IK target, a loop that jumps or motion that leaves the picture.

`tests/editor-example.browser.test.ts` requires the committed project and asset to match a fresh build, opens the example from both places in the editor, and drives the page.

## Rigid binding and rest rebind (step 07)

In **Setup**, select artwork (an element, group, or several editable roots), choose a **Bone** in the inspector's **Attach to a bone** section, and click **Bind rigidly**. Nothing jumps: the command captures the piece's evaluated artboard-space transform relative to the bone. The hierarchy, local geometry, paint, pivot offsets, clipping, and stacking remain intact. Tree badges identify direct attachments; the inspector distinguishes direct attachments from those inherited through a bound ancestor.

Enter **Pose** and move/rotate the bone. The entire attached piece follows without bending; unbound descendants inherit their parent's evaluated transform, and an independently attached child follows its own bone without applying parent motion twice. Hiding the skeleton hides only guides, not attachment evaluation. Reset pose returns to the current rest/bind reference.

Choose another bone and **Bind rigidly** again to retarget without moving Setup artwork. **Detach** removes selected direct bindings and bakes their current evaluated Setup locals so artwork remains in place. Inherited attachments must be detached at their bound ancestor. Binding commands are Setup-only and reject root/hidden/locked/protected selections atomically.

Editing a bound skeleton's rest transform or connected length automatically **rebinds in the same history entry**: old visible Setup artwork worlds are retained while affected inverse bind matrices are recomputed. Live rest previews derive compensation from the gesture's begin snapshot, preventing drift; cancel/undo restores the previous rig and binding data together. Reparenting that preserves bone worlds doesn't introduce attachment jumps. Deleting a bone subtree detaches its driven pieces in place, rather than leaving dangling references; undo restores both.

For a bound node, the shared evaluator computes:

```text
desired world = current bone world * inverse bind * captured artwork world
evaluated local = inverse(evaluated parent world) * desired world
```

`src/rig/binding.ts` owns this math and reusable rest-rebind compensation; the native SVG stage consumes evaluated matrices instead of implementing another formula. Scene indexes and bind offsets are cached; posing updates transform attributes rather than replacing paths. `ArtworkDocument.bindings` lives beside rig state, outside the imported scene, and participates in the same 100-entry history. The inspector's authored local matrix is rest data, not a posed DOM override.

Artwork transforms update attachment offsets for all affected bound descendants once. Duplicates of a whole character get their own copy of the skeleton; duplicates of a part share its bones. Deletion removes stale attachments. Grouping keeps descendant bindings; ungrouping an otherwise-neutral bound group transfers its motion to immediate children that lack independent bindings. Existing opacity/clipping flattening guards still apply.

This section describes single-bone **rigid** following. Weighted binding below shares the same history/rest-rebind transaction. Editable projects, the JSON player and SVG exports all preserve these bindings.

## Automatic weighted binding (step 08)

Import `fixtures/weighted-arm.svg`. Draw a root from shoulder `(60,110)` to elbow `(140,110)`, then its child to wrist `(220,110)`. Select **Continuous arm**, leave **Deformation detail** on Auto in the inspector's **Flexible binding** section, and click **Bind with weights**. Bind **Upper arm** and **Forearm** with weights too, or bind them rigidly to their respective bones; attach **Hand** rigidly to the forearm. In Pose, rotate the child by 60° to bend the elbow. **Reset pose** returns to the sampled undeformed artwork. The green marker remains unbound.

- **Show mesh** displays evaluated triangle edges and contour vertices for selected weighted artwork (including selected groups' descendants). These are contour samples and current tessellation, not an interior control cage. Sample count is shown in the inspector. Overlay visibility is view state, not history.
- **Deformation detail** (sample spacing) is 1–128 artboard units. Left empty, it suits each shape: 4 units normally, finer for thin lines, coarser when a long outline would exceed the sample limit. Smaller values add samples; **Resample & replace weights** replaces geometry and automatic weights in one undoable command. Curve subdivision is bounded; paths exceeding 1,024 samples, 64 subpaths, or 2,048 commands fail with an actionable message. Binding supports up to 256 bones.
- Automatic weights use distance to rest-bone **segments**, not joints. For distance `d` and `r` = the binding's median half-thickness (median distance from samples to their nearest bone, at least half the spacing), raw proximity is `(r / hypot(d, r))^p`; `p` runs 4 → 2 → 1 from Tighter through Recommended to Smoother. Blends therefore do not change with sample spacing.
- `src/geometry/deformation.ts` samples normalized `M/L/C/Q/A/Z` fills, classifies even-odd/nonzero rings, and expands straight or curved strokes into fixed vector outlines with butt/round/square caps and bevel/round/miter joins. Stroke crossings and overlapping subpaths are unioned before weighting; holes and disjoint rings retain fixed sample order. Fill and stroke remain separate ordered paint layers, so ordinary fill/stroke overlap is not reported as a fold. Dashes and local/inherited clipping still reject binding atomically.
- `src/rig/weighted.ts` stores artboard-space rest samples, normalized influences, stable bone IDs, and inverse binds separately from authored paths. The evaluator reuses numerical linear blend skinning, validates evaluated contours, and tessellates them with Earcut. On the inside of a bend, where blending would leave a notch, `src/rig/crease.ts` lets each side of the limb follow its own bone and slide along its own edge to the point where the two edges cross, so outlines keep their thickness. That point moves continuously with the bend: every crossing counts, by direction, and fades as the end of one edge nears the other, so artwork does not flick from one shape to another. While the bones an artwork follows stay put, `evaluateWeighted` returns the same object, and the stage and player skip rebuilding that artwork. Close to a completely flat fold, or half a turn from the drawn position, the corner fades back to plain blending. It applies where a child bone starts at its parent's tip, and still closes the corner when a pose pulls that joint off its parent, for as long as the edges cross. Painting weights moves a sample off the corner from the first percent, measured against its automatic weight. Exported player JSON includes the painted samples and automatic settings for hand-painted artwork only; players from older versions can't open those files. Native SVG displays those same evaluated filled contours; it does not reconstruct posed Béziers or constant-width strokes.
- `src/rig/weighted-shapes.ts` moves the bound samples with shape keys before the bones bend them. Weights and gradient placement stay those of the base shape.
- Imported linear gradients on fills and strokes keep a captured material-space paint frame. The shared evaluator transports paint over the current deformed triangles. Native SVG renders opaque color patches and applies translucent paint alpha once through an editor-owned mask: uniform alpha uses one native gradient paint for opacity precision, while varying alpha uses an opaque grayscale mesh. This prevents internal triangle overlaps from accumulating opacity. A single smooth contour clip defines the outer coverage. This is vector-derived rendering, not source rasterization or support for importing arbitrary masks. Gradients follow the weighted surface rather than stretching over its current bounding box; their material frame survives corrections, animation, rest rebinding, artwork transforms, and project save/reopen.
- The banner above the canvas lists only problems with the current pose, by layer; click a name to select it. Notes about sampling and weight coverage stay beside the binding controls. Coarse sampling warnings appear when spacing is large relative to a shape's thinnest dimension, measured in artboard space as the minimum convex-hull width at any orientation (so rotation and nonuniform artwork scale cannot hide it). Shapes that fold over themselves, are squeezed almost flat, turned inside out, or have crossing edges produce a warning, once per layer. Faults too small to see, including an outline that thins to nothing at one point, are not reported. The limit is 0.25% of the shape's area or 1.5 squares of the outline's point spacing, whichever is smaller, and all tears in a shape count together. Damaged poses still draw, gradients included. Contour sample topology stays fixed; valid poses are retessellated rather than reusing arbitrary rest diagonals. Reduce the bend, change density, or revise the rig; automatic weighting is not a universal deformation-quality guarantee.
- Rest edits refresh weighted inverse binds in the **same command/gesture** as rigid rebinding, preserving visible Setup samples. Cancel/undo restores rig, geometry, weights, attachments, and selection together. Pose/reset never rewrites authored commands. Artwork transforms move descendant rest samples once; duplicate/group/ungroup/delete retain or remove corresponding bindings. A weighted leaf compensates for a rigid parent's pose, avoiding double motion. Direct rigid/weighted binding on the same path is exclusive. **Detach weights** restores the original vector path/stroke in Setup.
- **Tighter**, **Recommended**, and **Smoother** preview automatic candidates, and the **Falloff** slider previews anything in between (live while dragging). Existing bindings keep their fixed samples; only explicit resampling changes topology. Switch to Pose and bend bones to test a candidate. Return to Setup and choose **Apply automatic weights**, or choose **Cancel preview** in either mode. **Keep manual corrections** (on by default) preserves every hand-corrected vertex.
- Recommended ranges are fitted to the artwork: each bone reaches the farthest sample it is nearest to, × 1.1 / 1.35 / 2 for Tighter / Recommended / Smoother (softness 0.25 / 0.5 / 0.85). If all bones of the rig are in use, a bone nearest to none of the artwork leaves it alone. If only some are in use, each of them reaches into the artwork, even from farther away. A bone with an explicit **Influence** range/softness (bone inspector, or drag the capsule edge on the canvas) always uses it; changing it reweights immediately while keeping manual corrections.
- **Bind with weights** uses only the bones of the limb the artwork follows, so bending an arm or tentacle doesn't drag the one next to it (`src/rig/limb.ts`). It compares chains of connected bones by how much of them runs inside the artwork. Separate limbs are combined only when the artwork needs both, such as one pair of trousers. **Bones that bend it** in the inspector lists the bones in use; tick or untick any of them. Hand-painted weights stay, except the influence of a bone you untick. **Use suggested bones** applies the same choice to artwork bound before this existed. A bone drawn later has to be ticked to join. A detail less than half as long as the bones beside it, such as an eye or a button, follows only the nearest bone, so it never squashes on a joint.
- Binding a group or a whole character leaves parts that are already attached to a bone alone, and leaves out layers that can't bend (clipped, dashed or unsupported) while binding the rest. The status bar says how many layers were bound, kept and left out. To make an attached part bend, select only that part.
- Where skin runs from one limb onto another that isn't connected to it, such as the crown of a ring-shaped body or the crotch of trousers, automatic weights hand over gradually along the outline, over a stretch as long as the limbs. Bending one side stretches the skin between them instead of tearing it.
- Samples outside every envelope use the nearest bone to retain normalized weights; the UI reports their count. A lone bone still contributes 100% after normalization, so range/softness redistribute influence between bones rather than blending uncovered samples toward an unbound rest state. Increase coverage or adjust the rig when this fallback is undesirable.

Focused acceptance: `node --test tests/strokes.test.ts tests/material-gradient.test.ts tests/weighted-binding.test.ts tests/weighted-document.test.ts tests/editor-weighted.browser.test.ts tests/editor-weighted-paint.browser.test.ts`. Numerical coverage includes cap/join outlines, holes and overlap, gradient material coordinates, normalization/pruning/fallback, known skinning, rest identity/rebind, and command history. Browser acceptance exercises curved strokes and gradient-painted geometry through binding, posing, manual corrections, animation, and project save/reopen, alongside the original weighted arm.

### Bone influence

A bone's **Influence** (bone inspector, Setup) is its automatic-weighting reach: **Range** in artboard units and **Softness** (how much of the range fades out). Leave Range empty for the fitted automatic value. The selected bone shows its capsule on the canvas (dashed when automatic); drag the outer edge to set the range. Explicit influence is saved with the bone.

### Two-bone IK

In Setup, select the lower bone of a limb (forearm or shin) and choose **Add IK target** in the inspector. This adds a root bone at its tip. In Pose or Animate, drag the limb or its target: the lower bone and its parent turn so the tip meets the target's joint. **Alt**-drag still grabs the bone itself. Because the target is a root bone, a foot stays planted while the body moves; set another parent on the target to change that.

- **Bend direction** picks the side the joint bends to: the way the lower bone turns from the upper one, clockwise or counterclockwise on screen. New IK takes it from the limb's drawn shape, or clockwise when the limb is straight. It can also be changed in Pose. Mirroring a parent bone or flipping the artwork mirrors the bend.
- Bones keep their length. A target out of reach straightens the limb toward it, and one too close folds it; a dashed line shows the gap. A fully straight limb snaps into its bend, so draw limbs slightly bent for softer motion.
- To animate, key the target's X and Y. At full strength IK overrides rotation on both limb bones, including existing rotation keys and player rotation overrides. Bend direction cannot be keyed.
- **IK blend** mixes IK (100%) with the bones' own rotations (0%). Set it in the inspector for this limb, or key the **IK blend** channel on the lower bone (0–1) to hand the limb over mid-clip. Keys replace the inspector value in that clip. The joint opens or closes through straight, and bones keep their length. Below 50%, dragging a limb bone turns it instead of moving the target. Blend curves cannot overshoot, and removing the IK removes its blend keys.
- If you edit the limb in Setup, use **Move target to tip** so its rest pose keeps the drawn shape. **Remove IK** keeps the target as an ordinary bone. Deleting the target removes the IK.
- **Target** in the inspector picks another bone outside the limb to steer it.
- A bone can belong to only one IK limb, and a target cannot be part of the limb it moves. Automatic weights ignore free-standing targets. Targets move, flip and copy with the character they steer.

`src/rig/ik.ts` holds the solver. Settings live on the lower bone (`RigBone.ik = { targetId, bend, mix? }`), a clip's `ikMix` track replaces `mix` for its frames (`RigState.ikMix`), and `evaluateRig` applies them in Pose only, so the editor, player and SVG baker share the result. Stored poses and clip values stay unsolved.

Focused acceptance: `node --test tests/ik.test.ts tests/bake.test.ts tests/editor-rig.browser.test.ts`.

### Posed stretching

In Pose, stretching or scaling a bone moves its children with its tip but never stretches, shears or resizes them or their artwork. Dropping a child's joint within 8 screen pixels of its parent's tip snaps it back on, so it follows parent length changes again.

## Weight correction (step 09)

After binding continuous artwork, click **Weights** (**W**) or **Edit weights** in the inspector. Choose **Weighted artwork** and **Selected bone**. The bone dropdown selects the actual skeleton bone; changing the skeleton selection also updates the inspector and influence colors. With **Show mesh** enabled, selecting a bone shows its influenced meshes even outside the Weights tool. Within Weights, the target mesh stays visible, including zero-influence samples. Colors run from blue (0%) to gold (100%); selected vertices have pink outlines. Hand-corrected vertices keep a thin outline, whichever bone is selected. Mesh/influence guides remain independent of skeleton visibility.

- **Select vertices**: click a contour sample; Shift/Ctrl/Cmd-click toggles additional vertices. **Select all** and **Clear** operate on the target mesh. Vertex selection, target mesh and brush settings are view state, not commands. Selection survives weight edits, transforms and rest rebinds, but clears when the mesh topology changes (regeneration at another spacing, or undo/redo across one), so indices never retarget different samples. If the last weighted binding disappears, the editor returns to the Select tool.
- **Set weight** applies the selected bone's absolute percentage to every selected vertex. **Assign fully** sets 100%; **Remove influence** sets zero. The inspector lists mean influences across selected vertices; a mixed numeric value stays blank until supplied. Other influences scale proportionally. Nonzero selected influence is reserved before pruning to the three strongest other influences; zero retains up to four others. All results normalize to one. Assigning a bone created after binding adds its rest inverse to the palette without regenerating geometry.
- If an edit needs another influence but none survives, the nearest other rest-bone segment is the deterministic fallback (stable-ID tie break). A one-bone rig must retain that bone at 100%, even when asked to remove it. Numeric values outside 0–100% reject rather than silently clamp.
- **Paint add** moves influence toward 100%; **Paint subtract** moves toward zero. Radius starts at about an eighth of the artboard's largest weighted layer and accepts 0.05–8192 artboard units; a radius you set stays until you switch artboards. Strength is 0–100%. The visible brush circle follows the camera. A stroke affects the samples of the weighted mesh under the brush (it retargets when the stroke starts away from the current target), not just selected vertices. Dabs are placed every quarter radius of path length (independent of pointer event density), each applying strength with linear distance falloff, so passing over an area again accumulates; holding still does not apply time-based dabs. Clicking a bone while painting selects that bone; only a drag paints. **Auto-smooth painted weights** (on by default) blends each vertex a stroke changes halfway toward the average of its painted ring neighbours, so stroke edges do not leave weight steps. Weighted outlines are drawn as Catmull-Rom cubics through the evaluated samples (`smoothPath`, fixed `M`/`C…`/`Z` topology); samples that are corners in the rest shape (turn over 36°) keep zero-length handles so they stay sharp in every pose.
- **Smooth** moves the selected bone's influence toward the mean of the previous, current and next sample on the same closed contour. The brush uses the begin snapshot, radius/falloff and strength. Holes, disjoint parts and nearby unrelated paths do not bleed into each other.
- Pointer release commits **one history entry** for the whole stroke. Escape, pointer cancellation, lost capture, window blur, or changing the tool/context cancels the entire preview. Empty/zero-strength/no-op strokes preserve redo. Middle/Space-drag pans without painting. Pointer positions closer than half a screen pixel to the previous one are skipped; a stroke reaching 4,096 positions is committed (one entry, with a status message) and further movement is ignored until release, so a long stroke is never discarded.
- Corrections are **Setup-only** and reject hidden/locked/clipped targets, including protected ancestors. Pose permits influence/vertex inspection but not corrections. To correct a bent shape, pose it and choose **Edit weights in pose**. This switches to Setup and keeps the bend visible while you paint. Brush distances use the bent mesh at the start of each stroke. **Show rest position** returns to the ordinary view. Reset pose does not reset authored corrections. Rest rebinding and artwork transforms retain corrected influences; duplication and shared history retain them too. **Resample & replace weights** replaces manual corrections, as does applying automatic weights with **Keep manual corrections** off. Both are undoable.

`src/rig/weight-edit.ts` owns scalar redistribution, deterministic fallback, arc-length brush dabs and ring-local smoothing. `ArtworkDocument` publishes immutable weight snapshots using its existing gesture commit/cancel/history boundary. `weight-controls.ts` owns correction view state; the stage only displays influences and reports pointer paths. No painting math is duplicated in the DOM layer.

Focused correction acceptance: `node --test tests/weight-edit.test.ts tests/editor-weights.browser.test.ts`. The browser deliberately creates a shoulder-only bind that cannot bend at the elbow, corrects the forearm with painting, exercises numeric assignment/removal and smoothing, checks one-stroke undo/redo and cancellation, and reads all bone overlays to verify normalization. The corrected Pose screenshot is written to `.proof/weight-correction.png`.

## Clip evaluation (step 10)

`src/animation/clips.ts` defines named clips scoped to an artboard, scalar tracks, explicit baseline values, and `compileAnimation(artboard)`. Compile once to validate/copy authored data; call a returned evaluator's `evaluate(absoluteSeconds, loop = false)` to obtain independent immutable bone local pose matrices and artwork local transforms/opacity. `sample(absoluteSeconds, loop)` returns the plain values of all channels, including colors, draw order, shape keys and IK blend; the shared preview uses it. No editor or playback clock is required.

- Bone/artwork channels are absolute parent-local `x`, `y`, `rotation`, `scaleX`, and `scaleY`; artwork also supports local compositing `opacity`, `fill`, `stroke`, `order` and `shape:<id>`, and the lower bone of an IK limb has `ikMix`. Artwork rotation and scale tracks can store a `pivot`. Matrices use translation × rotation × scale. Supply explicit TRS defaults for every target; missing channels use these defaults, never the transient editor Pose. Arbitrary sheared imported matrices are not automatically decomposed or replaced by this API.
- Rotation uses unwrapped radians with direct scalar interpolation. `0 → 4π` makes two turns in SVG's clockwise convention. Scale keys must be nonzero. Use stepped easing on the outgoing key to change a scale's sign without crossing zero.
- Keys must be strictly increasing within a positive clip duration. Single keys hold throughout; outside a track's key range its first/last value holds. Each key controls its outgoing segment: linear by default, stepped (hold until the next exact key), or cubic Bézier. Cubic timing inverts the x curve; control X is bounded to 0–1. Control Y may range from −1 to 2, so motion can dip before it starts or overshoot and settle. Opacity, IK blend, shape key and color curves cannot overshoot, and draw order is always stepped. An overshoot that would take a scale through zero is rejected. Files that use overshoot need this version or later of the editor and player.
- Play-once clamps to `[0, duration]`, retaining the final pose. Looping wraps into `[0, duration)`, including negative pre-roll; an exact multiple returns time zero. No terminal key, hold, or seam blending is inserted. Author matching first/last values for a seamless loop; mismatches deliberately jump.
- Compilation rejects missing targets, duplicate property tracks, duplicate clip IDs/names per artboard, nonfinite values, invalid opacity/easing, and unordered/out-of-range keys. Results and compiled snapshots do not mutate authored defaults, keys, rest bones, or earlier evaluations.

Focused evaluator acceptance: `node --test tests/clips.test.ts` covers channel interpolation, existing FK consumption, intentional full turns, cubic/stepped easing, sparse keys, deterministic seeking, snapshot isolation, and loop/play-once endpoints.

## Timeline authoring (step 11)

Import artwork and rig/bind it in Setup, then choose **Animate**. Select a bone or artwork in its hierarchy or on the stage. Create a named clip and author keys at the playhead using the timeline or direct stage manipulation. **Auto-key** starts enabled. Turn it off to preview stage edits until **Key transform** records them. **Collapse** hides the key editor while keeping playback controls available; **Expand** brings it back.

- Multiple named clips belong to the current artboard. Create, rename, delete, and duration changes share artwork/rig undo history. A clip cannot be made shorter than its last key or event: the field returns to the clip's length until you move or delete those keys and remove those events. Copied keys paste at the playhead, also while the frame field or the time slider has focus. The ruler draws only the marks near the visible part, and very long clips limit the zoom (to 15 million pixels in total), so length never slows the timeline down.
- The timeline positions keys against a time ruler with a playhead, zoom, and frame snapping. Select several keys with modifier-click; drag them together or move/duplicate them to the destination frame/time while preserving relative offsets. Collisions and out-of-range edits reject atomically. **Easing** offers Linear, Stepped, Ease in, Ease out, Ease in-out, Overshoot and Cubic; the named curves are cubic presets. Choosing an easing or changing its curve updates the outgoing easing of every selected key at once and never changes values. To change key values, type in **Value** and press Enter or **Apply key changes**. Ctrl/Cmd+Z/Y undo and redo while focus is in the timeline.
- Seconds remain canonical. Configurable FPS changes frame display/entry, not key seconds or clip duration. Rotation key values use unwrapped degrees at the UI boundary, so `0 → 720` authors two intentional turns; the evaluator stores radians. Scale values are scalar factors, opacity is 0–1, and positions are parent-local artwork/bone coordinates.
- Scrub the ruler or enter a frame; **Play/Pause**, **Loop**, and positive **Speed** control a preview clock derived from absolute elapsed time. Play-once retains the final pose; loop playback wraps without an inserted hold. Paused scrubbing can inspect the terminal pose even with Loop enabled. Navigation and playback never create history entries.
- Animate previews are separate from Setup/rest and the retained manual Pose. Without a clip, Animate shows rest-based defaults. Stage movement, rotation, scaling, and bone posing author animation values at the playhead rather than changing rest geometry or the manual Pose. Playback pauses for authoring, mode/document changes, focus loss, and hidden pages rather than racing an editing gesture.
- Animation defaults come from authored local rest matrices, not the current Pose. A QR adapter retains affine shear as a residual while animating TRS. Bone deformation is evaluated first; artwork-local animation deltas are then applied to rigid/unbound artwork and weighted contours, including inherited artwork animation without double-inheriting independently attached bone motion. Authored paths, paints, bindings, and rest bones remain unchanged. As with the binding evaluator, authored transforms must be invertible; singular transforms/poses can report an evaluation error rather than a valid deformation preview.
- Animation tracks cannot introduce new shear beyond the authored rest matrix's fixed QR residual. A world-space artwork rotation/scale under a nonuniform or sheared parent can require new shear; such gestures reject atomically with a local-channel editing hint instead of distorting the artwork. Edit its local animation channels or animate an appropriate parent instead.
- Setup structural deletion removes dangling target tracks in the same undoable command. Import fills an empty artboard; otherwise it adds a new one without clips and keeps the existing ones. Download an editable project file for an independent backup.

Open **Clip events** to name a marker and add it at the playhead. Selecting a marker seeks to its time. Adding or removing markers shares undo and project persistence. Markers travel with the interactive JSON export and are delivered by the player during playback.

**Record pose** stores the whole pose at the current time. It keys the channels that are already animated plus those the pose moves, so bones that never move get no keys. **Duplicate** beside **New clip** copies the open clip with its keys, length and events. **New clip from pose** starts a clip at zero. Animate shows the open clip, not the pose made in the Pose tab; while that pose is not recorded, **Use pose from Pose tab** keys it at the playhead. Copy and paste poses within the same rig. A first change after frame zero also keys the starting value on new channels. One key holds its value. With Auto-key off, leaving a preview offers Record, Discard or Cancel. Project downloads include only recorded keys.

With the Rotate tool, the selection's corners turn it instead of resizing it.

Drag the timeline divider or use its arrow keys. **Clip settings** contains duration, speed, FPS and delete. **Rename** is beside the clip name.

**Key channel** records only the chosen channel, keeping other manual edits in preview. An unchanged sample preserves the surrounding motion; crossed or overshooting curves can require extra intermediate keys. Escape reverts a modified Value before discarding a preview. **Key transform** captures position, rotation and scale, or commits pending stage edits. Selecting a key selects its layer or bone. New clips start with linear easing.

Ctrl/Cmd+S downloads a project even with timeline controls focused. Undoing clip deletion restores its playhead. Shift+F hides or restores side panels. Narrow windows focus on the timeline in Animate; use Channels and Back to timeline to switch between keys and transport.

Clicking a key moves the playhead to it. **Move to frame** and **Move to time** set the destination for moves and duplicates; the playhead follows the earliest resulting key. **Snap** rounds new recordings to the nearest frame without quantizing playback. Turn it off to record subframes. **Key transform** includes any replacement typed in Value. Minimum FPS is 1 and minimum playback speed is 0.01; older projects with smaller positive values open at these minima.

Setup positions are artboard bounds. Animate uses parent-local translations; keyed values override Setup. Choose Rotation or Scale to see the pivot. **Selection center** (the default for new tracks) stores a fixed point on the rotation or scale track for the entire clip, including graph edits, playback and exports. **Local origin** turns and scales about the layer's origin, usually the artboard corner for imported artwork. Several selected layers share one center, and Key channel, Key transform and typed values apply to all of them. Rotate drags record their direction and full turns. Switching the pivot changes the whole track and can be undone. New tracks remember the pivot you last chose for a new track in this browser. Older files retain their original X/Y keys; remove any unwanted position keys before changing the pivot. **Locate** frames the selection and shows offboard artwork as a temporary ghost, never in exports. Press F to fit the artboard.

Typing or dragging a channel Value previews it on the stage. Press Enter to keep it. If keys are selected, they get the value. Otherwise it becomes a key with Auto-key on, or an unkeyed preview with Auto-key off. Escape or Undo reverts it without touching earlier edits. Values that cannot be keyed say why beside the field. A negative scale flips the layer at that key with stepped easing. Enter in the clip name renames the clip. Switching channel or layer keeps it as an unkeyed preview; selecting a key or leaving the clip asks first. Arrow keys nudge artwork in Animate too, following Auto-key. Right-click a key and choose **Duplicate keys at playhead** to copy it there.

### Keyframe editor and canvas keying

Dragging a bone or artwork in Animate keys only the channels that changed (a rotation drag adds no X/Y/scale keys). With no clip yet, the first canvas drag creates one. The timeline groups channels under each object's name: click the name to select it, the arrow to collapse, and drag the object row's diamonds to move every channel keyed at that time. Drag across empty lanes to box-select keys (Shift adds); Ctrl/Cmd + wheel zooms time around the pointer. **Graph** shows value curves for the selected keys' channels (or the chosen channel of the target), drawn with the same interpolator as playback; drag a point to change its time/value. Select a key with a curved easing to see its handles, and drag them to reshape it. Colors have no value curve. Each drag is one undo.

`src/animation/authoring.ts` and `src/animation/stage-authoring.ts` turn edits into keys, and `src/editor/timeline-controls.ts` runs the timeline.

Focused acceptance: `node --test tests/timeline.test.ts tests/animation-preview.test.ts tests/editor-timeline.browser.test.ts`. The browser imports the weighted arm, draws/binds a chain, authors a straight-to-bent clip, edits/duplicates/deletes keys with undo/redo, and compares actual played/scrubbed geometry. The authored timeline screenshot is written to `.proof/timeline-elbow.png`. Other tests in the file cover stage keying, pivots, the graph, copy and paste, shortcuts and very long clips.

## Features added after the roadmap steps

Two-bone IK is described with weighted binding above.

### Editing points

Select one shape in Setup and press P, or use **Edit points** in the inspector or context menu.

- Drag points or handles; arrow keys nudge the selected points. Alt-drag moves one handle of a smooth point without its partner.
- Double-click the outline to add a point without changing the shape. Double-click a point to switch it between corner and smooth. Delete removes selected points and joins their neighbors.
- Quadratic curves become cubic curves exactly. Arcs, including circles and ellipses, become cubic curves within 0.03% of their radius. This happens only when you edit a point or add a shape key. The original SVG source text stays as imported.
- Placement, attachments, pivots and keys do not change. Weighted artwork is sampled again with the same detail and automatic settings. Hand-painted weights stay with the nearest part of the outline, or move with an edge that moved away.
- Weighted artwork must keep an outline that does not cross itself. A drag past that limit holds the last shape that works.
- To animate points, use shape keys (below). Clip shapes cannot be edited.

`src/geometry/path-edit.ts` holds the point edits and `src/editor/path-controls.ts` the controls.

Focused acceptance: `node --test tests/path-edit.test.ts tests/path-edit.browser.test.ts`.

### Shape keys

A shape key stores another position for every point of one shape, such as a closed eye or a smile. Select the shape in Setup and choose **Add shape key**. Then move the points while that key is picked, and pick **Base** to return to the normal shape.

- In Animate, each shape key has a slider in the inspector and its own timeline channel, `shape:<id>`, from 0 (base) to 1. Several keys add up. Every clip starts from 0, and curves cannot overshoot.
- Moving a base point moves it in every shape key as well. Adding or deleting a point does so in all of them, so the outlines always match. Up to 32 keys per shape.
- Points travel in straight lines between shapes. Use another key for an arc.
- On weighted artwork the shape changes first and the bones then bend it. Weights, gradient placement and the choice of rounded or sharp corners come from the base. Strokes keep their width at full strength and can narrow in between when a line turns far.
- Deleting a shape key deletes its animation keys. Undo restores both.
- Shapes with keys are stored as `M`, `L`, `C` and `Z` commands of matching types. The player and SVG exports blend them with the editor's evaluator; animated SVG writes the outline per sample.

`src/geometry/shape-keys.ts` blends the outlines and `src/rig/weighted-shapes.ts` applies them to weighted artwork.

Focused acceptance: `node --test tests/shape-keys.test.ts tests/shape-keys.browser.test.ts`.

### State machine

**State machine** in the timeline opens a window where an artboard's clips become states that a page switches between. Clips can still be played directly.

- Each state plays one clip (or the rest pose), looping or once. One state is the start.
- Inputs are triggers, which fire once, or on/off inputs, which keep their value. The page refers to them by name.
- A transition leads from one state, or any state, to another when a trigger fires, an input is on or off, or the clip ends. It has a crossfade time; 0 switches at once. The first fitting transition in the list is taken.
- Each transition has one condition. For “either”, add a second transition. For “both”, go through an extra state.
- **Layers** play more clips at the same time, for example blinking while walking. A layer has its own states and transitions and shares the inputs. Its clips replace only the channels they animate; a state set to Nothing shows what is below. Up to 16 layers.
- **Pointer actions** let mouse, pen and touch send inputs without code on the page: when the pointer clicks, presses, lets go of, moves onto or moves off a layer, fire a trigger or turn an on/off input on, off or over. For a hover effect, turn an input on when the pointer moves onto the layer and off when it moves off.
  - A group stands for everything in it, and “the artboard” for its whole area. As in a browser, only the topmost layer under the pointer reacts, together with the groups around it, so a label over a button belongs in the button's group. Clicking the unfilled inside of an outline does nothing; a fill with opacity 0 makes an invisible target, but a layer faded out completely does not react.
  - “Lets go of” follows every press on the layer, wherever it ends; “clicks” needs both on the layer. A finger moves onto a layer when it touches it and off when it lifts.
  - Hovering is checked when the pointer moves, presses or lets go, not when artwork moves under it.
  - A group with pointer actions cannot be ungrouped until they are removed.
  - Deleting a layer or an input deletes its pointer actions. Copies of a layer do not get them, and for actions of this artboard a placed one is a single layer. Up to 128 per artboard. Not in animated SVG.
- The window's preview is the real player running the compiled project. Every edit is one undo step (Ctrl/Cmd+Z works in the window).
- Renaming a state or input keeps its transitions; deleting one deletes them. Deleting a clip leaves its states in the rest pose; in a layer, such a state shows what is below.
- Limits: one machine per artboard and 64 inputs. The main states and each layer can have 64 states and 256 transitions. A crossfade lasts up to 60 seconds. Animated SVG exports a single clip, without the state machine.

`src/animation/state-machine.ts` holds the format, validation and `StateMachineRun` (state and inputs, without clocks or drawing); the player adds time (`src/player/playhead.ts`), pointer handling (`src/player/pointer.ts`, with hit testing in `render.ts`), crossfades and events. `src/animation/layers.ts` puts one clip's channels over other values; the timeline and SVG export show single clips without layers.

Focused acceptance: `node --test tests/state-machine.test.ts tests/clip-layers.test.ts tests/pointer-actions.test.ts tests/state-machine.browser.test.ts tests/clip-layers.browser.test.ts tests/pointer-actions.browser.test.ts`.

### Components

Place one artboard inside another to reuse it, for example a wheel or an eye. Editing the original artboard changes every copy.

- In Setup, choose the artboard under **Place artboard…** in the Artboards panel, or right-click its preview and choose **Place in this artboard**. The copy lands in the middle of the view, scaled down if it is larger than the artboard. It is one layer: move, scale, fade, duplicate, reorder, key or rigidly bind it like a group.
- The inspector's **Component** section sets what it **Plays**. A clip has **Speed**, **Start at** and **Loop**. A state machine has **Speed** and its inputs. The rest pose has no settings. **Edit original** opens the source artboard.
- Its time runs on while the outer clip loops, so a one-second wheel keeps turning evenly inside a 2.5-second drive. While scrubbing it follows the playhead. The player continues it through clip changes and after a main clip that plays once; `seek` moves it too. An SVG export shows its position at each second of the exported range, so the export repeats without a jump only if the range fits the component's loops.
- If the source artboard has a state machine, the copy can play **State machine** instead of a clip, and does so when newly placed. Each copy then runs on its own, with its own pointer actions, so a button reacts by itself wherever it is placed.
  - The inspector lists the source's inputs. **Follows …** connects one to an input of the same kind on this artboard: a trigger fires along, and an on/off input takes over the value at the start and at every change. This artboard's inputs come from your page, its own pointer actions or a further artboard around it. To react here to a click on the copy, add a pointer action for its layer.
  - It runs in the player and in the State machine window's preview. The stage and SVG exports show the clip of its first state, without layers. `seek` does not move it; starting the state machine over restarts it too.
  - Renaming or deleting an input of this artboard keeps its connections valid. The source's state machine and connected inputs cannot be deleted or renamed while a copy uses them; the message names the copy.
  - “The artboard” in the source's pointer actions means its painted parts here, so its empty parts do not block what is behind them.
- Content outside the source artboard's edges is cut off. Components can contain components, up to 8 levels deep and 1000 copies in total, but no artboard can end up inside itself.
- An artboard or clip that is in use cannot be deleted. A component's current state, clip events and bones are not available from outside, and a component cannot be weight-bound or ungrouped.
- Files store a group without children and `component: {artboardId, clip, loop, speed, start, states?: {links: [{from, to}]}}`. `src/scene/components.ts` holds the rules, `src/runtime/components.ts` the shared evaluation, `src/player/playback.ts` the running state machines; the stage, player and SVG exporter draw the frames in `AnimationPreview.components`.

Focused acceptance: `node --test tests/components.test.ts tests/component-states.test.ts tests/components.browser.test.ts tests/component-states.browser.test.ts`.

### Color and draw-order channels

Select a layer in Animate, choose **Fill color**, **Stroke color** or **Draw order** as the channel, set the value and use **Key channel**.

- Color works on shapes whose authored fill or stroke is a solid color, including weighted shapes. Groups, gradients and missing paints are rejected. Opacity written into the original color stays as authored. Colors mix per sRGB channel, and their curves cannot overshoot.
- Draw order counts layers forward (positive) or back among the layer's siblings: 1 puts it in front of the next layer. Layers without keys keep their order. It always switches at its key, and crossfades switch halfway. To move a whole limb, key the group that holds it. Layers in different groups cannot pass each other. A layer with draw-order keys cannot be grouped or ungrouped until those keys are removed.
- Keys store numbers: color tracks (`fill`, `stroke`) use `0xRRGGBB` as a whole number, and `order` uses whole layers with stepped easing. Older editors and players reject these channels.
- `src/scene/color.ts` reads and mixes solid paints. `evaluateAnimationValues` adds `fill`, `stroke` and `order` to a frame only where they differ from the artwork, and `drawOrder` (`src/animation/preview.ts`) sorts siblings for the stage, player and exporter.
- SVG cannot restack elements over time, so animated SVG exports contain one copy of a moving layer for each place it visits and show one at a time. Files grow with the size of that layer and the number of places.

Focused acceptance: `node --test tests/look-tracks.test.ts tests/look-tracks.browser.test.ts`.

## Editable project files (step 12)

**Save project** downloads `<project-name>.rigleaf.json` containing every artboard; **Open project** restores the whole project without reimporting original SVGs. Both work locally without an account or backend. Opening replaces the project, not merges it or creates an undo entry. An SVG chosen with **Open** is imported as artwork. An animation exported for the player can't be opened; use the project file it came from. Rig guides are opened with **Import guide**. A failed open explains why and retains the current project/view. Local recovery below supplements these explicit files; it is not an independent backup.

The current format is JSON with `format: "rigleaf-project"` and `version: 2`, separate from the playback asset (`rigleaf-runtime`, step 14). Version 1 single-artboard files are strictly validated and migrated on opening; subsequent saves use version 2.

| Field | Stored data |
| --- | --- |
| `name`, `activeArtboardId`, `nextArtboard` | Project name, active board reference, and monotonic board ID allocator |
| `artboards[]` | Stable board ID/name, original filename/source as untrusted text, independent document, and paused editor context |
| `artboards[].document.scene` | Normalized hierarchy, stable IDs, authored paths/affines, paints, gradients, clipping, shape keys, placed artboards, visibility, and locks |
| `artboards[].document.rig` | Stable-ID rest bones with influence and IK settings, and separate retained manual Pose matrices |
| `artboards[].document.bindings`, `weightedBindings` | Rigid offsets/inverse binds and fixed weighted samples, palettes, automatic-weight settings, corrected influences, and warnings |
| `artboards[].document.clips`, `ids` | Authored clips, keys and events, and node/bone/clip allocator counters/reservations |
| `artboards[].document.stateMachine` | Optional states, inputs, transitions, layers and pointer actions |
| `artboards[].editor` | Setup/Pose/Animate, selections, overlays, expanded groups, camera, selected clip/time, FPS, speed, and loop setting |

Original XML and metadata are never mounted. Opening reconstructs only validated normalized data; it does not regenerate samples, normalize weights, rebind artwork, reset Pose, or evaluate clips into authored state. Playback always opens paused. Undo/redo history, active gestures/tools, selected timeline keys/mesh vertices, brush preferences, panel widths, cached meshes, and evaluated poses are not serialized; new edits begin a fresh history.

`src/project/codec.ts` validates bounded untrusted JSON and returns immutable typed data. Invalid references/cycles, unsafe paints/resource strings, malformed normalized geometry, duplicate IDs, invalid influences/keys, and unsupported versions reject with actionable errors before replacing the workspace. Version dispatch explicitly supports validated version 1 migration and canonical version 2; missing or future versions reject rather than being guessed or silently repaired. Do not edit the version to force a file open.

Validation budgets: 32 MiB UTF-8 / 16 Mi characters, 96 JSON nesting levels, one million values, four million cumulative string characters (original SVG sources total at most two million), and 65,536 characters per metadata field. Projects allow up to 256 artboards, with document budgets cumulative across boards: 10,000 scene nodes, 100,000 path commands, 256 bones and clips, 8,192 tracks, 100,000 keys, 4,096 clip events, 10,000 bindings, and 50,000 reserved IDs. A shape can have 32 shape keys. Weighted bindings retain the existing 1,024-sample/64-ring limit, with 16,384 samples globally and bounded cumulative quadratic topology work. Board IDs are project-wide; artwork, bone, and clip IDs are scoped to their board. Out-of-budget projects reject explicitly rather than being truncated.

The workspace keeps every project savable. An imported SVG that this format cannot store (for example, cumulative size/geometry budgets, oversized metadata, out-of-range coordinates, or singular transforms) is blocked. An import that would open a new board shows a `project-limit` report; filling an empty board or placing artwork is rolled back with a status message. Every committed edit is checked against the whole-project codec; an edit that would make any artboard unsavable is rolled back with an explanatory message and does not clear redo.

Focused acceptance: `node --test tests/project.test.ts tests/project-document.test.ts tests/editor-project.browser.test.ts`. The browser authors a weighted arm with corrected weights, a rigid hand, retained Pose and clip keys, downloads/reopens it, compares geometry/IDs/editor context, and rejects broken references/cycles/versions/unsafe paints while preserving the previous document. `.proof/project-reopened.png` records the reopened surface. This file is editable project storage; use **Export** for files to put on a page.

## Local autosave and recovery (step 13)

`src/project/autosave.ts` keeps one working-copy checkpoint in IndexedDB (`rigleaf-local-project`, database version 2, `checkpoints` store, `latest` key). Each write also stores the open project under its local id in the `projects` store and updates a small `recent` index (latest 12; older entries are deleted) in the same transaction. The **Projects** window (logo button, or **Open a project** on the empty canvas) starts a new project, opens a project file, or reopens a recent project; switching first flushes the previous project's pending checkpoint (if that write fails, an in-app dialog offers to discard and switch, or Cancel to stay and download with Save), and recent projects are validated through the project codec before they are published. The trash button beside a recent project deletes it from this browser after an in-app confirmation (Escape or Cancel keeps it): one transaction removes the stored project and its index entry, and clears the reload checkpoint if it belongs to that project. The open project cannot be deleted. The deletion runs after queued autosave writes, so a pending write cannot bring the entry back. Downloaded files are unaffected. The record contains the validated project JSON, a timestamp, the project's local ID and name, and a token that tells edits from view changes. No account, backend, network upload, or localStorage fallback is involved.

- Completed artboard, artwork, rig, binding, weight, clip, undo, and redo edits queue immutable whole-project snapshots with a 300 ms debounce. Snapshots are captured at completion, not from a later timer that could see a drag/field/candidate preview. Serialized writes coalesce newer pending work; an older in-flight write cannot overtake the latest queued snapshot.
- The footer reports **Autosave pending**, **Autosaving**, **Autosaved locally**, or **Autosave failed**, and **Changed in another tab** after a conflict. “Saved” means the IndexedDB transaction completed, not merely that a request was queued. An aborted/failed write leaves the previous completed checkpoint intact.
- Startup loads and validates the checkpoint through the step-12 project codec before publishing it. Recovery restores authored data and its saved edit context, with fresh history and paused playback. Explicit import/open intent wins over a late startup read. Invalid or incompatible recovery data is reported, not mounted or silently repaired.
- Selection, camera, mode and playhead changes are saved too, with the same 300 ms debounce. They do not count as edits: they create no undo step and never block another tab. Uncommitted previews and running playback are never recovery state.
- Storage denial, blocked upgrades, quota/transaction failures, or corrupt recovery data produce a persistent visible warning. Editing and **Save project** remain available. A later completed edit may attempt a new checkpoint; there is no automatic retry loop. If the database itself could not be opened, or its connection was lost, reload the tab first.
- Visibility loss and page exit attempt to flush already-completed snapshots, but browser termination can cancel pending work. Reload/crash recovery guarantees only the **last completed autosave**, not a pending 300 ms debounce or an active gesture.

Storage belongs to this browser profile and exact origin (including hostname and port). Clearing site data, private-session cleanup, eviction, or changing the dev-server origin can remove or hide recovery data. Each tab remembers its project's ID in `sessionStorage` and reopens that project on reload; a new tab, or one whose project was deleted, opens the most recently saved one. Selecting layers or zooming in one tab never affects another. If another tab changes or deletes the same project, an outdated tab stops autosaving instead of overwriting it and offers **Keep my version as a new project**. Changes are not merged. While autosave is failing, leaving the page asks first if it holds edits that are neither saved nor downloaded.

Focused acceptance: `node --test tests/autosave.test.ts tests/editor-autosave.browser.test.ts`. Browser acceptance recovers a rigged/weighted keyed arm after reload, verifies an interrupted preview is not restored, aborts a real IndexedDB write and recovers the prior checkpoint, and denies IndexedDB access while still downloading a project. Screenshots: `.proof/autosave-recovered.png` and `.proof/autosave-failed.png`.

## Runtime asset compiler (step 14)

`src/runtime/asset.ts` compiles a validated `ProjectFile` into a playback-only JSON asset. The editor's Export window (step 18) and the player (step 15) use it.

- `compileRuntimeAsset(project)` reads the project and returns a frozen, validated asset that shares no structure with it; the project is never mutated.
- `encodeRuntimeAsset(asset)` validates and serializes (exact numbers, including `-0`). `decodeRuntimeAsset(source)` parses untrusted JSON under the project character/byte/depth/value budgets and validates it.
- `evaluateRuntimeClip(asset, artboardId, clipId | null, seconds, loop?)` (null = rest pose) returns the same `AnimationPreview` as the editor, through the shared `evaluateAnimationValues`, plus the frames of placed artboards.

Schema (`format: "rigleaf-runtime"`, versions 1 to 3). The compiler writes the lowest version that fits: 1 by default, 2 when clips have events, 3 with IK, shape keys, placed artboards, a state machine, color or draw-order tracks. Later versions only add fields. A file that uses a field its version does not have is rejected.

```text
{ format, version, name, artboards: [ {
    id, name,
    scene: { width, height, viewBox{minX,minY,width,height}, preserveAspectRatio,
             root: Node, clipPaths: [{id, units, display, transform, shapes:[{transform, commands, clipRule, visible}]}],
             linearGradients: [{id, units, transform, x1, y1, x2, y2, stops:[{offset, color, opacity}]}] },
    rig: { bones: [{id, name, parentId, length, restLocal, ik?: {targetId, bend: 1|-1, mix?: 0–1}}] },
    bindings: [{nodeId, boneId, inverseBind, bindWorld}],
    weightedBindings: [{nodeId, boneIds, inverseBinds, parts:[{fill, opacity, layer?, gradient?, contours:[[{point{x,y}, influences:[{bone, weight}]}]]}],
                        spacing?, automatic?, manual?}], // these three together, only for hand-painted weights
    clips: [{id, name, duration, tracks:[{target: "bone"|"artwork", id, property, pivot?: {x,y}, keys:[{time, value, easing?}]}], // also "ikMix" (0–1, bones with ik), "fill"/"stroke" (0xRRGGBB), "order" (whole layers, stepped) and "shape:<id>" (0–1) on artwork
             events?: [{time, name}]}],
    stateMachine?: { initial, inputs, states, transitions, layers?, pointers? } } ] }
Node = { id, name, kind: "group"|"path", transform, opacity, visible, paint, clipPath, children | commands,
         component?: {artboardId, clip, loop, speed, start, states?: {links: [{from, to}]}},
         shapes?: [{id, name, commands}], keepBoundsWhenHidden? }
```

Coordinates, matrices, paints, path commands, easing and clip semantics are exactly those of the editable project (`[a,b,c,d,e,f]`, y-down, radians, absolute seconds, rest-default TRS with QR residuals). Bone poses come only from clips and artwork/bone defaults are the rest locals. Omitted: original SVG, filenames, `sourceId`/`sourceKind`, locks, scene title/description, transient pose, bone influence, binding warnings, allocator IDs, and all editor context. Spacing, automatic-weight settings and manual-correction keys are kept only for hand-painted artwork. Validation reuses the project codec's reference, hierarchy-cycle, binding, normalized-influence, topology and clip checks. Event times are sorted clip seconds within `[0,duration]` and names are nonempty text up to 160 characters. Equal times preserve authored order. The editable project and the runtime asset share a cumulative limit of 4,096 markers.

Focused acceptance: `node --test tests/runtime.test.ts` checks that compiling leaves the project byte-identical, the asset contains no editor-only fields, encode/decode is stable, the decoded asset matches editor-preview rig poses, artwork transforms/opacity and weighted contours exactly at equal timestamps (play-once and loop, including pre-roll and post-end), and that wrong formats/versions, editor fields and broken references are rejected.

## Standalone browser player (step 15)

```sh
npm run player   # http://127.0.0.1:2138/player/
```

`player/index.html` is a plain HTML page (no framework) that loads `.proof/arm.rigleaf.json`, or `?src=<url>`, or a file picked with **Open asset**. The server script writes that example asset from `scripts/arm-asset.ts`: the weighted-arm rig (a weighted arm, a rigid hand with a gradient fill and stroke, a translucent marker, and two two-second clips, **Bend** and **Raise**), built as a project in Node and compiled with `compileRuntimeAsset`. This asset does not come from the editor UI.

`src/player/player.ts` (`AnimationPlayer`) uses the runtime modules, `playback.ts` (clips and state machines), `playhead.ts` (time and crossfades), `pointer.ts` (pointer actions) and `render.ts` (Canvas 2D). No editor or UI framework code is bundled.

```ts
const player = await AnimationPlayer.load({ canvas, src: 'arm.rigleaf.json', fit: 'contain' }); // or source / asset
player.play('Bend', { loop: true }); player.pause(); player.seek(0.5); player.setSpeed(0.75);
player.setLoop(false); player.setFit('cover'); player.resize(400, 300); player.destroy();
```

- **Loading** accepts exactly one of `src`, `source`, or `asset`. The abort signal cancels the fetch. Network, HTTP, asset validation, and initial frame failures reject the load. Frame errors after load arrive as the `error` event. Options include `artboard`, `clip` (ID or name), `autoplay`, `loop`, `speed`, `fit`, `pixelRatio`, and `background`. Without `clip`, the artboard's state machine runs, or else its first clip; an artboard without either draws its rest pose. A null background keeps the canvas transparent. `reducedMotion: 'ignore'` allows autoplay under reduced motion.
- **Timing:** absolute clip seconds from the shared evaluator. Loops wrap to `[0,duration)`; play-once clamps and stops on the final frame. A frame step is capped at 0.1 s, so a hidden tab or stall resumes where it stopped instead of jumping ahead. Hidden pages get no rAF callbacks.
- **Layout:** `contain`/`cover`/`fill`/`none` (1 artboard unit = 1 CSS px), centered. A `ResizeObserver` and a `devicePixelRatio` media query keep the backing store at CSS size × ratio. A canvas with no author CSS size gets its initial CSS size pinned, so the DPR backing store cannot grow it.
- **Rendering** uses Canvas 2D and clips artwork to the fitted artboard. Group and path opacity apply after compositing their contents. Local clip shapes use their own fill rules and combine as a union. Static linear gradients draw in gradient space, with a scratch mask for strokes. Weighted parts use the editor's `smoothPath` outlines and material-gradient patches.
- **Cleanup:** `destroy()` is idempotent. It cancels rAF, disconnects observers and listeners, frees scratch canvases and clears the canvas; later calls throw.

Weighted gradient patches overlap slightly and the outline trims the finished mesh once, so no seams show, also with translucent stops.

Focused acceptance: `node --test tests/player.browser.test.ts` (Chromium, DPR 2). It checks that no editor or third-party requests are made and that the backing store is CSS size × 2. It checks that playback advances, that the canvas stays transparent, and that seeking shows the rest arm, the −60° elbow bend, the rigid hand following and the animated marker opacity at the expected pixels. It also checks loop wrap, the play-once final frame, resizing both through the viewport and through `resize()`, `destroy()` stopping and clearing, and the 404 and wrong-format load errors. Other tests in the file check bent gradients for seams in all three engines, and overrides of IK targets and IK blend. Screenshot: `.proof/player.png`.

## Player controls and integrations (step 16)

```sh
npm run package:player   # build packages/player (dist + types), typecheck examples as a consumer, print size
npm run player           # also serves /examples/html/, /react/, /svg/ and /kitchen/ on port 2138
```

The full integration guide and API table are in `packages/player/README.md`. It covers plain HTML, React, precedence, hidden/offscreen behavior, reduced motion and the poster fallback.

- **Shared evaluation:** `ClipEvaluator.sample` returns absolute TRS/opacity values; `evaluate` now builds its matrices from them. `blendClipValues` blends two samples linearly (unwrapped rotation). `evaluateAnimationValues` is the shared deformation path, and `evaluateAnimationPreview` is that path applied to one clip sample. The runtime exposes `sampleRuntimeClip` and `evaluateRuntimeValues`. The editor, `evaluateRuntimeClip` and the player all run through the same function, so crossfade and overrides add no second animation path.
- **Crossfade** uses linear weights over the given duration. The outgoing clip keeps its clock and loop mode until a new fade interrupts it, at which point the current blend becomes the fixed outgoing pose. When scale signs differ, magnitudes blend and the sign changes at the midpoint. Seeking or `play(clip)` cancels the fade. A play-once target emits `animationEnd` after the fade finishes.
- **Overrides:** precedence is override > layers, topmost first > crossfade blend > clip > rest, per bone property, applied before skinning.
- **State machines and layers:** `fire`, `setInput` and `resetStateMachine` control the state machine. `play(clip)`, `setClip` and `crossFade` leave it. `playLayer` plays a clip over everything else and `stopLayer` fades it out. A player with a running state machine stays ready for inputs after a play-once clip ends.
- **Events:** `play`, `pause`, `loop`, `animationEnd`, `crossFadeEnd`, `clipEvent`, `stateChange`, `input`, `error`. `stateChange` reports a new state and its layer; `input` reports a trigger or on/off input sent by the page or the pointer. Use `clipEvent` for named markers authored in a clip. It carries the clip ID, marker name, and authored seconds. See the [player API](packages/player/README.md) for seek, loop, and crossfade semantics.
- **Package:** `@rigleaf/player` (`packages/player`, linked into `node_modules` as a `file:` dev dependency for the examples) exports `.` and `./react`, with React as an optional peer. Declarations are emitted by `tsconfig.player.json`.
- `npm run package:player` prints the size of the core bundle, which includes the shared runtime validator and deformation geometry. Step 21 records it with load time and frame cost. Physical phones are not measured yet.
- **Example asset:** the arm's bones are named `upper` and `forearm`.

Focused acceptance: `node --test tests/clips.test.ts` covers blend endpoints, midpoint, unwrapped turns, clamping and mismatched targets. `node --test tests/player-integration.browser.test.ts` runs the plain HTML example built against `dist/`:

- an override beats the clip track and clearing it restores the clip;
- an unknown bone gives an actionable error;
- a crossfade starts on the previous pose and completes with `crossFadeEnd`;
- an override applies on top of Raise;
- `loop` and `animationEnd` fire, and the offscreen clock is suspended and resumes;
- unsubscribed handlers go silent;
- `destroy` stops, clears and refuses reuse;
- reduced motion gives no autoplay but a static frame, and explicit play still works.

It also runs the React example under StrictMode: clip prop updates, a poster plus `HTTP 404` for a missing asset, and destroy on unmount. Screenshot: `.proof/player-react.png`.

## Fixed-rate SVG baker (step 17)

`src/export/bake.ts` turns a runtime asset clip into a self-contained SMIL SVG, plus a static poster. The editor's Export window (step 18) uses it.

```ts
bakeAnimatedSvg(asset, { clip: 'Bend', fps: 30, loop: true, precision: 3, idPrefix: 'rigleaf', artboard? });
bakePosterSvg(asset, { clip: 'Bend', time: 0 });   // clip omitted/null = rest pose
bakeSampleTimes(duration, fps);                       // the regular grid; the baker adds key times
```

- **Sampling:** frames are evaluated with `evaluateRuntimeClip`, the same evaluator the editor and player use. Fixed-rate sampling includes the regular grid, every key in the selected range, the key and loop times of placed artboards, and the exact endpoints. At a stepped key, two values share the key time. The interval ends on the previous value and the next interval starts on the new value. Animation elements share the same timeline.
- **Loop and play-once:** the last sample is the unwrapped pose at the duration. A loop uses `repeatCount="indefinite"` and restarts on the first value, matching the runtime's half-open `[0,duration)` wrap. Play-once uses `fill="freeze"` and holds the final frame.
- **Deforming art:** weighted parts become one `<path>` each. Their `d` values are `smoothPath` outlines with one M, one C per sample and a Z, so the command topology is identical at every sample and browsers interpolate between them.
- **Rigid art and groups:** these keep their authored path data unless shape keys change it; then `d` is animated. Color keys animate `fill` and `stroke`. A pivot adds a final `translate`. Their evaluated local matrix is animated as `translate`, `rotate`, `scale` and `skewX` (additive `animateTransform` components). The decomposition is exact at each sample, rotation is unwrapped between samples, and opacity uses `<animate>`. Anything that doesn't change is written statically. Static attributes hold the first frame, so renderers without SMIL show a valid pose.
- **Structure and paint:** document order follows the scene (stacking), and layers with draw-order keys get one copy per place, with `display="none"`, effective paints, strokes and dashes. Local clip paths and linear gradients go into `<defs>`. Every ID starts with `<idPrefix>-` and references are rewritten, so several baked SVGs with different prefixes can be inlined in one page. There are no scripts, `<style>` elements, `href`s or external resources. With `shrinkToFit`, the root element has a `style` attribute with sizing hints.
- **Weighted material gradients:** approximated by one least-squares affine material frame per sample, animated as `gradientTransform`. The runtime/editor triangle patches can change topology between poses and so cannot be baked as compatible paths. Strongly bent gradient meshes therefore differ from the player inside the shape; the outline itself is exact at each sample.
- **Precision:** path coordinates are rounded to `precision` decimals (default 3). Transform coefficients keep extra precision so small viewport scales survive export. Geometry interpolates linearly over continuous intervals.

Focused acceptance:

- `node --test tests/bake.test.ts` checks:
  - the sample instants;
  - that every baked `d` sample has the same command letters and is within 5e-4 of the evaluator's outline at each sample time;
  - that the rigid hand stays a transform animation recomposing to the evaluated matrix (< 2e-3), with play-once ending on the final pose;
  - prefixed IDs with no dangling references and no external or active content;
  - posters equal to the evaluated frame;
  - clear errors for an unknown clip or an unsafe prefix;
  - weighted material gradients getting an animated frame.
- `node --test tests/bake.browser.test.ts` renders the baked SVG paused with `setCurrentTime` against the exact poster frame at the same clip time, in the same renderer at 2×. It measured coverage-normalized alpha error ≤ 0.03% at samples, the loop boundary (2 s → frame 0) and the play-once final frame (3 s → frame at 2 s). Between samples (0.5167 s, 1.35 s, 1.99 s, 2.5167 s and play-once 1.0167 s) it measured ≤ 0.22%. Limits are 0.5% at samples and 2.5% between them; between samples up to about 1.1% of common opaque pixels shift colour where interpolated edges overlap. The report is in `.proof/bake-fidelity.json`. The test also confirms that two inline instances have no ID collisions, that the standalone file parses with no unsafe elements, and that it animates with JavaScript disabled while making no requests beyond itself (`.proof/arm-bend.svg`, `.proof/arm-poster.svg`, `.proof/bake-standalone.png`).

Playback in Firefox and WebKit, inside `<img>`, and with the reduced-motion poster is recorded in step 20 below.

## Editor export workflow (step 18)

**Export** (header, next to Save) opens the Export window (`src/editor/export-controls.ts`). Opening it finishes any pending field and pauses playback, then compiles a snapshot of the current project with `compileRuntimeAsset`. Exporting only reads that snapshot, and the browser test confirms Save project returns identical bytes before and after.

- **Interactive JSON:** downloads `<project>.rigleaf-runtime.json` with every artboard and clip. The preview and embedding example start on the active artboard and selected clip, falling back to the first clip or rest. If the artboard has a state machine, the embed code starts that instead of a clip. The preview is a still image.
- **Animated SVG** (active artboard; disabled when it has no clips) has these settings. Open **Advanced** for range, sampling and viewBox:
  - **Clip and range:** start/end seconds, baked as the SVG timeline; a loop repeats the range.
  - **Playback:** loop or play-once (holds the last frame).
  - **Samples per second:** 30/60.
  - **Geometry quality:** coordinate precision Draft 0.1 / Standard 0.01 / High 0.001 artboard units. Draft and Standard also write compact files (`outlineTolerance`, see step 19): bending outlines may be off by 0.3 or 0.1 pixels at the chosen output size, or at 1000 px for smaller ones. High keeps every outline sample.
  - **Output:** width/height and viewBox.
  - **Poster time:** follows the start of the range until you choose a time inside it.

  The summary shows file and gzip size, sample count, poster size, and measured interpolation error in artboard units. The preview is the baked SVG itself, animating in an `<img>`. The export runs in a worker and replacing settings or closing the dialog cancels the previous bake. **Download poster SVG** writes the frame at the chosen poster time with the same framing and precision.
- **Embedding:** the SVG snippet uses `<picture>` with a `prefers-reduced-motion: reduce` poster source. The JSON snippet imports the browser build at `./rigleaf-player/index.js`. Build it with `npm run package:player`, copy the full `packages/player/dist/` directory as `rigleaf-player/` beside the HTML and JSON, and serve the files over HTTP.
- **Errors:** invalid inputs, such as a malformed viewBox or an out-of-range time, are shown inline and disable Download.
- **Defaults and names:** Playback starts from the timeline's **Loop** setting; a choice made in the Export window is kept for that clip. The window warns if the chosen range contains no animation. Multi-board SVG and poster names include the board name.
- **Settings:** SVG settings are remembered for each artboard and clip during the session. **Keep proportions** links width and height. The previews show the animation and the poster on a light checkerboard, and **Copy code** copies the embed snippet. **On a web page** decides whether SVG code pasted into a page shrinks to fit narrow spaces or keeps its size. Export reopens on the last downloaded SVG clip unless you switch animation clips. **Reset settings** restores the current clip's defaults. Export distinguishes animation and poster deformation warnings from playback accuracy. Select **View at** to inspect the layer and pose. SVG checks the baked range and poster; JSON checks authored keys and sampled times across weighted clips. Sampling cannot rule out problems between checks.
- **Baker options:** `start`/`end` set the range. `width`/`height`/`viewBox` and `shrinkToFit` set the framing, also for posters. `bakeFidelity` measures the interpolation error.
- **Examples:** `npm run player` also writes `.proof/arm-bend.svg` and `.proof/arm-poster.svg` and serves `/examples/svg/`, a no-JavaScript `<picture>` with the reduced-motion poster. The HTML and React player examples use that baked poster.

Focused acceptance: `node --test tests/bake.test.ts` covers range offsets, framing, range and viewBox validation, and fidelity decreasing with rate. `node --test tests/editor-export.browser.test.ts` opens the acceptance arm project file in the editor and runs the whole export from the UI:

- the JSON export decodes and contains no editor data;
- an SVG at 60/s, play-once, high quality and 640×480 has 121 compatible samples, `fill="freeze"` and the chosen header, with fidelity shown below 0.1;
- a broken viewBox blocks download;
- the poster has no animation;
- the project is byte-identical after exporting.

It then confirms the downloaded JSON plays in the standalone player page, the SVG deforms with JavaScript disabled while making no requests beyond itself, and the poster renders a static bent frame. With the exported files in `/examples/svg/`, `<picture>` picks the animation normally and the poster under reduced motion. Screenshot: `.proof/editor-export.png`.

Cross-engine playback, including SVG inside `<img>`, is recorded in step 20 below.

## SVG optimization (step 19)

`BakeOptions.tolerance` (artboard units) enables adaptive sampling in `bakeAnimatedSvg` and `bakeSvgWithFidelity`. The opacity tolerance defaults to 1/255. In the editor, choose **Sampling → Adaptive (smaller file)** and set **Allowed error** (artboard units, default 0.05).

- **Error measure:** the same as `bakeFidelity`. It is what SVG `calcMode="linear"` shows: rigid nodes interpolate their translate/rotate/scale/skew components, composed through interpolated parents, and weighted outlines interpolate their sample points. Geometry is measured as the largest artboard-unit distance from the exact evaluator (rigid-path bbox corners, every outline sample), and opacity as the largest local opacity difference. Coordinate rounding (geometry quality) comes on top and is not counted.
- **Adaptive refinement:** clip keys and range endpoints divide the timeline into spans. An interval is retained when the measured geometry and opacity errors fit the tolerances at a grid eight times denser than the chosen rate across the span. Animated colors may differ by at most 2 of 255 levels. Failed intervals split until they pass or reach the subdivision or work budget. An unattainable tolerance blocks download and reports an error.
- **Redundant samples:** held spans retain their endpoints without probing. Other spans keep only the tested intervals needed to represent their motion. Without `outlineTolerance`, all sampled attributes share key times, including the two samples at a step boundary.
- **Not measured:** weighted material-gradient frames share the chosen samples but are not part of the error measure, since their per-sample frame is already approximate.
- **Fidelity:** the estimate covers checked times, excluding coordinate rounding and color. The Export window shows the measured deviation and a **Versus fixed rate** row with the size and deviation of each output.

### Compact files

`BakeOptions.outlineTolerance` (artboard units; also for posters) makes files with bending artwork much smaller. Without it the output is unchanged.

- **Fewer curves:** deformation needs hundreds of outline samples, drawing does not. `src/geometry/outline-fit.ts` picks a few samples shared by all frames and fits one cubic between each pair by least squares. Curve parameters come from the rest outline, so the fit is linear in the samples: interpolating two fitted frames equals fitting the interpolated outline, and the tolerance also holds between frames. Corners always stay, and every frame has the same commands.
- **Tolerance:** the largest distance between both outlines, checked at four points per sample in every frame, including coordinate rounding and the artwork's scale. `BakeFidelity.outlineDeviation` reports it; the Export window shows it as **Bending outlines**. It comes on top of the interpolation error.
- **Less repetition:** relative path commands, nine significant digits for transforms, no transform parts that stay neutral, and no samples inside a held value (such elements have key times of their own).

Teapot from `examples/kitchen/`, 30/s, precision 2, tolerance 0.1 of 1000 units. All three clips bend the spout:

| Clip | Full | Compact | Full, gzip | Compact, gzip |
| --- | --- | --- | --- | --- |
| Idle | 3,120 KB | 250 KB | 1,168 KB | 85 KB |
| Simmer | 1,186 KB | 110 KB | 433 KB | 37 KB |
| Whistle | 2,372 KB | 231 KB | 827 KB | 74 KB |

### Adaptive sampling results

The arm's Bend clip (2 s; continuous eased motion; precision 3; measured with `bakeFidelity`):

| Output | Samples | Size | Max deviation (artboard units) |
| --- | --- | --- | --- |
| Fixed 30/s | 61 | 125,830 B | 0.076 |
| Fixed 60/s | 121 | 248,297 B | 0.019 |
| Adaptive 60/s, tolerance 0.1 | 63 | 130,052 B | 0.081 |
| Adaptive 30/s, tolerance 0.25 | 51 | 105,930 B | 0.247 |
| Adaptive 30/s, tolerance 0.005 | 241 (refined) | 495,521 B | 0.0048 |

Continuous eased bending leaves little to remove. Held or linear sections compress far more: a hold clip keeps no samples inside its 1-second hold.

Focused acceptance: `node --test tests/bake.test.ts` checks adaptive Bend (60/s, tolerance 0.1). It confirms there are fewer samples and fewer bytes than fixed rate, endpoints at keyTimes 0 and 1, and identical path command letters. It also interpolates the baked document itself (SMIL linear over its own `keyTimes`/`values`) at arbitrary intermediate times every 0.00731 s, which are not planner check points. The on-curve outline points and the hand's bbox corners stay within tolerance + 0.002 (rounding), and endpoints are exact. A hold clip has no samples inside the hold, is within tolerance at intermediate times, and a tight 0.005 tolerance adds samples beyond the fixed rate.

`node --test tests/bake.browser.test.ts` compares intermediate adaptive renders and the loop boundary with the exact poster frames. It also checks native stepped transform/opacity playback and disabled clip definitions. `node --test tests/editor-export.browser.test.ts` checks the size comparison, rejection for an unattainable tolerance, the generated HTML embedding snippet, and clip events through authoring, reopen, export and playback. Screenshot: `.proof/editor-export-adaptive.png`.

## Compatibility and fidelity (step 20)

`node --test tests/compat.browser.test.ts` (part of `npm run test:browser`) runs the same checks in Playwright's Chromium, Firefox and WebKit and writes per-engine measurements to `.proof/compat-results.json`. Install the engines once with `npx playwright install chromium firefox webkit`.

### Supported SVG matrix

| Feature | Import + editor | JSON player | Baked SVG / poster |
| --- | --- | --- | --- |
| Paths, basic shapes, nested groups, affine transforms, viewBox | Yes | Yes | Yes |
| Solid fill/stroke, both fill rules, caps/joins/miter | Yes | Yes | Yes |
| Group and path opacity (compositing preserved), opacity keys | Yes | Yes | Yes (animated) |
| Static linear gradients (`userSpaceOnUse`/`objectBoundingBox`, `gradientTransform`, solid stops) on unbound or rigid art | Yes | Yes | Yes |
| Linear gradients on weighted art (material frame) | Yes | Yes | Yes (animated `gradientTransform`, approximate per sample) |
| Local static clip paths (direct shapes/paths, both units, transforms, `clip-rule`, union of shapes) on unbound or rigid art | Yes | Yes | Yes |
| Clipping on weighted art | Imports; binding rejected | — | — |
| Dashed strokes | Imports; weighted binding rejected | Yes (rigid/unbound) | Yes (rigid/unbound) |
| Rigid bone motion | Yes | Yes | Yes (`animateTransform`) |
| Weighted deformation | Yes | Yes | Yes (path `d` samples, fixed topology) |
| Stepped / linear / cubic keys | Yes | Yes | Stepped native; linear/cubic sampled within the measured error |
| Clip events | Yes | Yes (`clipEvent`) | Not represented (no scripting) |
| Two-bone IK | Editor | Yes | Yes (sampled) |
| Shape keys | Editor | Yes | Yes (path `d` samples) |
| Color keys | Editor | Yes | Yes (animated `fill`/`stroke`) |
| Draw-order keys | Editor | Yes | Yes (one copy per place) |
| Placed artboards | Editor | Yes | Yes (state machines show their first state) |
| State machines and pointer actions | Editor | Yes | Not represented |
| `<style>` rules with `.class`, `#id` or tag selectors, or a combination such as `rect.a` | Yes (resolved on import) | Yes | Yes |
| `<use>` of a group or shape in the same file | Yes (imported as a copy) | Yes | Yes |
| Radial gradients, masks, filters, images, text/fonts, patterns, `<symbol>`, nested `<svg>`, other stylesheet rules, source animation | **Blocked** with an import report | — | — |
| Scripts, event handlers, external/data references, DTD/entities | **Blocked** (unsafe) | — | — |

The rows from two-bone IK to state machines are covered by their own tests, not by the cross-engine test below.

The test imports a source with a linear gradient and an `objectBoundingBox` clip (`ready`, one of each) in every engine's XML parser. It imports radial gradient, mask, filter, text, image and script sources, which block with error reports and execute nothing. Export rows use an asset with the weighted arm, the gradient-filled stroked rigid hand, and an animated-opacity, dash-stroked marker under a visible `objectBoundingBox` even-odd clip.

### Recorded results (2026-12-06, Windows 11 x64, Playwright 1.65.2)

Engines: Chromium 159.0.8154.6, Firefox 159.0, WebKit 27.2. Inline frames are paused with `setCurrentTime` and compared at 640×480 against exact poster frames. Alpha comes from white/black background captures. The table shows the maximum of four cases: a sample time, two times between samples, and the loop boundary.

| Check | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| Inline SVG, max coverage-normalized alpha error (limit 0.025) | 0.0020 | 0.0020 | 0.0020 |
| Inline SVG, max share of opaque pixels > 3 RGB levels (limit 0.025) | 0.0128 | 0.0127 | 0.0128 |
| Two inline instances (`idPrefix` differs): unique IDs; alpha / RGB difference (limit 0.01) | yes; 0.00007 / 0.0040 | yes; 0 / 0 | yes; 0 / 0 |
| SVG in `<img>` animates (pixel change between 350 ms captures) | 7.7% | 7.7% | 7.7% |
| `<picture>` example, reduced motion → poster, otherwise animation (JS disabled) | Pass | Pass | Pass |
| JSON player, desktop 900×700 @2×: plays, seeks | Pass | Pass | Pass |
| JSON player, mobile emulation: plays, seeks | Pixel 7 (2.625×) Pass | Not available | iPhone 14 (3×) Pass |
| JSON player under reduced motion: no autoplay, seek works | Pass | Pass | Pass |
| Import matrix (supported ready; unsupported blocked, nothing executed) | Pass | Pass | Pass |

The RGB share between samples comes from interpolated edges inside opaque overlaps, such as the hand stroke over the arm. A sample time is exact (0 RGB). The pose-difference sanity check stays above 0.05 alpha in every engine. Stepped keys are exported but not in the cross-engine fixture. Their native playback is checked in Chromium only (`tests/bake.browser.test.ts`).

Not verified: Safari itself, Firefox for Android, and physical mobile devices. WebKit is Playwright's WebKit build on Windows, and mobile rows use Playwright device emulation (viewport, DPR, touch and user agent), not real hardware or mobile GPUs. Firefox has no Playwright mobile emulation. Record those results here when they are run.

### Testing on real devices

```sh
npm run device-test
```

This prints an address for phones and computers on the same Wi-Fi. The page shows placed buttons, the weighted arm and both kinds of SVG embedding, measures playback, and has a checklist with steps for touch, scrolling, rotation, zoom, app switching and reduced motion. **Send results** saves the answers, browser version and measurements to `.proof/device-results/` on the computer. If nothing arrives, allow Node.js through the computer's firewall for private networks.

While it runs, the page is visible to everyone on that network; no other project file is. `.proof/device-test.html` is the same page as a single file for hosting elsewhere. There it shows the results as text to copy. Record outcomes here only from actual devices; `tests/device-test.browser.test.ts` checks the page itself in emulation.

### Embedding several SVGs on one page

Every baked ID carries `BakeOptions.idPrefix` (default `rigleaf`). Inlining two exports with the same prefix duplicates IDs (invalid HTML), and `url(#…)` references for clips and gradients resolve to whichever definition comes first. For different exports this draws the wrong clips and gradients. Give each inline copy a distinct `idPrefix` (as the test does), or embed the files with `<img>`/`<picture>`, which isolates each document. The editor Export window always uses the default prefix, so prefer `<img>`/`<picture>` for several editor exports on one page.

## AI assistant

**Ask AI** opens a window with a conversation on the left and the real `AnimationPlayer` on the right (`src/editor/assistant-controls.ts`). Answers are lists of changes applied to a copy of the project. The document changes only on **Apply**, which is one undo step (`ArtworkWorkspace.replaceDocument`).

- **Accounts.** `scripts/assistant.ts` runs the user's installed `claude` and `codex` programs, which keep the sign-in themselves; Rigleaf never reads a token. Sign-in runs `claude auth login` or `codex login` and shows the address they print. API keys in the environment that starts `npm run dev` are passed on to these programs.
- **Requests.** `npm run dev` puts a small loopback server in front of esbuild. `/api/assistant/` answers only requests addressed to `127.0.0.1` or `localhost` and sent by that same page. Prompts travel through stdin and files, never as arguments. Both programs start in an empty temporary folder: Claude without any tools, Codex in its read-only sandbox with shell and web search off. Closing the window or pressing Stop ends the program.
- **Prompt.** Every request is self-contained: `ai/ASSISTANT.md`, the recipe sections of `ai/RIGGING.md` and `ai/ANIMATION.md`, the layer list with coordinates, the imported SVG up to 60,000 characters, two pictures (coordinate grid; up to 42 shapes by name) and the last 12 messages.
- **Changes.** `src/ai/changes.ts` runs each change through the editor's document commands, the recipe engine and the project codec. New shapes go through the normal SVG importer. A refused change leaves the project as it was; refused changes are sent back once for correction. Switching a change off applies the others again from the open project.
- **Motion.** Recipe keys without an easing get curves that keep their speed through the key and slow down only where the value turns around, holds or ends, also across the seam of a loop (`flowing` in `src/ai/animation-recipe.ts`). `framingWarnings` in `src/ai/pictures.ts` reports when a clip carries artwork out of the picture. Warnings on pending changes are shown in the list and sent along with the next message, so “fix that” works.
- **Limits.** Claude's text and changes appear while they are written; Codex delivers its answer in one piece. The assistant cannot edit the points of an existing path, shape keys, state machines, placed artboards, or color and draw-order keys, and sees only the names and lengths of clips it did not write in the same conversation. A new skeleton replaces the old one and removes the clips made for it. The conversation is not saved.

`npm run ai` (`scripts/ai.ts`) rigs and animates from the command line, for AI agents that work in a terminal. `inspect` prints the layers and writes pictures with coordinates, `rig` builds a skeleton from a recipe, and `animate` adds clips. An existing output file is replaced only with `--force`. The recipe formats are in `ai/RIGGING.md` and `ai/ANIMATION.md`; `tests/ai-recipes.test.ts` covers them.

`tests/ai-changes.test.ts` covers the changes and the reply parser. `tests/assistant.browser.test.ts` runs sign-in, preview, apply, undo and the request checks against a stand-in program (`tests/assistant-cli.ts`), so no test uses a real account.

## Performance and release (step 21)

### Measured performance

`node --test tests/performance.browser.test.ts` (last in `test:browser`, by itself, so that other tests do not slow it down) checks sizes, then load and frame time per profile, and writes `.proof/performance.json` when all budgets hold. Measured on 2026-12-25 on an Intel Core i5-14600K (20 threads), 32 GiB, Windows 11 (10.0.26300), Node 24.24, Playwright 1.65.2. Mobile rows are Playwright device emulation; the Pixel 7 row adds Chromium's 4× CPU throttling as a rough mid-range phone stand-in. No physical phone has been measured.

**Sizes:**

| Artifact | Bytes | gzip | Budget (gzip) |
| --- | --- | --- | --- |
| Player core (`dist/index.js` + shared chunk) | 145,175 | 52,857 | 72 KiB |
| Arm runtime JSON | 6,808 | 1,291 | 4 KiB |
| Arm baked SVG, 30/s, 61 samples | 125,830 | 30,695 | 48 KiB |
| Arm baked SVG, adaptive 60/s, tolerance 0.1 | 130,052 | 36,010 | — |
| Arm poster SVG | 2,064 | 766 | — |
| 17-arm stress JSON (16 extra weighted arms) | 70,643 | 1,944 | — |

The player build drops Clipper (≈99.5 KB minified), which the shared geometry code imports for stroke-outline unions that playback never runs. The project codec's validators add ≈26 KB and are the obvious place to save size later.

**Load and frame cost** (640×480 canvas; load = `AnimationPlayer.load` from a blob URL; frame = mean of 240 `seek` calls across Bend after warm-up, main-thread CPU for evaluation + Canvas 2D calls, GPU raster excluded; p95 in parentheses):

| Profile | Load (ms) | Arm frame (ms) | 17-arm frame (ms) |
| --- | --- | --- | --- |
| Chromium 159 desktop 1× | 9.9 | 0.12 (0.2) | 1.20 (1.6) |
| Chromium 159 desktop 2× | 10.1 | 0.12 (0.3) | 1.19 (1.5) |
| Chromium 159 Pixel 7 emulation, CPU 4× | 46.1 | 0.67 (1.1) | 5.87 (7.4) |
| Firefox 159 desktop | 6 | 0.30 (1) | 1.74 (3) |
| WebKit 27.2 desktop | 21 | 0.19 (1) | 1.73 (2) |
| WebKit 27.2 iPhone 14 emulation | 22 | 0.21 (1) | 1.80 (2) |

Firefox and WebKit round timers to 1 ms, so their p95 values are coarse. Budgets, set after measuring: load ≤ 100 ms, arm frame ≤ 1 ms and 17-arm frame ≤ 8 ms on desktop, and arm frame ≤ 3 ms on the throttled Pixel 7 profile. They are regression alarms with at least three times the measured values, not promises for any device.

### Release acceptance

`node --test tests/release.browser.test.ts` (in `test:browser`) runs the docs.md §16 workflow as a fresh user in Chromium, with an empty profile and only file choosers, mouse and keyboard. It writes `.proof/release-results.json`, the exported files and screenshots to `.proof/release/`.

1. Import `fixtures/weighted-arm.svg` and draw shoulder → elbow → wrist bones (tips at (140,110) and (220,110)).
2. Bind the continuous arm with automatic weights and the hand rigidly to the forearm.
3. Pose the elbow to 60°, then correct weights with one brush stroke. It records one undo step and raises 12 of 116 vertices, which stay normalized with ≤ 4 influences.
4. Animate the straight-to-bent `Bend` clip. Frame 60 matches the manual pose within 1e-3.
5. Save, then open the file in a second fresh context. Stage, frames and the re-saved document are identical.
6. Export JSON, an animated SVG (61 samples, deviation 0.004) and a poster. The project bytes are unchanged after exporting.
7. Outside the editor, the JSON plays in the standalone player (rest and bent frames differ, same-origin requests only). The SVG animates with JavaScript disabled and requests only itself. The poster is static and bent.

**Accessibility checks (Chromium 159):**
- Every displayed control in 13 editor, Export, dialog and player states has a computed accessible name, and both pages declare `lang`.
- Keyboard: Tab reaches Import SVG, Save and Export, and Enter activates them. Escape closes the Export window, the import report and the project-error dialog, and focus returns to the opener.
- This test found a bug, now fixed: editor shortcuts, including Escape and Delete, used to act on the document behind an open Export or Projects window. They now stop at any open modal dialog.
- Not checked: screen-reader output, colour contrast, and complete keyboard-only authoring. Bones and weights still need a pointer on the stage.

**Error-handling checks:**
- A blocked import (`<script>`) shows the code, location and fix, and keeps the previous artwork. Nothing runs.
- A truncated or invalid project file shows the parser message and keeps the document; the next save is unchanged.
- The player given HTML, an invalid asset or a 404 shows a `data-error` status, creates no player and leaves the canvas transparent. A broken file chosen during playback keeps the previous animation running.

### Schemas, demo assets and examples

- `schemas/rigleaf-project.schema.json` (v2, legacy v1) and `schemas/rigleaf-runtime.schema.json` (v1–v3) are JSON Schema draft 2020-12. `tests/schemas.test.ts` validates the arm project, the arm asset, an events asset and a legacy v1 project, as well as hand-painted weights, IK, color and draw-order tracks, shape keys, placed artboards, state machines and pivots. It also confirms that invalid documents fail both the schema and the codec. Schemas cannot express references, cycles, invertibility, weight normalization, ordering or the cumulative budgets; the codecs are authoritative.
- `examples/assets/` holds the generated demo set from `npm run demo:assets`:
  - the editable project and runtime JSON;
  - Bend loop and adaptive SVGs, a play-once Raise SVG and a poster.

  `tests/demo-assets.test.ts` fails if they are stale. `weighted-arm-editor.rigleaf-project.json` is the project saved by the release acceptance run through the editor UI; open it with **Open**.
- Player API: `packages/player/README.md`. Examples: `examples/kitchen/`, `examples/html/`, `examples/react/` and `examples/svg/`, served by `npm run player`.

### Known limitations

- **Import:** radial gradients, masks, filters, images, text, patterns, `<symbol>`, nested `<svg>`, stylesheet selectors with combinators or conditions, source animation and scripts are blocked, with reports.
- **Weighted binding:** dashed or clipped art can't be weight-bound. Weighted deformation uses fixed contour samples. The inside of a bend closes to a sharp corner; a limb folded almost flat against itself can still leave a gap there, and the banner warns when it does.
- **Rigging:** IK covers two-bone limbs only; no longer IK chains, other constraints or tools for drawing new shapes.
- **Components:** a placed artboard's clip events and state changes are not sent to the page, and its state machine does not run on the stage or in SVG exports.
- **Baked SVG:** clip events, state machines and pointer actions are not represented, and two different exports inlined with the same `idPrefix` collide (step 20).
- **Verification gaps:** physical phones, Safari itself and Firefox for Android are not verified. Performance is measured on one desktop.
- **Autosave:** projects are stored per browser and origin. Concurrent edits are not merged; a stale tab can keep its version as a new project.

## Separate deformation proof

```sh
npm run proof
```

Open `http://127.0.0.1:2136/proof/`. Adjust bend (0–100°), contour quality, and raster scale; compare the two views, play the shared evaluator, or download a frame and a looping animated SVG. The standalone animation uses SVG animation elements, not the JavaScript player. Stop the loopback-only server with Ctrl+C. Generated bundles and verification artifacts live in ignored `.proof/`.

## Math prototype

- `src/math/affine.ts`: SVG-style affine multiplication, inversion, transforms, and points.
- `src/rig/skeleton.ts`: immutable rest skeleton, inverse bind matrices, and forward kinematics.
- `src/rig/skinning.ts`: per-pose skinning palette and numerical linear blend skinning.
- `fixtures/nested-hole.svg`: even-odd filled contour under translation, rotation, and nonuniform scale.
- `fixtures/stroked-arm.svg`: continuous stroked centerline with shoulder `(0,0)`, elbow `(80,0)`, wrist `(150,0)` and separate reference bones.

### Coordinate and pose contract

Matrices use SVG `[a,b,c,d,e,f]` with column vectors. `multiply(parent, local)` applies local first. Transforms use radians, translation × rotation × scale, and SVG's y-down coordinates.

Bones extend along local +x. Store bones parent-first; `parent` is an earlier array index or `null`. Invalid parents, cycles, duplicate IDs, nonpositive lengths, and singular rest matrices are rejected. `forwardKinematics` takes absolute local pose matrices, not deltas; omitting the pose evaluates rest. It never writes to the rest skeleton.

`restWorld`, evaluated bone world matrices, and inverse bind matrices use **skeleton space**. The word “world” there means the accumulated bone hierarchy, not stage world.

For artwork-local point `p`, the evaluated stage-world point is:

```text
sum(weight[i] * skeletonToWorld * poseWorld[i] * inverseBind[i] * artworkToSkeleton * p)
```

`artworkToSkeleton` is the bind-time mapping from artwork-local coordinates to skeleton space, including nested artwork transforms. `skeletonToWorld` places the rig on the stage. At rest the result equals `skeletonToWorld * artworkToSkeleton * p`, even if the two spaces differ. Build the palette once per artwork/pose, then reuse it for points.

The numeric skinning kernel requires 1–4 nonnegative finite influences summing to one (tolerance `1e-8`). It rejects invalid references or weights rather than silently normalizing them. Step 08 supplies automatic assignment, deterministic pruning/normalization, and fallback; step 09 adds normalized manual assignment, numeric correction and painting before invoking the same kernel.

## Shared geometry proof (step 02)

`src/geometry/contours.ts` fixes contour samples and their bone influences in rest space. `src/proof/scene.ts` explicitly normalizes the two known fixtures and supplies authored test weights; it is **not** an SVG parser or automatic binder. Both source fixtures are loaded independently for the browser's rest-fidelity comparison.

At each pose, the shared evaluator skins those same samples. `src/render/webgl.ts` triangulates the evaluated outer ring and holes with Earcut on every draw; it does not reuse potentially invalid rest-space diagonals. `src/geometry/svg.ts` serializes the same evaluated contours to `M/L/Z` paths with six decimal places and even-odd filling. The number/order of contour points never changes during an animation. Invalid self-crossings, touching rings, escaped/nested holes, and zero-length edges fail visibly instead of silently producing a different SVG.

### Stroke, quality, and supported-feature decisions

The proof's straight 28-unit round-capped source stroke is **expanded to a capsule outline in rest space**, then deformed as a fill. Its width and end caps deform with the artwork; width is not held constant through a bend. Smooth weight transitions can still pinch under linear blend skinning. The editor additionally outlines curved strokes and corner joins before weighting; this does not extend the older proof renderer's supported paints.

| Quality | Maximum rest edge spacing | Segments per semicircular cap | Maximum rest cap chord error |
| --- | --- | --- | --- |
| Draft | 8 local units | 8 | <0.270 local units |
| Fine | 2 local units | 32 | <0.017 local units |

These are finite polygon approximations, not recovered Bézier curves. Increased spacing quality cannot repair bad weights or folding. Quality is selected **before** sampling; changing it creates a different topology and rebuilds the proof animation.

Supported by this proof: opaque solid `#rrggbb` fills, simple outer contours with disjoint holes, affine nested transforms, and the specifically expanded straight stroke. Nonzero winding must be normalized into explicit outer/hole rings before this representation can consume it. Gradients and clipping are **not supported** in either proof renderer/export; neither are masks, filters, images, text, patterns, or external references. The editor, player and SVG exporter support more; see the [supported SVG matrix](#supported-svg-matrix). No artwork is rasterized for output.

The two-second proof samples an explicit straight → 90° bent → straight function at 60 samples/second (121 samples including the repeated endpoint). Every animated `d` has identical commands/coordinate counts and linear sample interpolation. This proves correspondence, not general clip baking, perfect curve preservation, or arbitrary animation support. Steps 17–20 cover the production exporter, posters, adaptive sampling and browser coverage.

### Acceptance checks and tolerances

`tests/geometry.test.ts` verifies rest identity (`1e-9`), nonfolding contours/holes over all proof samples and a 100° pose, loop closure, and cap approximation error. `tests/svg.test.ts` covers path topology, malformed values, XML-safe IDs/solid paints, and self-contained serialization.

The **Run fidelity checks** button measures independent browser SVG rasterization against WebGL for both qualities at 0°, 45°, 90°, and 100°, at 520×280 and 1560×840. It also compares rest contours against the original SVGs (excluding the separately labeled reference bones), and checks an in-between animated sample at 3×. Acceptance:

- Alpha coverage error `sum(abs(alphaA-alphaB)) / sum(max(alphaA,alphaB)) ≤ 2.5%`, normalized to visible artwork rather than empty viewport area. Different edge antialiasing is expected.
- Opaque interior RGB differences ≤2 per channel, with >1,000 common opaque pixels in each comparison.
- Hole probe stays transparent in both renderers at each checked pose.
- Half-sample geometric error <0.15 scene units against the exact evaluator.

The browser test exercises real controls, records 22 comparisons and 32 transparent-hole probes, checks XML/topology, and verifies native SVG animation with page JavaScript disabled. It saves measured browser/renderer details to `.proof/fidelity.json` and screenshots to `.proof/proof.png` and `.proof/animation.png`. Chromium uses software WebGL for repeatability; this is not a GPU performance benchmark or a Chrome/Firefox/Safari release certification.

## Safe SVG import (step 03)

`src/import/svg.ts` exports synchronous `importSvg(sourceText)` for browser TypeScript code. It uses an inert XML `DOMParser` and reconstructs an allowlisted, typed scene; it never inserts source DOM into the page or fetches linked resources. The API does not require the editor or WebGL.

```ts
import { importSvg } from './src/import/svg.ts';

const result = importSvg(sourceText);
if (result.status === 'ready') {
  console.log(result.scene.root); // Ordered, stable-ID groups and normalized paths.
} else {
  console.error(result.report); // Source location, reason, and suggested source fix.
}
```

`originalSource` retains the exact input separately from the normalized scene in **both** outcomes. Treat it as untrusted text, never as preview markup. Any unsafe, unsupported, or invalid content returns `status: 'blocked'`, `scene: null`, and actionable diagnostics. No partial scene or implicit lossy conversion is offered; fix/convert the source and retry. Non-rendering metadata can produce informational diagnostics without blocking.

### Imported scene contract

- `src/scene/types.ts`: ordered group/path nodes with deterministic generated IDs, separate original `sourceId`/name, explicit local matrices, local compositing opacity, visibility, and effective inherited paint. Duplicate original IDs do not collide. Persist generated IDs with the scene; they are reproducible for identical imports, not a cross-document identity scheme.
- `src/import/path.ts`: all SVG path commands normalize to absolute `M/L/C/Q/A/Z`; shorthand controls, arc flags, separate subpaths, closure, winding, and holes survive. Curves/arcs remain curves/arcs, not raster images or prematurely sampled polygons.
- `src/import/shapes.ts`: paths, rectangles (including rounded corners), circles, ellipses, lines, polygons, and polylines normalize into that path representation. An omitted rectangle or ellipse radius uses the other (SVG 2 `auto`). Zero-area geometry follows SVG behavior; zero-length stroked segments remain representable.
- `src/import/transforms.ts`: matrix, translation, scale, rotation/pivot, and skew lists; root viewBox mapping honors `none` or the nine alignments with `meet`/`slice`. Unitless/px and in/cm/mm/q/pt/pc lengths resolve at 96dpi. A single specified viewport dimension derives the other from the viewBox aspect ratio, as browsers do (checked against Chromium's intrinsic layout of the original source). With only a viewBox, browsers provide just an aspect ratio, so the editor uses the viewBox dimensions at scale 1; without a viewBox, SVG's 300×150 defaults fill any missing dimension.
- Solid named/hex/rgb/rgba/hsl/hsla paints, `none`, inherited `currentColor`, fill rules, fill/stroke opacity, stroke width/caps/joins/miter/dashes/offset, and local group opacity are preserved. Supported inline declarations override presentation attributes and respect `!important`; group opacity is not flattened into child fills. Display hiding and inherited visibility (including child visibility overrides) are normalized.

Groups' `visible` flag represents local display hiding; path flags additionally include inherited SVG visibility. Consumers must respect hidden ancestors. This permits `visibility="visible"` on a child of a visibility-hidden group while still hiding all descendants of `display="none"`.

Static local clipping is supported by **import, the editor, the JSON player and SVG exports**, not by weighted deformation or the deformation proof. `scene.clipPaths` stores normalized definitions; each node's `clipPath` is a validated normalized ID, never a URL. References accept plain local `url(#id)` (including quoted forms). Definitions support direct paths/primitives, `userSpaceOnUse` (default) or `objectBoundingBox`, definition/shape transforms, inherited `clip-rule`, and hidden clip geometry. Clip shape fill/stroke/opacity do not define masking alpha. A `<use>` directly inside a clip may reference one shape or path. Nested/chained clipping, groups/text inside clips, a `<use>` of a group, missing/wrong-type/ambiguous targets, external URLs, and data URLs block import. The stage assigns instance-unique DOM IDs and keeps native clipped hit testing; inspector bounds describe the underlying geometry, not a geometric intersection.

Static local linear gradients are supported by **import/editor display, rigid attachments, weighted deformation, the JSON player and SVG exports**. Definitions and stops are normalized into scene data; fill/stroke references resolve only validated local IDs and render with instance-unique DOM IDs. Weighted bindings capture the rest material frame and transport gradient paint with the mesh. External/data URLs, gradient inheritance/references, and unsupported gradient features reject rather than fetching resources or substituting a solid color. Clipping cannot deform, so a clipped ancestor still prevents weighted binding.

Readable layer names come from the Inkscape `label` attribute, after explicit accessibility/title labels. It is matched by its namespace `http://www.inkscape.org/namespaces/inkscape`, not by the XML prefix. Other Inkscape attributes, such as `groupmode`, are ignored. Labels are never inserted as markup. `examples/kitchen/art/teapot.svg` is the regression case for pupil/tongue clipping; the editor test adds layer metadata to it.

### Explicit limitations and safety

Radial gradients, masks, filters, images (including embedded data images), text/fonts, patterns, `<symbol>`, nested SVG viewports, source animation, unknown properties/elements, and foreign content **block import**. Stylesheets accept tag, `*`, `.class` and `#id` selectors, compounds such as `rect.a`, and comma-separated lists (with `!important`); at-rules, combinators, pseudo-classes and unsupported properties on used rules block. Text-only properties such as `font-family` are ignored because text is never imported. Values that turn an unsupported feature off, such as `filter: none`, are accepted. Bookkeeping that Inkscape, Affinity, Sketch, Figma and Illustrator add in their own namespaces is ignored, as is the content of `<metadata>`; scripts and handlers inside still block. Page-relative sizes on the outermost `<svg>` (`100%`, `1em`) use the `viewBox` size. The standard W3C SVG doctype, `xml:space`, `xml:lang` and `x`/`y` on the outermost `<svg>` are accepted because they do not affect the artwork. A local `<use>` becomes a group holding a copy of its target; loops, external files and expansions beyond 10,000 elements block. Scripts, event handlers, general resource/reference attributes, DTD/entity declarations, and processing instructions are rejected; only validated local clip, `<use>` and supported linear-gradient references resolve. CSS escapes/at-rules, comments in inline styles, variables/system paints, and non-scaling strokes are not supported. There is no network resolution or automatic skeleton detection; automatic weighting is a separate explicit Setup command.

Title/description become scene metadata; known Inkscape layer labels are normalized into names. Other non-rendering metadata and unused non-clipping definitions remain in `originalSource`, with reports where applicable; unsupported content inside them is still inspected. Other custom metadata namespaces/attributes are not advertised as supported.

Import limits: 2,000,000 source characters, 10,000 elements, 64 element levels, and 2,000 stylesheet rules. Individual path/list parsers also bound their inputs and command counts. Malformed XML, geometry, transforms, paints, and viewports never silently become default artwork.

This importer preserves a broader **editable path/stroke model** than weighted deformation supports. Weighted fills and expanded curved strokes use fixed vector-derived contour samples; dashes, clipping, and unimplemented paint features remain explicit limitations. The [supported SVG matrix](#supported-svg-matrix) lists what the player and exports support.

### Focused verification

```sh
npm run test:import
```

The browser harness recreates a preview only from normalized fields and compares it with known safe source fixtures: primitives, both fill rules/holes, nested transforms, viewport alignment/scaling, strokes, styles, group opacity, and static clipping. Coverage-normalized alpha error must be ≤1%; at most 0.5% of common opaque pixels may differ by more than 3 RGB levels. The layered teapot is checked at half/full resolution; other fixtures use 1×/2×. Security cases check blocked reports, zero execution, and zero resource requests, including malformed, ambiguous, cyclic, and external clip references. `tests/characters.browser.test.ts` checks character fidelity through real file import. `tests/editor.browser.test.ts` covers clipped hit testing; this command does not run it.

See [docs.md](docs.md) for requirements and [roadmap.md](roadmap.md) for individually requested steps.
