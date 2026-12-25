# SVG animation editor roadmap

[`docs.md`](docs.md) is the product brief. This roadmap breaks its build sequence into steps that can be requested one at a time.

To start, prompt **“Implement roadmap step 01 only.”** After each step, stop at its exit check, report what was verified and any limitations, and wait for the next prompt. A later step is not permission to start it early. Steps are ordered by dependency; the feasibility gate must pass before editor work starts.

**Steps 01–19 are implemented.** They include the deformation proof, SVG import, artwork and rig editing, weighted binding and correction, animation authoring, editable projects, local recovery, the runtime asset compiler, and the standalone Canvas 2D player. The player has crossfade, bone overrides, playback events, a typed `@riglf/player` package, and plain HTML and React examples. See `DEVELOPMENT.md` for commands and geometry limits. Step 17 adds the fixed-rate animated SVG baker and static posters (`src/export/bake.ts`, library API); step 18 adds the editor Export window (interactive JSON, animated SVG and poster, with size and fidelity feedback) and the poster/reduced-motion examples. Step 19 adds tolerance-based adaptive sampling and redundant-sample removal for baked SVG (Export window: Sampling → Adaptive).

**Editor upgrades before step 14** include vertical numeric scrubbing, connected-child stretching in Setup/Pose, spatial keyframe editing with visual easing, and direct Animate stage manipulation with a visible Auto-key toggle that starts on. Multi-artboard projects use editable format v2 and can read v1. Automatic-weight candidates support per-bone range and softness.

**Character compatibility and rig-guide import:** the twelve supplied `test_assets/characters` SVGs exercise normalized import/editor fidelity, including static local linear gradients and clipping. Versioned guides in `test_assets/rig-guides` import editable skeletons and explicit rigid targets; null targets remain skeleton-only. Weighted deformation additionally supports curved-stroke vector outlines and mesh-transported linear gradients. Clipping and production exports remain outside weighted support.

## Gate A — Prove deformation and bake compatibility

| Step | Scope | Exit check |
| --- | --- | --- |
| **01 — Rest and pose math** | Set up only the TypeScript prototype and focused test tooling. Create small SVG fixtures for a filled contour with a hole under nested transforms and a stroked arm with a two-bone elbow. Define artwork, skeleton, and world spaces; implement forward kinematics, inverse bind matrices, and numerical linear blend skinning. | Tests verify parent-child propagation, nested transforms, a known numerical bend, and rest-pose identity. No editor or production importer yet. |
| **02 — Shared geometry proof** | Establish fixed contour topology, map deformation samples to it, and draw the evaluated contours in a browser WebGL prototype. Serialize those same contours into standalone SVG frames and a short animated path proof. Choose centerline reconstruction or stroke outlines and document width/join behavior, quality tradeoffs, and the proposed gradient/clipping support boundary. | The hole and stroke survive the bend; rest and bent WebGL/SVG frames match within a recorded tolerance, including scaled views. Path command structures match across samples. If the proof fails, revise the representation before starting step 03. |

## Gate B — Import and rigid rigging

| Step | Scope | Exit check |
| --- | --- | --- |
| **03 — Safe SVG import** | Preserve original source separately; sanitize markup and normalize groups, paths, and supported primitives into stable-ID nodes with ordered children, explicit transforms, viewBox, fills, strokes, and opacity. Produce an actionable report for unsupported content; keep unverified gradients out of advertised support. Approved exception: static local clips are supported for import and editor display/hit testing only; export clip support stays unclaimed until step 20 verifies it in both outputs. | Fixtures preserve nested placement and holes. Scripts and event handlers cannot execute, external references are not fetched, and unsupported features are reported rather than silently discarded. |
| **04 — Workspace and selection** | Build the desktop editor shell with an original tokenized dark theme, hierarchy/artboard context, stage, inspector, and toolbar. Wire import, synchronized stage/tree selection, pan, zoom-to-fit, and resizable panels. Add timeline and export controls only when they work. | Open the editor in a browser, import a fixture, inspect its hierarchy, and navigate/select it from either surface. |
| **05 — Artwork edits and history** | Add multi-selection, transforms, duplication, deletion, grouping, renaming, reordering, visibility, and locking. Establish undo/redo with one history entry per continuous gesture, keyboard shortcuts, and clear tool feedback. | A transformed nested group can be edited and restored; hidden or locked items do not receive unintended edits. |
| **06 — Skeleton and Pose mode** | Draw root and child bones over the art; support selection of bones/joints, naming, length edits, reparenting, deletion, and cycle rejection. Separate Setup rest state from Pose state; add reset and a skeleton visibility toggle. | Draw a chain, pose a parent, observe the child follow, then reset without changing rest data. Undo structural edits. |
| **07 — Rigid binding and rebind** | Attach an element or group to a bone while preserving its offset and pivot. Define undoable rest-pose rebinding that preserves visible artwork and updates affected bind matrices; reuse the command for weighted bindings in step 08. | A rigid attachment follows a bone under nested transforms without bending or jumping on bind/rebind. Undo restores the previous binding. |

## Gate C — Weighted rigging

| Step | Scope | Exit check |
| --- | --- | --- |
| **08 — Weighted binding** | Integrate the proven deformation representation. Generate inspectable geometry with adjustable density, assign automatic weights by documented proximity, and normalize with deterministic pruning (at most four influences per vertex) and fallback. Surface poor-geometry warnings. | The acceptance arm bends across the elbow, resets to the undeformed original, and preserves visible geometry on rest-pose rebind. Tests cover normalization, fallback, and known skinning results. |
| **09 — Weight correction** | Bind the mesh/influence overlays to the selected bone. Add manual influence assignment, numeric editing, and painting with radius, strength, and smoothing. Make each stroke undoable. | Correct a visibly poor elbow bind with the controls, undo/redo the correction, and confirm the resulting weights remain normalized. |

## Gate D — Animation and editable projects

| Step | Scope | Exit check |
| --- | --- | --- |
| **10 — Clip evaluation** | Define named clips per artboard and tracks for bone position, rotation, and scale, plus artwork transforms and opacity. Evaluate from absolute seconds; define full turns, linear/stepped/cubic Bézier easing, and loop endpoints. Keep evaluated poses separate from rest data and authored keys. | Numerical tests cover interpolation, intentional full turns, deterministic seeking, and endpoint behavior without depending on the timeline UI. |
| **11 — Timeline authoring** | Add Animate mode, a frame display with configurable FPS, explicit key insertion, key selection/move/duplicate/delete, easing controls, clip duration, and scrub/play/pause/loop/speed controls. Keep playback separate from editing gestures. | Author a straight-to-bent clip, edit and undo its keys, and reach the same pose by scrubbing or playing to the same time. |
| **12 — Project file round trip** | Implement a separate versioned editable format with stable IDs, original SVG, normalized scene, rig, weights, clips, and relevant editor metadata. Add explicit download/open, bounded validation, migration handling, and actionable errors. | Save/reopen the authored arm without pose or ID drift, and reject broken references, cycles, and unsupported versions. |
| **13 — Local autosave and recovery** | Add IndexedDB or equivalent autosave, save status, and interrupted-session recovery. Keep the workflow account-free and backend-free. | Reload after edits and recover the last completed autosave. Show a clear error if storage fails while leaving explicit download available. |

## Gate E — JSON asset and standalone player

| Step | Scope | Exit check |
| --- | --- | --- |
| **14 — Runtime asset compiler** | Compile versioned playback-only JSON, including supported artwork, rig, deformation mappings, clips, and supported clip events. Keep editor state and original SVG source out of it. Add runtime version/reference validation and document the schema. | Export without mutating the project; the editor and compiled asset evaluate matching geometry at equal timestamps. |
| **15 — Independent browser player** | Load and render the asset in a plain HTML page using the shared evaluator. Implement playback, pause, seek, speed, loop, fit, resize/DPR, transparency, load errors, and cleanup. Keep React and editor dependencies out of the player. | Play the exported arm outside the editor; verify canvas resize, pixel ratio, seeking, error handling, and cleanup in a browser. |
| **16 — Player controls and integrations** | Add crossfade, bone overrides with documented precedence, and event subscription. Package the typed player, add a thin React wrapper, and document plain HTML and React integration, hidden/offscreen behavior, reduced motion, and the poster fallback delivered in step 17. | Independent examples exercise the supported API, including blending, override precedence, events, and teardown. No state-machine or data-binding claims. |

## Gate F — Self-contained animated SVG

| Step | Scope | Exit check |
| --- | --- | --- |
| **17 — Fixed-rate SVG baker** | Bake a selected clip using the shared evaluator. Serialize deforming paths with stable command topology and preserve rigid transforms where SVG transform animation matches the evaluated result. Handle loop/play-once timing, stacking, paints, opacity, internal IDs and references; generate a static poster. | Standalone XML has compatible path samples and no external dependencies. Compare reference geometry at sample times and visual fidelity between samples, including loop boundaries and the play-once final frame. |
| **18 — Editor export workflow** | Connect both exports to the editor. Expose SVG clip/range, dimensions/viewBox, loop/play-once, 30/60 samples-per-second presets, and geometry quality. Show file size and preview fidelity; explain baked motion versus interactive playback. Wire poster and reduced-motion examples. | Export the reopened acceptance project from the UI; the JSON and SVG play independently and the poster works without animation. |
| **19 — SVG optimization** | Once fixed-rate output is correct, add redundant-sample removal and adaptive sampling with an explicit error tolerance. Preserve timing, endpoint behavior, topology, and self-contained output. | Show size and fidelity comparisons against fixed-rate output; reduced samples stay within the documented tolerance at intermediate times as well as sample points. |

## Gate G — First complete release

| Step | Scope | Exit check |
| --- | --- | --- |
| **20 — Compatibility and fidelity** | Verify current Chrome, Firefox, and Safari for inline and image SVG playback, duplicate inline instances, and reduced-motion examples. Verify JSON playback on desktop and mobile. Test and publish the supported SVG matrix across import and both outputs, including every advertised gradient/clip feature; document unique-ID embedding if needed. | Record actual browser/device results and visual tolerances. Unsupported features remain visible in the import report and docs. |
| **21 — Performance and release demo** | Measure compressed player size, asset size, load time, and frame cost on documented desktop and mobile devices before setting budgets. Run the full acceptance workflow and finish setup/build docs, schemas, API docs, fixtures, demo projects, examples, generated assets/posters, and known limitations. | A fresh user can import the arm, draw bones, bind rigid and weighted artwork, correct weights, animate, save/reopen, and play both exports outside the editor. Record accessibility and error-handling checks alongside the release results. |

## After the first release

Two-bone IK with a target, bend direction and keyable IK/rotation blend, and fill/stroke color and draw-order tracks are implemented, as are Setup editing of imported Bézier points, shape keys and a small state machine per artboard, with layers that play several clips at once and pointer actions that let layers react to mouse and touch, and components (artboards placed inside others). Later features include other constraints, improved automatic weights, tools for drawing new shapes, and gradient animation. Collaboration, cloud accounts, marketplaces, 3D, general scripting, native runtimes, proprietary formats, and extra export formats do not block the first release.
