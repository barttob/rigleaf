import { ArtworkDocument } from '../editor/document.ts';
import { ArtworkWorkspace } from '../editor/workspace.ts';
import type { Point } from '../math/affine.ts';
import type { ProjectFile } from '../project/types.ts';
import { evaluateRig } from '../rig/authoring.ts';
import { ikBendOf } from '../rig/ik.ts';
import { automaticWeightSettings } from '../rig/weighted.ts';
import type { SceneNode, SvgScene } from '../scene/types.ts';
import { list, message, number, pair, RecipeError, record, SceneMap, text } from './layers.ts';

interface BonePlan { readonly name: string; readonly parent: string | null; readonly start: Point; readonly end: Point }
type LayerPlan = { readonly kind: 'attach'; readonly bone: string; readonly at: string }
  | { readonly kind: 'bend'; readonly bones: ReadonlySet<string>; readonly detail: number | undefined; readonly smooth: number | undefined; readonly at: string }
  | { readonly kind: 'still' };

function readBones(value: unknown): readonly BonePlan[] {
  const names = new Set<string>();
  const bones = list(value, 'bones').map((value, i): BonePlan => {
    const at = `bones[${i}]`, bone = record(value, at, ['name', 'parent', 'start', 'end']), name = text(bone.name, `${at}.name`);
    if (names.has(name)) throw new Error(`${at}: another bone is already named "${name}"`);
    names.add(name);
    const start = pair(bone.start, `${at}.start`), end = pair(bone.end, `${at}.end`);
    if (start.x === end.x && start.y === end.y) throw new Error(`${at} (${name}): start and end must differ`);
    return { name, parent: bone.parent === undefined || bone.parent === null ? null : text(bone.parent, `${at}.parent`), start, end };
  });
  if (!bones.length) throw new Error('bones: add at least one bone');
  for (const bone of bones) if (bone.parent !== null && !names.has(bone.parent)) throw new Error(`Bone "${bone.name}": unknown parent "${bone.parent}"`);
  return bones;
}

/** Steer the listed limbs with target bones, in the direction each limb is meant to bend. */
function addIk(doc: ArtworkDocument, value: unknown, ids: Map<string, string>, warnings: string[]): void {
  const boneId = (value: unknown, at: string): string => {
    const ref = text(value, at), id = ids.get(ref);
    if (!id) throw new Error(`${at}: unknown bone "${ref}"`);
    return id;
  };
  list(value, 'ik').forEach((value, i) => {
    const at = `ik[${i}]`, entry = record(value, at, ['bone', 'target', 'bend', 'parent', 'blend']), lowerId = boneId(entry.bone, `${at}.bone`), lower = entry.bone as string;
    const target = entry.target === undefined ? `${lower} target` : text(entry.target, `${at}.target`);
    if (ids.has(target)) throw new Error(`${at}.target: another bone is already named "${target}"; the target is a new bone`);
    if (entry.bend !== undefined && entry.bend !== 'clockwise' && entry.bend !== 'counterclockwise') throw new Error(`${at}.bend: expected "clockwise" or "counterclockwise"`);
    const blend = entry.blend === undefined ? 1 : number(entry.blend, `${at}.blend`);
    if (blend < 0 || blend > 1) throw new Error(`${at}.blend: must be within 0–1`);
    const parent = entry.parent === undefined || entry.parent === null ? null : boneId(entry.parent, `${at}.parent`);
    try {
      doc.addIkTarget(lowerId);
      const targetId = doc.rig.bones.at(-1)!.id;
      ids.set(target, targetId);
      doc.renameBone(targetId, target);
      if (parent !== null) doc.reparentBone(targetId, parent);
      if (blend !== 1) doc.setIkMix(lowerId, blend);
    } catch (error) { throw new Error(`${at}: ${message(error)}`); }
    const worlds = new Map(evaluateRig(doc.rig, 'setup').map(bone => [bone.id, bone.world]));
    const drawn = ikBendOf(worlds.get(doc.rig.bones.find(bone => bone.id === lowerId)!.parentId!)!, worlds.get(lowerId)!);
    if (entry.bend !== undefined) {
      const bend = entry.bend === 'clockwise' ? 1 : -1;
      doc.setIkBend(lowerId, bend);
      if (drawn && drawn !== bend) warnings.push(`${at}: "${lower}" is drawn bending the other way, so the limb will not match the drawing at rest. Move the middle joint slightly to the side it should bend toward, or change "bend".`);
    } else if (!drawn) warnings.push(`${at}: the limb is drawn straight, so it bends clockwise. Set "bend" to choose the side.`);
  });
}

/** Build an editable project from imported artwork and a rig recipe. */
export function buildRig(scene: SvgScene, source: { readonly filename: string; readonly originalSource: string }, recipe: unknown): { project: ProjectFile; warnings: readonly string[] } {
  const { name, doc, warnings } = rigArtwork(scene, recipe), workspace = new ArtworkWorkspace();
  workspace.add(doc, name, source);
  workspace.name = name;
  return { project: workspace.capture(), warnings };
}
/** Rig a scene with the editor's own commands. It may show artboards of a project this function does not know. */
export function rigArtwork(scene: SvgScene, recipe: unknown): { name: string; doc: ArtworkDocument; warnings: readonly string[] } {
  const root = record(recipe, 'Rig recipe', ['name', 'bones', 'ik', 'attach', 'bend', 'still']);
  const name = text(root.name, 'name'), bones = readBones(root.bones);
  const doc = new ArtworkDocument(scene), toArtboard = new SceneMap(scene, doc.rig, []);
  const ids = new Map<string, string>();
  for (const bone of bones) {
    doc.createBone(null, toArtboard.toArtboard(bone.start), toArtboard.toArtboard(bone.end));
    const id = doc.rig.bones.at(-1)!.id;
    ids.set(bone.name, id);
    doc.renameBone(id, bone.name);
  }
  // Reparenting keeps the drawn position, so a child may start away from its parent's tip.
  for (const bone of bones) if (bone.parent !== null) {
    try { doc.reparentBone(ids.get(bone.name)!, ids.get(bone.parent)!); }
    catch (error) { throw new Error(`Bone "${bone.name}": ${message(error)}`); }
  }

  const warnings: string[] = [];
  addIk(doc, root.ik ?? [], ids, warnings);
  const map = new SceneMap(doc.scene, doc.rig, []), plans = new Map<string, LayerPlan>(), problems: string[] = [];
  const attempt = (run: () => void): void => { try { run(); } catch (error) { problems.push(message(error)); } };
  const claim = (layers: unknown, at: string, plan: LayerPlan): void => {
    const refs = list(layers, at);
    if (!refs.length) problems.push(`${at}: list at least one layer`);
    refs.forEach((ref, i) => attempt(() => {
      const node = map.layer(text(ref, `${at}[${i}]`));
      if (node.id === scene.root.id) throw new Error(`${at}: the artwork root cannot be bound; list its layers`);
      if (plans.has(node.id)) throw new Error(`${at}: layer "${ref}" is listed twice`);
      plans.set(node.id, plan);
    }));
  };
  list(root.attach ?? [], 'attach').forEach((value, i) => attempt(() => {
    const at = `attach[${i}]`, entry = record(value, at, ['bone', 'layers']);
    claim(entry.layers, `${at}.layers`, { kind: 'attach', bone: map.bone(text(entry.bone, `${at}.bone`)), at });
  }));
  list(root.bend ?? [], 'bend').forEach((value, i) => attempt(() => {
    const at = `bend[${i}]`, entry = record(value, at, ['bones', 'layers', 'detail', 'smooth']);
    const chosen = new Set(list(entry.bones, `${at}.bones`).map((bone, j) => map.bone(text(bone, `${at}.bones[${j}]`))));
    if (chosen.size < 2) throw new Error(`${at}.bones: bending needs at least two bones; use "attach" for one`);
    const detail = entry.detail === undefined ? undefined : number(entry.detail, `${at}.detail`);
    const smooth = entry.smooth === undefined ? undefined : number(entry.smooth, `${at}.smooth`);
    if (smooth !== undefined && (smooth < 0 || smooth > 1)) throw new Error(`${at}.smooth: must be within 0–1`);
    claim(entry.layers, `${at}.layers`, { kind: 'bend', bones: chosen, detail, smooth, at });
  }));
  if (root.still !== undefined) claim(root.still, 'still', { kind: 'still' });
  if (problems.length) throw new RecipeError(problems);

  for (const [id, plan] of plans) if (plan.kind === 'attach') attempt(() => {
    doc.select([id]);
    try { doc.bindRigid(plan.bone); } catch (error) { throw new Error(`${plan.at}, layer "${map.ref(id)}": ${message(error)}`); }
  });
  const loose = new Set<string>();
  for (const leaf of map.leaves(scene.root)) {
    if (!map.visible(leaf.id)) continue;
    // The nearest listed layer decides, so a part can differ from the group around it.
    let owner: LayerPlan | undefined;
    for (let at: string | null = leaf.id; at !== null && !owner; at = map.parents.get(at)!) owner = plans.get(at);
    const ref = map.ref(leaf.id);
    if (!owner) loose.add(leaf.id);
    else if (owner.kind === 'bend') {
      const plan = owner;
      attempt(() => {
        try {
          const binding = doc.automaticWeightSource(leaf.id, plan.detail);
          const settings = automaticWeightSettings(doc.rig, binding.spacing, 'balanced', binding, plan.smooth, plan.bones);
          doc.applyAutomaticWeights(leaf.id, settings, plan.detail, false);
        } catch (error) { throw new Error(`${plan.at}, layer "${ref}": ${message(error)}. If it cannot bend, use "attach" for this layer.`); }
      });
    }
  }
  if (problems.length) throw new RecipeError(problems);
  // Name whole groups where possible: "Left_Eye" says more than its four shapes.
  const looseParts = (node: SceneNode): readonly string[] => {
    const leaves = map.leaves(node).filter(leaf => map.visible(leaf.id));
    return node.id !== scene.root.id && leaves.length && leaves.every(leaf => loose.has(leaf.id)) ? [map.ref(node.id)] : node.kind === 'group' ? node.children.flatMap(looseParts) : [];
  };
  if (loose.size) warnings.push(`These parts follow no bone, so they stay behind when the skeleton moves: ${looseParts(scene.root).join(', ')}.`);
  for (const binding of doc.weightedBindings.values()) for (const warning of binding.warnings) warnings.push(`Layer "${map.ref(binding.nodeId)}": ${warning}`);
  doc.select([]);
  doc.selectBone(null);
  return { name, doc, warnings };
}
