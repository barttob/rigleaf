# Agent build brief: SVG animation editor with bone rigging

## 1. Mission and product priorities

Build an original browser-based animation application inspired by Rive's design → rig → animate → export workflow. The primary use case is importing SVG artwork, binding it to a skeleton, creating natural bending motion, and exporting animations for web applications.

**Status:** Rigleaf is a pre-release that covers this brief from import to both exports, plus most of the later features in section 14. This document states what the product must do. [DEVELOPMENT.md](DEVELOPMENT.md) describes how it behaves now and its [known limitations](DEVELOPMENT.md#known-limitations); [roadmap.md](roadmap.md) records the build steps. Still open:

- Playback in Safari itself and on physical phones is unverified; the recorded results come from Playwright's Chromium, Firefox and WebKit.
- `@rigleaf/player` is built from this repository and is not published to npm.
- Import blocks unsupported content with a report. It does not offer to convert it.

This document is the consolidated implementation instruction. It supersedes earlier suggestions that deferred skeletal rigging. Bone rigging and weighted deformation are foundational requirements. Both JSON + JavaScript player and self-contained baked animated SVG exports are required for the first complete release.

Build a working application, not an interface mockup. Do not copy Rive branding, proprietary assets, or imply compatibility with its native file format. The architecture is based on documented product concepts, not a reconstruction of private Rive source code.

Priority order:

1. Faithful SVG import and editable artwork hierarchy.
2. Skeleton creation, binding, and smooth weighted deformation.
3. Bone animation and timeline editing.
4. Reliable save/load and both required export modes.
5. Inverse kinematics, improved automatic binding, and interaction tools.

State machines followed once the core rigging and export workflow was complete. Full Rive feature parity is outside the scope.

## 2. User style and visual direction

The user's established product preferences are an SVG-first workflow, direct bone manipulation, smooth bending, and straightforward web exports.

The editor uses an original near-black theme with a leaf-green accent that matches the logo, blue canvas selection, and the bundled Inter typeface. Keep colors, typography, spacing, radii, icons, and panel dimensions in centralized theme tokens (`editor/theme.css`) so the style can change without touching the animation engine.

Use compact controls, readable labels, clear selection outlines, and visible bone handles. Make the artwork and skeleton the focus. Display contextual hints for unfamiliar operations such as binding or weight painting. Keep implementation terminology out of ordinary user controls when a simpler label works.

Desktop is the authoring target. Exported playback must work on desktop and mobile browsers.

## 3. Essential user journey

1. Start a local project and import an SVG.
2. Inspect its groups and paths in a layer tree.
3. Draw a connected skeleton over the artwork in Setup mode.
4. Bind separate artwork pieces rigidly or bind continuous artwork with weights.
5. Enter Pose mode and rotate bones to inspect the deformation.
6. Correct automatic weights using painting or numeric controls.
7. Record bone transforms as keyframes in named animation clips.
8. Scrub and preview the animation.
9. Save and reopen the complete editable project.
10. Export either an interactive JSON asset for the player or a baked animated SVG.
11. Verify both exported outputs on a separate page.

No account or backend should be necessary for this local workflow. Only the optional AI assistant (section 14) sends artwork to a service.

## 4. Editor workspace

| Area | Required controls |
| --- | --- |
| Top toolbar | Project name, import, save, Setup/Pose/Animate modes, drawing and bone tools, undo/redo, export |
| Left panel | Artboards, artwork hierarchy, skeleton hierarchy |
| Center stage | Artwork, bones, joints, transform handles, mesh overlay, weight visualization, pan and zoom |
| Right inspector | Selection properties, transforms, binding settings, bone weights |
| Bottom timeline | Named animation clips and their settings, state machine, tracks, keyframes, playhead, time ruler, playback, looping, easing |

Support resizable panels, zoom to fit, selection synchronization across the stage and hierarchy, keyboard shortcuts, and clear active-tool feedback. Provide a control to hide the skeleton when inspecting the artwork.

Separate editing gestures from playback interaction. Prevent hidden or locked items from receiving unintended edits.

### Direct editing

- Numeric fields support upward/downward pointer scrubbing as well as typing, with precision adjustment, cancellation, and one undo entry per gesture.
- Connected child origins remain at parent tips while resizing in Setup or stretching in Pose. Pose stretching changes pose transforms, never rest lengths or inverse binds; intentionally offset children retain their local offsets.
- Animate supports direct stage translation, rotation, scaling, and bone posing at the playhead. Explicit key recording and a visible Auto-key toggle, on by default, keep animation edits separate from rest data.
- The timeline uses spatial keyframes, a zoomable time ruler/playhead, frame snapping, multi-key dragging, and visual easing controls rather than requiring users to guess values.

Projects hold independent artboards (create, rename, duplicate, delete, resize, and switch), and automatic weighting offers candidate comparison, per-bone influence range, and softness. Canvas resizing changes bounds without rescaling authored artwork, bones, or keys. Board operations share project undo/save/autosave; each board retains its own rig, bindings, clips, and editor context. Suggested automatic weights are heuristics, never guaranteed optimal.

## 5. SVG import and scene editing

Preserve the original SVG source separately from the normalized editable scene. Normalize supported artwork into stable-ID scene nodes with ordered children and explicit transforms.

Supported features:

- Groups, paths, rectangles, ellipses, lines, polygons, and polylines.
- Solid fills, fill rules, opacity, ordinary strokes, and nested affine transforms.
- Simple `<style>` rules (`.class`, `#id` and tag selectors) and `<use>` of a group or shape in the same file.
- Static local `clip-path` references (one `clipPath` of supported shapes, `clip-rule`, clip units and transforms), verified in the editor and both exports. Clipped artwork can be attached rigidly but not weighted.
- Static local linear gradients, verified in the editor, rigid and weighted artwork, and both exports. Weighted gradient paint follows the material mesh rather than the evaluated bounding box; animated SVG approximates it per sample. External resources, gradient inheritance, and other paint features remain blocked.

The [supported SVG matrix](DEVELOPMENT.md#supported-svg-matrix) lists every feature per output. Add a feature there only after both exports are verified.

Convert basic shapes into a consistent path representation when required by the deformation pipeline. Preserve holes and winding behavior. Account for the SVG viewBox and transforms when placing artwork and bones.

Support selection, multiple selection, movement, scale, rotation, duplication, deletion, grouping, renaming, reordering, visibility, and locking. Imported paths also support basic Bézier point editing in Setup.

Do not silently flatten or discard unsupported SVG content. Show a concrete import report for filters, masks, embedded images, text, patterns, external references, or other unsupported features. Let the user fix the source or explicitly accept an available conversion. Sanitize imported markup and never execute embedded scripts or event handlers.

## 6. Skeleton authoring and binding

### Bone model

Each bone needs a stable ID, name, optional parent, length, local rest transform, editable pose transform, and derived world transform. Store inverse bind matrices for skinning.

Support:

- Creating root and child bones by drawing on the stage.
- Selecting joints and bones independently where useful.
- Renaming, reparenting, deleting, and changing length.
- Preventing cyclic parenting.
- Forward kinematics and correct parent-to-child transform propagation.
- Resetting a pose to its rest state.
- Clear visualization of the active bone and its influences.

Support importing the versioned rig guides supplied with the character test assets. Validate JSON, hierarchy, unique source-ID targets, source coordinate frame, and bounds before publishing any change. Interpret endpoint coordinates globally in SVG-user space, map through root/viewBox normalization once, and preserve intentional parent-child offsets. Explicit targets are rigid attachments; null targets mean skeleton-only, not unspecified automatic weights. Import appends stable-ID bones and attachments as one undoable, savable Setup command and never silently replaces existing manual bindings.

### Setup versus Pose mode

Setup mode defines the skeleton's rest configuration and bindings. Pose mode changes the current skeleton pose and deforms artwork without overwriting its rest geometry.

Editing a bound skeleton's rest pose must have a defined rebind behavior. Preserve the visible artwork when rebinding, recompute affected bind matrices, and make the operation undoable. Do not let switching modes change the artwork unexpectedly.

### Rigid binding

Attach an SVG element or group to a single bone, preserving its offset at bind time. The artwork follows that bone without bending. Parent transforms and artwork pivots must remain correct.

### Weighted deformation

Support continuous artwork influenced by multiple bones. Generate deformation geometry, assign normalized weights, and evaluate linear blend skinning initially.

At a conceptual level, each rest vertex is transformed by the weighted sum of its influencing bones' current world matrices multiplied by their inverse bind matrices. Define the coordinate spaces explicitly and apply the artwork-to-skeleton transform correctly. A pose equal to the rest pose must reproduce the undeformed artwork.

Implement:

- Mesh generation with adjustable density and inspectable topology.
- Automatic initial weights based on proximity to bone segments or another documented heuristic.
- Per-bone influence range in artboard units and softness controlling the falloff toward the range boundary.
- Tighter, recommended, and smoother automatic candidates previewed on fixed existing contour samples before applying; cancellation preserves manual corrections. Uncovered vertices retain a documented nearest-bone fallback to keep weights normalized.
- Manual influence assignment and numeric weight editing.
- Weight painting with adjustable radius and strength, plus smoothing.
- Normalization after edits and a deterministic fallback for unweighted vertices.
- A practical influence limit, initially up to four bones per vertex, with documented pruning.
- Visible warnings for poor geometry or binding instead of silent corruption.
- Curved strokes are expanded into fixed vector outlines before weighting, preserving caps, joins, miter limits, and unioned overlap. Stroke width deforms with the outline rather than remaining constant in screen space.
- Linear-gradient fill/stroke paint is transported with evaluated geometry. Rest fidelity, stop/opacity compositing, manual corrections, animation, rest rebinding, and project round trips use the shared evaluator.

Automatic weighting assigns influences to a user-created skeleton. Automatically detecting a skeleton from arbitrary artwork is a separate, optional feature and is not required initially.

Linear blend skinning can pinch at joints. Provide enough geometry and weight control to obtain acceptable results; do not promise universally perfect deformation from automatic binding.

## 7. Mandatory deformation/export feasibility prototype

This gate passed before the full editor was built; `npm run proof` still runs it. The deformation representation must support both runtime rendering and baked SVG output, and any replacement must pass the same checks.

The critical constraint: an arbitrary deformed triangle mesh does not automatically reconstruct the original smooth SVG paths, stroke behavior, gradients, or clipping. Do not assume it does.

Use a shared deformed-geometry result for both rendering paths. A practical initial approach is to normalize vector contours, establish a fixed topology at the chosen quality, attach deformation samples to those contours, and tessellate the evaluated shapes for runtime rendering. SVG output can serialize the same evaluated contours. A deformation cage or equivalent mapping is acceptable if it demonstrably preserves those relationships.

The prototype must demonstrate:

1. A filled shape with a hole and nested transforms.
2. A stroked shape bent by two connected bones.
3. Rest-pose fidelity and acceptable elbow deformation.
4. A matching WebGL/runtime frame and standalone SVG frame.
5. A consistent path command structure across animation samples.

Choose and document how strokes are handled: reconstruct strokes from deformed centerlines, or expand them to outlines before deformation. Explain the resulting width and join behavior. Define corresponding handling for supported gradients and clipping.

Do not rasterize the artwork by default. Preserve vector-derived geometry; a fixed tessellation or sampled path still has a finite approximation quality, so offer a quality setting and test scaling. If a feature cannot be represented faithfully, report it and narrow the supported feature set explicitly.

## 8. Animation and timeline

Support multiple named clips per artboard and tracks for bone position, rotation, and scale. Also support artwork opacity and transforms, solid fill and stroke colors, draw order, shape keys, and the IK blend of a limb, in both export modes.

Provide:

- Keyframe creation, selection, movement, duplication, and deletion.
- Scrubbing, play, pause, looping, speed adjustment, and clip duration.
- Linear, stepped, and cubic Bézier easing.
- Explicit keyframe insertion, and auto-key with a visible toggle.
- Named clip events, delivered by the JSON player.
- A defined rotation interpolation rule, including how intentional full turns are represented.

Evaluate animation from absolute time. Seeking to the same timestamp must produce the same pose regardless of playback history. Keep rest data, authored keys, and evaluated preview poses separate.

Use seconds as the canonical time unit. Display frames using a configurable authoring frame rate. Define endpoint behavior for loops so the exporter does not introduce an accidental pause or jump.

## 9. Architecture and data boundaries

Use TypeScript and keep the engine and player framework-independent. The editor uses SVG for artwork and authoring overlays. The feasibility prototype uses WebGL to compare the shared contours with standalone SVG frames. The standalone runtime player uses Canvas 2D to draw the shared evaluated geometry.

Separate modules for:

1. SVG parsing, sanitization, and scene normalization.
2. Scene graph and transform math.
3. Skeleton, binding, and skinning.
4. Shared vector/deformed geometry evaluation.
5. Timeline evaluation and animation blending.
6. Rendering and hit testing.
7. Editor tools, selection, and command history.
8. Project serialization and schema migrations.
9. Runtime asset compilation.
10. Baked SVG export.
11. Standalone player and optional React wrapper.

The editor preview, JSON player, and SVG baker must reuse the same pose/deformation evaluator. Exporters should consume evaluated geometry rather than independently reimplementing animation math.

Keep selection, zoom, panel sizes, guides, undo history, and other editor state out of production runtime assets.

## 10. Editable projects and persistence

Use a versioned project format containing original SVG source, normalized artwork, skeleton/rest pose, deformation data, weights, clips, and relevant editor metadata.

Use IndexedDB or an equivalent local mechanism for autosave, plus explicit project download and import. Show save status and recover from an interrupted session where possible.

Validate imported projects, reject invalid references or cycles, bound unreasonable data sizes, and provide actionable errors. Preserve stable IDs across saves. Undo/redo must cover scene edits, skeleton edits, binding, weights, and keyframes; group continuous gestures into sensible history entries.

Keep the editable project format separate from the compiled runtime asset. Exporting must not mutate the source project.

## 11. Export A: JSON + JavaScript player

This is the primary export for interactive web applications.

### Asset

Export a documented, versioned JSON asset with only playback data:

- Artboard dimensions and coordinate conventions.
- Supported artwork geometry, paints, clipping, and draw order.
- Bone hierarchy, rest transforms, and inverse bind matrices.
- Deformation mappings/meshes and normalized weights.
- Named animation clips, tracks, easing, and events.
- State machines with their inputs, layers and pointer actions, and placed artboards.

Use JSON for inspectability and normal HTTP compression. Add binary buffers only when profiling justifies them. Do not claim native .riv, Spine, or Lottie compatibility.

### Player

Provide a small framework-independent JavaScript/TypeScript package, a thin React wrapper and a plain HTML example. The core of the API is below; the [player guide](packages/player/README.md) is the full, current contract, including state machine inputs and layers.

```ts
const player = await AnimationPlayer.load({
  canvas,
  src: '/animations/character.json',
  fit: 'contain',
});

player.play('idle', { loop: true });
player.pause();
player.seek(0.5); // Seconds.
player.setSpeed(0.75);
player.crossFade('wave', { duration: 0.2 });
player.setBoneRotation('head', 15); // Degrees at the public API boundary.
const unsubscribe = player.on('animationEnd', handler);
player.resize(width, height);
player.destroy();
```

Define the precedence of bone overrides versus animation tracks. Expose actual supported APIs with types and documentation. Data binding is not implemented; do not advertise it.

Support transparent backgrounds, aspect-ratio-preserving fit, device pixel ratio, resize, loading errors, version compatibility checks, and resource cleanup. Pause work when hidden/offscreen where appropriate. Provide a reduced-motion integration example and a static poster fallback.

Do not include React or editor UI dependencies in the framework-independent player. Keep compressed player size, asset size, load time, and frame cost within the measured budgets in [DEVELOPMENT.md](DEVELOPMENT.md#measured-performance), which still need measurements from physical phones.

## 12. Export B: self-contained baked animated SVG

This export is required alongside the JSON player. It must play without our JavaScript runtime and preserve the visible motion of the selected clip.

### Export controls

Allow selection of clip, time range, loop or play-once behavior, output dimensions/viewBox, sampling rate, and geometric quality. Export one SVG per clip initially. A combined sequence is optional and must be explicitly selected.

Offer fixed-rate sampling, with 30 and 60 samples per second as presets, and adaptive sampling within an error tolerance. Sample the shared evaluator, including bone transforms, constraints, deformation, and supported artwork animation. Treat these numbers as quality options rather than guarantees of file size or fidelity.

### Baking rules

- Animate rigid group transforms with SVG animation elements when that preserves the evaluated result.
- Bake deforming artwork into animated path geometry using SVG animation elements such as `animate` on `d`.
- Keep path command types, ordering, contour correspondence, and coordinate counts identical across samples of a path. Normalize topology before sampling.
- Bake bone motion and constraints into geometry; do not export a skeleton and expect the browser to skin it.
- Preserve supported fills, strokes, clipping, opacity, stacking, and transparency.
- Use explicit animation timing and interpolation that matches the bake strategy. Linear interpolation between sampled deformed poses is an approximation; compare intermediate timestamps as well as sample points.
- Handle clip endpoints and repeat boundaries consistently, including play-once final-frame behavior.
- Use unique internal IDs and valid fragment references.
- Include no external scripts, fonts, images, or other network dependencies in the supported self-contained export.
- Do not silently rasterize unsupported artwork or replace the result with a sprite sequence.

Baked SVG preserves predetermined motion. It does not preserve editable bones, live weight changes, animation blending, interactive state transitions, or application-driven rig controls. Make this difference clear in the export dialog.

### Optimization and verification

Remove redundant samples, sample adaptively only within an explicit error tolerance, and fit bending outlines with fewer curves within the chosen quality. Report file size and preview fidelity before download. Longer clips, more points, and denser sampling increase file size.

Validate XML and ensure all samples are structurally compatible. Test independent playback both inline and via an image element in current Chrome, Firefox, and Safari. Verify that opening multiple copies inline does not create ID collisions; supply a documented unique-ID embedding mechanism if needed.

Provide a separate static poster SVG and an integration example that selects it for reduced-motion users. A host-page media query is a valid fallback; do not assume every embedding context can control an SVG's internal playback.

## 13. Shared export contract and visible limitations

| Property | JSON + player | Baked animated SVG |
| --- | --- | --- |
| Playback | Player evaluates clips | Browser plays baked SVG animation |
| Skeleton and weights | Preserved | Converted into visible motion |
| Bone control and blending | Supported through player API | Not preserved |
| State machines, pointer actions, clip events | Supported | Not preserved |
| Custom player dependency | Required | Not required |
| Main size drivers | Artwork, rig, and keyframes | Artwork complexity and sampled motion |
| Fidelity risks | Renderer and supported features | Geometry approximation and sample interpolation |

Do not describe animated SVG as universally identical or unlimited. Define tolerances, disclose unsupported source features, and keep both outputs close to the same evaluated reference.

## 14. Later features

Added after both required exports worked:

- Two-bone inverse kinematics with a target, bend direction and keyable blend.
- Point editing, shape keys, and color and draw-order animation.
- A state machine per artboard with triggers, on/off inputs, crossfades, layers that play several clips at once, and pointer actions. It drives the same runtime evaluator.
- Components: artboards placed inside others, optionally running their own state machine.
- An AI assistant that proposes changes through the user's own Claude or ChatGPT account. Nothing changes until the user applies it.

A standalone baked SVG cannot retain application logic, so animated SVG exports a single clip and leaves out state machines.

Not built yet: longer IK chains and other constraints, further improvements to automatic weights, tools for drawing new shapes, gradient animation, and view-model properties or data binding.

Defer real-time collaboration, cloud accounts, marketplaces, 3D, general scripting, native runtimes, and proprietary file compatibility.

## 15. Build sequence and completion gates

The product was built in this order. All seven gates have been worked through; the open checks are listed in section 1.

1. **Feasibility:** Prove one shared deformation pipeline can render and bake the same bending shape. Record supported SVG features and rendering decisions.
2. **Import and rigid rigging:** SVG import, scene hierarchy, Setup/Pose modes, connected bones, rigid attachments, and undo.
3. **Weighted rigging:** Mesh/mapping generation, automatic weights, weight editing, smooth deformation, and rest-pose reset.
4. **Animation:** Named clips, keyframes, easing, deterministic seeking, and local project save/load.
5. **JSON export:** Compile an asset and run it independently with playback, blending, and bone controls.
6. **SVG export:** Bake the same clips into self-contained animated SVG and provide poster export.
7. **Release verification:** Cross-browser playback, round trips, accessibility, error handling, performance measurements, and complete documentation.

Produce a working vertical slice at each gate. Do not substitute nonfunctional controls or hardcoded demo motion for the actual editor/export pipeline.

## 16. Required acceptance demo and tests

Include an editable SVG arm with upper arm, forearm, hand, and continuous artwork across the elbow. Include a separate rigid attachment to verify both binding modes.

A user must be able to import the artwork, draw bones, bind it, bend the elbow, correct weights, animate straight-to-bent motion, save, reopen, and export both outputs. The exported runtime example and animated SVG must reproduce the authored motion independently of the editor.

Meaningful automated tests must cover:

- Nested transforms, inverse bind matrices, and rest-pose identity.
- Parent-child bone propagation, weight normalization, and rigid offsets.
- Known numerical skinning examples and rotation/easing interpolation.
- Deterministic seeking and clip boundary behavior.
- Save/load round trips and broken-reference rejection.
- Matching editor/player evaluated geometry at equal timestamps.
- Compatible SVG path topology across samples.
- Baked SVG geometry at sample times and visual comparisons at intermediate times.
- Exported files with no unintended external dependencies.

Include browser integration checks for canvas resizing, device pixel ratio, inline/image SVG playback, cleanup, and reduced-motion examples. Establish explicit visual tolerances for the chosen test resolution. Use small supported-feature SVG fixtures, including holes, strokes, nested transforms, and every advertised gradient/clip feature.

## 17. Final deliverables

- Working application source with setup and build instructions.
- Original, configurable editor theme.
- Documented supported SVG import/export feature matrix.
- Editable demo projects and source SVG fixtures.
- Versioned editable project and runtime JSON schemas.
- Standalone player package, type definitions, and API documentation.
- Plain HTML and React integration examples.
- Generated JSON assets, baked animated SVGs, and static posters.
- Verification results, measured performance, and known limitations.

Before reporting completion, demonstrate the full acceptance workflow and both exports. Clearly distinguish shipped behavior from later work.

## 18. Reference material

These links explain relevant public concepts; they do not prescribe copying another product's implementation. Verify current documentation and licenses before adopting third-party dependencies.

- Rive features: https://rive.app/features
- Rive state-machine overview: https://rive.app/docs/editor/state-machine/state-machine
- Spine export architecture: https://esotericsoftware.com/spine-export
- SVG animation elements: https://developer.mozilla.org/en-US/docs/Web/SVG/Reference/Element/animate
- SVG transform animation: https://developer.mozilla.org/en-US/docs/Web/SVG/Reference/Element/animateTransform
- Khronos skinning tutorial: https://github.com/KhronosGroup/glTF-Tutorials/blob/main/gltfTutorial/gltfTutorial_020_Skins.md

glTF/GLB is a possible future interoperability export for mesh-based engine integration, not a required first-release format. Video and sprite exports are also optional and must not replace the two required outputs.
