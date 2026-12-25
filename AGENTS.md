# Repository Guidelines

## Project Overview

Rigleaf is a pre-release local browser SVG rigging/animation editor with JSON/player and self-contained animated SVG exports. Roadmap steps 01–21 are complete; IK, shape keys, state machines, layers, components, pointer actions and the AI assistant were added after them. Steps 01–19 implement math/deformation proofs, safe import, artwork/history, skeleton authoring, rigid attachments with rest rebinding, automatic weighted contour deformation, manual weight correction, absolute-time clip evaluation, timeline authoring, versioned editable project files, IndexedDB autosave/recovery, a playback-only runtime asset compiler (`src/runtime/asset.ts`), and a framework-independent canvas player (`src/player/`) with crossfade, bone overrides, events, the `@rigleaf/player` package and a thin React wrapper, plus a fixed-rate self-contained animated SVG baker and static poster (`src/export/bake.ts`). The editor Export window (`src/editor/export-controls.ts`) downloads both exports and the poster; baked SVG can be fixed-rate or adaptive within an explicit error tolerance (step 19). Step 20 records Chromium/Firefox/WebKit compatibility and the supported SVG matrix (`tests/compat.browser.test.ts`, DEVELOPMENT.md). Step 21 adds performance budgets (`tests/performance.browser.test.ts`), JSON Schemas (`schemas/`), committed demo assets (`examples/assets/`, `npm run demo:assets`) the example project and page (`examples/kitchen/`, `scripts/example-kitchen.ts`, `npm run demo:kitchen`) and the end-to-end release/accessibility test (`tests/release.browser.test.ts`). Editor keyboard shortcuts stop at any open modal `<dialog>`.

Read `docs.md` for authoritative requirements and `roadmap.md` for scope and exit checks. Implement only the explicitly requested step or change, verify it, report limitations, and stop. Preserve the shared-contour contract: editor, player and baker draw the same evaluated geometry.

## Architecture & Data Flow

Deformation proof flow: `affine.ts` → `skeleton.ts` rest hierarchy/inverse binds and pose evaluation → `skinning.ts` palette → `geometry/contours.ts` evaluated contours → WebGL tessellation or SVG serialization. `proof/scene.ts` supplies explicit fixture data, not a parser or automatic binder.

Import flow: inert browser XML parsing → allowlist/security diagnostics → inherited paint and primitive/path normalization → `src/scene/types.ts` hierarchy. `importSvg` preserves raw `originalSource` separately. Unsupported/unsafe/invalid content returns a blocked result with `scene: null`; never mount original SVG or publish a partial scene.

Editor flow: file input → existing `importSvg` → `ArtworkDocument` immutable scene/selection/history → safe native SVG stage and ordered hierarchy → synchronized editable inspector. `main.ts` coordinates controls and tree expansion/focus; `stage.ts` owns camera/hit/gesture feedback; `panels.ts` owns layout; `timeline-controls.ts` owns clip/key/transport view state. Blocked imports retain the previous document/view. Never mount raw SVG or put camera/panel state in artwork.

Animation flow: `ArtworkDocument.clips` (authored keys) → `animation/clips.ts` `compileAnimation` (absolute seconds, unwrapped rotation, linear/stepped/cubic easing, loop endpoints) → `animation/preview.ts` shared frame (rest-default TRS × QR residual, then existing rigid/weighted evaluators) → `stage.setAnimationPreview`. Previews never write rest, Pose, or keys.

Playback/export flow: `ProjectFile` → `runtime/asset.ts` `compileRuntimeAsset` → `evaluateRuntimeClip`/`evaluateRuntimeValues` (the same evaluator as the editor preview) → `player/` canvas playback or `export/bake.ts` animated SVG and poster. `editor/export-controls.ts` bakes in `export-worker.ts` from a snapshot; exporting never changes the project.

Persistence flow: `ArtworkDocument.projectState()` + editor context → `project/codec.ts` (`encodeProject`/`decodeProject`, strict, writes v2, bounded) → download/open, and `project/autosave.ts` (serialized debounced IndexedDB checkpoint) → startup recovery through the same decoder. Opening never reimports `originalSource`.

- Matrices follow SVG `[a,b,c,d,e,f]`; column vectors, parent × local, radians, y-down.
- Bones are parent-first, with an earlier parent index or `null`, and extend along local +x. Poses are absolute local matrices, not deltas; omitted pose evaluates rest. Rest skeleton data is frozen.
- Bone `restWorld`/pose matrices are in skeleton space. Skinning applies `skeletonToWorld * poseWorld * inverseBind * artworkToSkeleton` before weighting. Rest evaluation must reproduce transformed undeformed artwork.
- Palette computation is per artwork/pose, outside vertex loops. The numeric skinning kernel requires 1–4 normalized influences; `weighted.ts` (automatic proximity weights, deterministic pruning/normalization/fallback) and `weight-edit.ts` (manual assignment, numeric edits, brush/smoothing) produce them before skinning.
- Rest contour sample order/count is fixed per quality. Runtime triangulation can change per pose; exported `M/L/Z` topology cannot. The deformation proof uses an expanded straight-stroke outline, simple outer rings/disjoint holes, opaque solid fills, and explicit affine transforms; gradients/clipping are unsupported.
- `assertSimpleShape` rejects folds/touching rings/escaped holes. Its quadratic validation is for small feasibility fixtures, not a production geometry engine.
- Imported scene paths preserve curves/arcs as absolute `M/L/C/Q/A/Z`, winding, and subpaths. Do not equate imported geometry with the narrower sampled-contour deformation proof.
- Imported node transforms stay local; the root includes authored root transform × viewBox mapping. Paint is effective/inherited, but compositing opacity remains local to preserve overlaps. Group `visible` reflects display hiding; path flags additionally resolve inherited visibility. Hidden ancestors still matter.
- IDs are generated deterministically in preorder; original IDs are separate and may duplicate. Persist normalized IDs rather than regenerating them on edits/save.
- Static clip definitions are normalized into `SvgScene.clipPaths`; `SceneNode.clipPath` is a validated definition ID or null. Only local clip references resolve; external/data/cross-document URLs and chained/nested clipping remain blocked. Render with instance-unique DOM IDs, never source IDs. Editor, player and SVG exports support clipping on unbound or rigid art; weighted binding rejects it.
- Inkscape label/groupmode metadata is allowlisted by namespace URI, not prefix. Labels become plain-text names; unrelated namespace attributes stay unsupported.
- `ArtworkDocument` is the authoritative edit/selection owner. Commands path-copy changed scene branches; geometry/paint/clip data stays shared. Gesture previews use the begin snapshot and cumulative artboard affine delta, conjugated through parent world transforms. Parent+child selection edits only selected roots.
- History restores scene and selection, is capped at 100 entries, and records once per drag/field/nudge gesture. Cancel/no-op/selection/camera actions preserve redo. New edits clear redo; generated IDs are never reused on undo branches.
- Effective hidden/locked ancestors protect edits; locked descendants protect group transforms/structural commands. Explicit visibility/lock management permits recovery. Group siblings only; reject cross-parent grouping or ungrouping clipped/translucent groups instead of silently changing compositing.
- `RigState` stores stable-ID rest bones separately from absolute local pose matrices. Rig coordinates equal artboard coordinates; imported scene transforms do not move the unbound rig. `authoring.ts` compiles parent-ID order to the existing skeleton/FK engine and caches immutable rest compilations.
- Setup edits rest while retaining local pose deltas; Pose edits pose only. Mode switches and skeleton visibility are view state, not commands. Artwork mutations/rig structure edits require Setup; Pose permits bone posing and artwork inspection.
- New child rest/pose locals start at the parent's tip. Length changes move directly connected child origins; reparent preserves both rest/posed world matrices. Delete removes a subtree. Missing/self/descendant parents and invalid lengths/transforms reject atomically.
- Artwork, rig, and binding maps share history snapshots including both selection types. One active artwork/bone gesture at a time; cancelling restores all domains. Bone and artwork selection are exclusive. Authored paths/paints stay unchanged when posing; evaluated DOM transforms move rigidly attached pieces.
- `RigidBinding` captures inverse bone bind world and evaluated artwork bind world. `evaluateRigid` computes desired world = bone world × inverseBind × bindWorld, then converts through the evaluated parent's inverse. Independently attached descendants must not double-inherit parent bone motion.
- Rest edits rebind affected attachments in the same command/preview from the begin snapshot, preserving visible Setup worlds. Bone deletion detaches driven art in place; undo restores both. Artwork transforms, duplication, grouping/ungrouping, and deletion must maintain attachment offsets/references.
- `WeightedBinding` stores fixed artboard-space contour samples, normalized influences, stable bone IDs and inverse rest binds separately from authored paths. `geometry/deformation.ts` samples closed `M/L/C/Q/A/Z` fills (winding-aware holes/islands) and expands straight or curved strokes into outlines (`geometry/strokes.ts`, caps/joins, unioned with Clipper); dashes and clipping reject binding. `rig/limb.ts` picks the bones for automatic weights, `rig/crease.ts` closes the inside of bends, and `geometry/material-gradient.ts` carries linear gradients with the surface. Evaluation skins fixed samples, validates contours, and retessellates valid poses; Setup returns stored samples. Rest edits refresh inverse binds in the same transaction as rigid rebinding.
- Weight corrections are Setup-only document commands/gestures. Numeric edits set the selected bone's absolute scalar and scale others proportionally (≤4 influences, nearest-segment fallback). Brush strokes derive from the begin snapshot and cumulative polyline resampled into fixed arc-length dabs (event-density independent; repeated passes accumulate), commit once, and cap at `MAX_WEIGHT_STROKE_POINTS`. Smoothing and stroke auto-smooth (`WeightBrush.autoSmooth`, changed vertices only) stay within one closed ring. The stage draws weighted outlines with `geometry/svg.ts` `smoothPath` (Catmull-Rom, fixed M/C/Z, corners from rest samples). Target mesh, vertex selection (cleared on topology change) and brush settings are editor view state.
- Pose scale/stretch is not inherited: `evaluateRig` places children at the parent's (stretched) tip but cancels the parent's per-axis pose scale (`toFrame`/`fromFrame`); delta, endpoint and reparent edits convert through that frame. Setup joint drags snap onto the parent tip within 8 screen px, which reconnects the child.
- `RigBone.ik` (optional `{targetId, bend, mix?}` on a limb's lower bone) is solved by `src/rig/ik.ts` inside `evaluateRig` in Pose only; stored poses and clip values stay unsolved. `compile` orders targets before their limbs and rejects cycles and overlapping limbs. Bend is relative to the upper bone's handedness. The bone-only clip channel `ikMix` (0–1, lower bone) replaces `mix` through `RigState.ikMix`, which only evaluated frames carry; `isUnitProperty` groups it with opacity for bounds and easing. Free-standing targets (`ikHandles`) never receive automatic weights and follow their character in transforms/copies.
- `RigBone.influence` (optional range/softness, artboard units) is explicit automatic-weighting reach; `setBoneInfluence` reweights every weighted binding in one command. Automatic settings fit each bone's range to the samples nearest it (× blend scale; `blend` 0 tighter … 0.5 recommended … 1 smoother), and the inverse-distance scale is the binding's median half-thickness, never sample spacing. `WeightedBinding.manual` lists hand-corrected `part:contour:vertex` keys; reweighting keeps them unless the user opts out.
- Stage keying in Animate keys only channels whose value changed; the first stage drag creates a clip; auto-key starts on. The timeline groups channels under named object rows (summary diamonds move all channels at a time), supports box select and Ctrl/Cmd+wheel zoom, and its graph editor draws curves with `sampleTrack` and edits key time/value and cubic handles through clip gestures.
- Import fills an empty active artboard, otherwise opens a new one; Place SVG (`placeScene`) adds a re-ID'd top-level group. Inactive artboards render as isolated data-URL image previews beside the active one (click to switch); right/bottom/corner handles resize the active board.
- Clips are scoped per artboard with explicit TRS/opacity tracks; keys are absolute local values. Rotation is unwrapped radians (UI degrees), so full turns are intentional. Play-once clamps to `[0,duration]`; loops wrap half-open `[0,duration)` with no inserted hold. Animation defaults come from authored rest locals via QR decomposition (shear kept as a residual), never from the transient Pose.
- Artwork channels `fill`/`stroke` (packed `0xRRGGBB`, solid authored paints only, mixed per channel) and `order` (whole sibling offsets, always stepped) are scalar tracks; pass `property` to `sampleTrack`/`insertSample` so colors mix correctly. Frames carry them only where they differ from the artwork; `drawOrder` is the single sibling sort for stage, player and baker. Baked SVG shows one copy of a moving layer per place it visits.
- The Setup-only Points tool edits one path: `geometry/path-edit.ts` converts commands to anchors and handles (Q/A become C only on an actual edit), `editor/path-controls.ts` owns the view-state point selection, and `ArtworkDocument` path gestures replace `commands` from the begin snapshot. `resampleWeightedBinding` rebuilds weighted samples and carries `manual` weights; a preview that cannot be sampled throws and leaves the last valid one. `geometry/arc.ts` is the only SVG arc conversion.
- Shape keys live on `PathNode.shapes` as outlines with the same M/L/C/Z command types as the base (`outlineCommands` aligns them, `followBase` carries base edits over). Weights are 0–1 `shape:<id>` artwork channels defaulting to 0. `blendShapes` produces `PreviewArtwork.commands` for plain paths; `rig/weighted-shapes.ts` moves weighted samples before skinning (`WeightedBinding.unshaped` is evaluation-only). The shape shown while editing is a derived view (`showingShape`), never document state.
- `ArtworkDocument.stateMachine` (one per artboard, optional in project and runtime files) links states to clip IDs; states and inputs are referenced by their unique names. `animation/state-machine.ts` owns validation and the clockless `StateMachineRun`; `AnimationPlayer` runs it when loaded without a clip and stops requesting frames while nothing moves. Machine `layers` and `playLayer` clips are applied bottom to top by `animation/layers.ts` (own channels only, pivots held where the values below put them); each clip in play has its own `Playhead`. `editor/state-machine-controls.ts` previews with that same player. SVG export ignores it.
- Optional named clip events are ordered by absolute seconds and share clip history and persistence. The runtime writes the lowest fitting version: v1, v2 with events, v3 with IK, shape keys, a state machine, color or draw-order tracks. The player emits `clipEvent` on forward crossings of the active clip, including loop boundaries. SVG exports preserve keyed poses and stepped transitions and use the worker-backed Export dialog for sampling and measured fidelity.
- Animate is `doc.animating` view state forcing Pose; `RigMode` stays `setup`/`pose`. Clip/key edits are document commands sharing history; scrubbing/playback/FPS/speed/key selection are view state. Animate always previews a clip (an empty rest clip when none exists). Bone deformation precedes artwork-local animation deltas; independently bound descendants do not double-inherit bone motion. Authored transforms must be invertible.
- `StateMachine.pointers` send inputs on pointer events over a layer (null node: the artboard). `player/pointer.ts` tracks the pointer and `CanvasRenderer.hit` finds the topmost painted layer in the last drawn frame; deleting a layer prunes its actions in `ArtworkDocument`.
- Components are groups with no children and `component: {artboardId, clip, loop, speed, start}`. `scene/components.ts` validates references, circles and nesting for both codecs; `runtime/components.ts` evaluates them on a root clock into `AnimationPreview.components`, which the stage (`setComponents`, single-frame baker markup), canvas player and baker draw. Never flatten them into the host scene. With `component.states` the player runs the placed artboard's state machine (`player/playback.ts`, one `BoardPlayback` per copy, passed on as `PlacedRuns`); elsewhere `placedClip` shows its first state. `states.links` connect host inputs to it, and `ArtworkDocument` keeps them in step with the host's inputs.
- AI assistant: `editor/assistant-controls.ts` keeps proposed changes as view state on a copy of the project; only Apply touches the document, through `ArtworkWorkspace.replaceDocument` (one undo step). `ai/changes.ts` is the single interpreter of a change and must go through document commands, recipes and the codec. `ai/ASSISTANT.md` is the live system prompt: change it together with `changes.ts`; the server also slices RIGGING.md and ANIMATION.md from `## Recipe format` to `## Checklist`. `scripts/assistant.ts` runs the user's `claude`/`codex` programs behind a same-origin loopback check; never pass user text as an argument or handle tokens. Tests use `tests/assistant-cli.ts`, never a real account.
- Projects are `format: "rigleaf-project"` JSON (v2 multi-artboard; v1 legacy reads): normalized scene, rig, bindings, weights, clips, allocator counters and live reserved IDs, and edit context; never history, gestures, evaluated poses, or panel sizes. Decoding is strict and bounded; v1 is validated and migrated on opening, other versions reject. Original SVG and metadata stay opaque text.
- Every document stays savable: imports the codec cannot store are blocked (`project-limit` report), and `ArtworkDocument.setCommitValidator` rejects and rolls back any committed command whose result would fail `encodeProject`, preserving redo.
- Autosave stores one latest checkpoint per origin (each tab reopens its own project on reload, falling back to the latest) plus, in the same transaction, the open project under its local id in a recent-projects library capped at `MAX_RECENT_PROJECTS` (Projects window: new, open file, open recent; switching flushes the previous project first and recents decode through the codec); snapshots are captured at command completion (never mid-gesture), writes are serialized latest-wins, and "saved" means IndexedDB transaction completion. Storage failure shows a persistent warning while Save project remains available.

Keep these boundaries separate: sanitizing importer, normalized scene, rig, shared geometry/timeline evaluator, rendering/hit testing, editor tools/history, project serialization, runtime compilation, SVG baking, and standalone player. The editor, player, and baker must reuse evaluated geometry rather than duplicate animation math. Keep rest data, authored keys, evaluated poses, and editor state separate. Runtime assets exclude editor state; exports never mutate projects. Engine/player remain framework-independent.

## Key Directories

- `src/math/`: affine coordinate math.
- `src/rig/`: skeleton evaluation, skinning, rig authoring, rigid/weighted binding, and weight correction.
- `src/import/`: inert XML boundary, diagnostics, paint/style parsing, simple stylesheet rules, `<use>` references, path/primitive and transform normalization.
- `src/scene/`: normalized editable scene and import result types, solid colors, component rules.
- `tests/`: numerical unit tests (`*.test.ts`) and Playwright browser tests (`*.browser.test.ts`).
- `src/geometry/`: contour sampling and checks, stroke outlines, gradients on bent art, point editing, shape keys, SVG serialization and outline fitting.
- `src/render/`: WebGL1 contour triangulation and drawing.
- `src/proof/`, `proof/`: fixture evaluation, fidelity measurements, and browser proof controls.
- `scripts/`: editor, player, proof and device-test servers, player packaging, demo generators, and the `npm run ai` command.
- `src/ai/`, `ai/`: assistant changes, protocol and rig/animation recipes; the prompts and guides given to AI assistants.
- `src/export/`: animated SVG and poster baker.
- `schemas/`: JSON Schemas for project (v2, legacy v1) and runtime (v1–v3) files; the codecs stay authoritative.
- `test_assets/`: character SVGs and matching rig guides for tests.
- `.github/readme/`: README screenshot and animated SVGs, made by hand from the kitchen example; no script or test refreshes them.
- `fixtures/`: SVG sources for math/proof and actual importer fidelity checks.
- `src/editor/`: plain TypeScript workspace coordination, artwork view/navigation, panel resizing, rig/binding/weight/timeline controls.
- `src/animation/`: clip evaluation, animation defaults/QR decomposition, shared preview frames, layers, state machines.
- `src/project/`: editable project schema, strict bounded codec, IndexedDB autosave.
- `editor/`: real workspace HTML and centralized theme/layout CSS.
- `src/runtime/`, `src/player/`: playback-only asset codec and the framework-independent canvas player (`react.ts` is the only React-dependent module).
- `packages/player/`, `examples/`: the `@rigleaf/player` package manifest/docs (built `dist/`, `types/` are ignored) and its plain HTML/React consumer examples.

## Development Commands

```sh
npm ci
npx playwright install chromium firefox webkit
npm run typecheck
npm run dev
npm test
npm run test:browser
npm run test:import
npm run test:editor
npm run proof
npm run player
npm run device-test
npm run package:player
npm run ai
npm run demo:assets
npm run demo:kitchen
npm run check
```

`dev` serves the workspace at `http://127.0.0.1:2137/editor/`; `proof` serves the separate deformation page at port 2136; `player` serves the player and examples at port 2138. `test:editor` checks types, the model/animation/project unit files, and every editor browser file; `test:import` checks types/import behavior. `check` runs types, all unit files listed in `npm test`, and all browser files listed in `test:browser` (see `package.json` for the exact lists). `package:player` builds `packages/player/dist` and `types`; `Dockerfile` builds a static copy of the editor without the AI assistant. No lint, formatting, coverage, or CI command exists. Generated bundles and verification artifacts are ignored under `.proof/`.

## Code Conventions & Common Patterns

Strict TypeScript with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and erasable syntax. Use ESM, explicit `.ts` import extensions, and `import type` for types. Functions/types use camelCase/PascalCase; modules have named exports. No async/state-management/dependency-injection framework is selected.

The workspace is plain DOM TypeScript. Keep scene/rig/binding snapshots immutable; route mutations through `ArtworkDocument`, not DOM attributes. Use shared gesture begin/preview/commit/cancel for continuous edits. Stage `select` takes an ID array; `updateScene` preserves camera/capture, `setRig` takes the current rigid and weighted binding maps as its fifth and sixth required arguments, and `setWeightEditing` publishes the weight tool context after `setRig`. Import `setScene` resets context. Build DOM with safe element/property APIs and `textContent`; never interpolate source metadata into markup. Theme values (colors, typography, spacing, sizes, radii, panel bounds) belong in `editor/theme.css`.

Pure numerical functions return results without mutating caller data. Skeleton construction copies/freezes rest data; invalid hierarchy, singular binds, mismatched poses, and invalid influences throw actionable `Error`s. Avoid per-influence matrix/point allocations.

The importer rejects unimplemented features rather than silently dropping them; preserve actionable reports and source locations. It resolves only validated local references: static clip definitions (direct shapes/paths, userSpaceOnUse/objectBoundingBox, transforms and clip-rule), linear gradients, and `<use>` of a group or shape (imported as a copy). `<style>` accepts simple `.class`, `#id` and tag rules only. No external URL resolution, custom DTDs/entities, scripts/handlers, radial gradients, or masks. Supported inline declarations override presentation attributes and respect `!important`; inherited `currentColor` paints resolve against each element's own `color`. Original XML and metadata remain untrusted text. Project files and autosave checkpoints are untrusted input: validate through the codec before publishing anything. Export work must reuse the shared evaluator; SVG baking requires compatible path topology across samples.

## Important Files

- `README.md`: project overview. `DEVELOPMENT.md`: actual setup, coordinate contracts, commands, and current limitations.
- `package.json`, `package-lock.json`, `tsconfig.json`: scripts, pinned dev tooling, strict compiler settings.
- `src/math/affine.ts`, `src/rig/skeleton.ts`, `src/rig/skinning.ts`: numerical core.
- `tests/math.test.ts`: current numerical acceptance checks.
- `fixtures/nested-hole.svg`, `fixtures/stroked-arm.svg`: feasibility inputs.
- `src/geometry/contours.ts`, `src/geometry/svg.ts`, `src/render/webgl.ts`: shared contour proof pipeline.
- `src/proof/main.ts`, `proof/index.html`, `scripts/proof.ts`: interactive proof entry points.
- `tests/geometry.test.ts`, `tests/svg.test.ts`, `tests/proof.browser.test.ts`: step-02 acceptance checks.
- `src/import/svg.ts`, `src/scene/types.ts`: public browser import boundary and normalized scene/result contract.
- `src/import/path.ts`, `shapes.ts`, `transforms.ts`, `paint.ts`: canonical geometry and effective presentation.
- `tests/import-geometry.test.ts`, `tests/import.browser.test.ts`, `fixtures/import-primitives.svg`: parser, fidelity, and security acceptance.
- `examples/kitchen/art/teapot.svg`: also the layered character regression; importer/editor tests cover its clipped pupils/tongue, and safe Inkscape metadata added in the editor test.
- `editor/index.html`, `editor/theme.css`, `editor/workspace.css`, `src/editor/main.ts`: actual workspace surface and theme.
- `src/editor/stage.ts`, `src/editor/panels.ts`, `scripts/editor.ts`, `tests/editor.browser.test.ts`: view/navigation, resizers, server, and UI acceptance.
- `src/editor/document.ts`, `tests/editor-document.test.ts`, `tests/editor-edits.browser.test.ts`: scene commands, parent-space math, protected editing, gesture history, and end-to-end editing checks.
- `src/rig/authoring.ts`, `src/editor/rig-controls.ts`, `tests/rig-authoring.test.ts`, `tests/editor-rig.browser.test.ts`: stable rig schema/evaluation, Setup/Pose controls, structural history, and actual bone drawing/reset acceptance.
- `src/rig/binding.ts`, `src/editor/binding-controls.ts`, `tests/rigid-binding.test.ts`, `tests/editor-binding.browser.test.ts`: shared rigid transform/rebind math, Setup attach/detach UI, binding-aware commands/history, and no-pop pose/rest regressions.
- `src/geometry/deformation.ts`, `src/rig/weighted.ts`, `tests/weighted-binding.test.ts`, `tests/weighted-document.test.ts`, `tests/editor-weighted.browser.test.ts`, `fixtures/weighted-arm.svg`: contour sampling, automatic weights, weighted evaluation/rebind, and the acceptance arm.
- `src/rig/weight-edit.ts`, `src/editor/weight-controls.ts`, `tests/weight-edit.test.ts`, `tests/editor-weights.browser.test.ts`: manual/numeric/brush weight correction, its inspector, and elbow-correction acceptance.
- `src/animation/clips.ts`, `src/animation/authoring.ts`, `src/animation/preview.ts`, `tests/clips.test.ts`, `tests/animation-preview.test.ts`: clip evaluation, rest defaults, and shared preview frames.
- `src/editor/timeline-controls.ts`, `tests/timeline.test.ts`, `tests/editor-timeline.browser.test.ts`: Animate mode, clip/key commands, transport, and straight-to-bent acceptance.
- `src/project/types.ts`, `src/project/codec.ts`, `tests/project.test.ts`, `tests/project-document.test.ts`, `tests/editor-project.browser.test.ts`: editable project schema, validation, hydration, and save/reopen acceptance.
- `src/project/autosave.ts`, `tests/autosave.test.ts`, `tests/editor-autosave.browser.test.ts`: IndexedDB checkpoint, ordering/failure behavior, and reload recovery.
- `src/runtime/asset.ts`, `src/player/player.ts`, `src/player/render.ts`, `tests/runtime.test.ts`, `tests/player.browser.test.ts`, `tests/player-integration.browser.test.ts`: runtime asset codec, player, and their acceptance.
- `src/export/bake.ts`, `src/editor/export-controls.ts`, `tests/bake.test.ts`, `tests/bake.browser.test.ts`, `tests/editor-export.browser.test.ts`: SVG baking, Export window, and fidelity checks.
- `src/editor/shortcuts.ts`: the catalog behind the Keyboard shortcuts window; update it whenever a shortcut changes.
- `packages/player/README.md`: the player API as implemented. Update it with any public API change.
- `docs.md`: product requirements and what is still open; the full player API is in `packages/player/README.md`.
- `roadmap.md`: the completed steps 01–21, later features, and what is not built yet.

## Runtime/Tooling Preferences

Use Node.js 24.x and npm. Native type stripping runs tests; `tsc --noEmit` separately checks types. Earcut (ISC) is the tessellation dependency and includes its own types; Clipper (`clipper-lib`, BSL-1.0) unions stroke outlines and is dropped from the player build. esbuild (MIT), Playwright (Apache-2.0), TypeScript, and Node typings are development-only. The workspace uses plain DOM modules. React is a development dependency for the player's wrapper and example, and an optional peer of `@rigleaf/player`. Keep future UI dependencies out of the engine/player.

## Testing & QA

Use `node:test` and `node:assert/strict`. `npm test` covers math, geometry, SVG serialization/import, artwork/rig commands/history, rigid/weighted binding, weight correction, clips/timeline/preview, project validation/hydration, and autosave ordering. Browser files cover proof, importer, workspace, editing, rigs, attachments, weighted deformation, weight correction, timeline authoring, project save/reopen, and IndexedDB recovery/failure. Other files cover IK, shape keys, state machines, layers, components, pointer actions, the assistant, runtime assets, the player, exports, schemas, compatibility, performance and release. Add each new test file to the lists in `package.json`. Install Chromium, Firefox and WebKit before browser checks. `test:editor` uses numerical invariants and actual file/mouse/keyboard actions; verify the surface visually. Test unbound artwork stays fixed and bound pieces follow without rewriting geometry; rest rebind, cancellation, detach and undo must preserve the appropriate visible worlds. Weighted rebind tests must check Pose results (Setup returns stored samples unskinned).

Current gates include numerical identity (`1e-9`), stable contour topology, holes/nonfolding geometry, fixture rest fidelity, and WebGL/SVG agreement at 1× and 3×. Coverage-normalized alpha error must be ≤2.5%, common opaque RGB differences ≤2, and half-sample point error <0.15 scene units. Browser measurements and screenshots are written to `.proof/`; see `DEVELOPMENT.md` for the method. No percentage code-coverage threshold is defined.

Importer QA preserves primitives/curves, nested placement, viewBox alignment, both fill rules/holes, strokes, style inheritance, and group opacity. Source/normalized previews compare at 1×/2× with ≤1% coverage-normalized alpha error and ≤0.5% common opaque pixels exceeding 3 RGB levels. Security tests require blocked, actionable reports, zero execution, and zero network requests. Import supports a broader editable model, not broader production-export claims.

This is not a general SVG support claim. `tests/compat.browser.test.ts` covers import, the player, inline/image SVG, multiple inline instances and reduced motion in Playwright's Chromium, Firefox and WebKit. Safari itself, Firefox for Android and physical phones are unverified; `npm run device-test` serves a page for checking them. Record actual browser/device results; never present plans as passing checks.

The release acceptance workflow is import arm → draw bones → bind rigid/weighted art → bend/correct weights → animate → save/reopen → independently play both exports. See `docs.md` sections 16–17.
