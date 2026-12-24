import { decomposeTransform } from '../animation/authoring.ts';
import type { AnimationClip, BoneValues, TransformValues } from '../animation/clips.ts';
import { sampleAnimation, evaluateAnimationPreview } from '../animation/preview.ts';
import { keyPose } from '../animation/stage-authoring.ts';
import { inverse, multiply } from '../math/affine.ts';
import type { RigState } from '../rig/authoring.ts';
import type { ArtworkDocument } from './document.ts';
import type { TimelineControls } from './timeline-controls.ts';

interface PoseSnapshot {
  readonly rig: RigState;
  readonly values: Readonly<Record<string, BoneValues>>;
}

// Pose matrices alone cannot distinguish 85° from 445°. Use the immutable
// pasted pose as the key so undo/redo also restores its original channels.
const pastedValues = new WeakMap<RigState['pose'], PoseSnapshot['values']>();

// Poses already keyed from the Pose tab; the rest are waiting to be used in Animate.
const recordedPoses = new WeakSet<RigState['pose']>();
function near(a: number, b: number): boolean { return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)); }

/** The frame shown in Animate, or the pose made in the Pose tab. */
function capture(doc: ArtworkDocument, clip: AnimationClip | undefined, seconds: number, frame = doc.animating): PoseSnapshot {
  if (frame) {
    clip ??= {id:'rest',name:'Rest',duration:1,tracks:[]};
    const {rig} = evaluateAnimationPreview(doc.scene,doc.rig,doc.bindings,doc.weightedBindings,clip,seconds);
    return {rig,values:sampleAnimation(doc.scene,doc.rig,clip,seconds).bones};
  }
  const values: Record<string, TransformValues> = Object.create(null);
  const rig = doc.rig;
  const pasted = pastedValues.get(rig.pose);
  if (pasted) return { rig, values: pasted };
  const reference = clip && sampleAnimation(doc.scene,doc.rig,clip,seconds).bones;
  for (const bone of rig.bones) {
    const rest = decomposeTransform(bone.restLocal);
    const local = decomposeTransform(multiply(rig.pose[bone.id]!,inverse(rest.residual)));
    if (Math.abs(local.residual[2]) > 1e-8) throw new Error(`“${bone.name}” has extra shear that cannot be recorded as rotation and scale.`);
    const rotation = local.values.rotation;
    const turn = 2 * Math.PI;
    const turns = reference ? Math.round((reference[bone.id]!.rotation - rotation) / turn) : 0;
    values[bone.id] = { ...local.values, rotation: rotation + turns * turn };
  }
  return {rig,values};
}

export class PoseControls {
  private readonly getDocument: () => ArtworkDocument | null;
  private copiedFrom: ArtworkDocument | null = null;
  private copied: PoseSnapshot | null = null;
  private readonly paste = document.querySelector<HTMLButtonElement>('#pose-paste')!;
  private readonly panel = document.getElementById('pose-actions')!;
  private readonly timeline: TimelineControls;

  constructor(options: {
    getDocument: () => ArtworkDocument | null; timeline: TimelineControls; status: HTMLElement; signal: AbortSignal;
    onCommand: (label:string,command:(doc:ArtworkDocument)=>boolean)=>boolean;
    enterAnimate: (doc:ArtworkDocument)=>void;
    refresh: () => void;
  }) {
    this.getDocument = options.getDocument;
    this.timeline = options.timeline;
    const {timeline,signal,status,onCommand} = options;
    this.panel.addEventListener('click',async event => {
      const doc = this.getDocument(), action = (event.target as Element).closest('button')?.id;
      if (!action || !doc || doc.hasActiveGesture) return;
      timeline.pause();
      if (action !== 'pose-copy' && timeline.hasPreview && !await timeline.resolvePreview()) return;
      try {
        if (action === 'pose-record' || action === 'pose-use' || (doc.animating && action === 'pose-paste')) timeline.prepareRecording();
        const state = timeline.projectState(), clip = doc.clips.find(item => item.id === state.clipId);
        if (action === 'pose-copy') {
          this.copied = capture(doc,timeline.previewClip ?? clip,state.seconds);
          this.copiedFrom = doc;
          this.render(); status.textContent = 'Pose copied. Paste on this rig in Pose or at another frame in Animate.';
          return;
        }
        let snapshot = action === 'pose-paste' ? this.copied : capture(doc,clip,state.seconds,doc.animating && action !== 'pose-use');
        let fromPose = action === 'pose-use' || (!doc.animating && action !== 'pose-paste');
        if (action === 'pose-new-clip' && this.hasWaitingPose(doc) && doc.rig.bones.every(bone => {
          const rest = decomposeTransform(bone.restLocal).values, shown = snapshot!.values[bone.id]!;
          return (Object.keys(rest) as (keyof TransformValues)[]).every(key => near(shown[key],rest[key]));
        })) {
          // The frame shows no pose at all; the one waiting in the Pose tab is the pose meant here.
          snapshot = capture(doc,clip,state.seconds,false); fromPose = true;
        }
        if (!snapshot || (action === 'pose-paste' && !this.compatible(doc))) throw new Error('Copy a pose from this rig first.');
        if (action === 'pose-paste' && !doc.animating) {
          if (onCommand('Pose pasted.',model => model.pastePose(snapshot.rig.pose))) {
            pastedValues.set(doc.rig.pose, snapshot.values);
          }
          return;
        }
        const create = action === 'pose-new-clip' || !clip;
        const time = create ? 0 : state.seconds;
        let index = 1;
        while (doc.clips.some(item => item.name === `Pose ${index}`)) index++;
        const keyed = keyPose(doc.rig,create ? {id:'',name:`Pose ${index}`,duration:2,tracks:[]} : clip!,time,snapshot.values);
        const animate = doc.animating;
        if (!animate) options.enterAnimate(doc);
        let completed = false;
        const changed = onCommand(create ? `Clip “${keyed.name}” created from the pose.` : 'Pose recorded.',model => {
          const result = create ? model.createClip(keyed.name,keyed.tracks) : model.setClipKeys(keyed,'Record pose');
          completed = true;
          return result;
        });
        if (!changed && !animate) {
          if (!completed) doc.setAnimating(false);
          options.refresh();
        }
        if (completed && fromPose) recordedPoses.add(doc.rig.pose);
        if (changed && create) timeline.selectClip(doc.clips.at(-1)!.id);
        this.render();
      } catch (error) { status.textContent = error instanceof Error ? error.message : String(error); }
    },{signal});
  }

  /** Animate shows the clip, so a pose made in the Pose tab stays out of sight until it is keyed. */
  hasWaitingPose(doc: ArtworkDocument): boolean {
    return doc.animating && !recordedPoses.has(doc.rig.pose)
      && doc.rig.bones.some(bone => bone.restLocal.some((value,index) => !near(doc.rig.pose[bone.id]![index]!,value)));
  }

  private compatible(doc: ArtworkDocument): boolean {
    if (!this.copied || this.copiedFrom !== doc) return false;
    const source = this.copied.rig.bones, bones = doc.rig.bones;
    return source === bones || (source.length === bones.length && source.every((bone,index) => {
      const current = bones[index]!;
      return current.id === bone.id && current.parentId === bone.parentId && current.length === bone.length &&
        current.restLocal.every((value,i) => value === bone.restLocal[i]);
    }));
  }

  render(): void {
    const doc = this.getDocument();
    this.panel.hidden = doc?.mode !== 'pose' || !doc.rig.bones.length;
    if (!doc || this.panel.hidden) return;
    this.paste.disabled = !this.compatible(doc);
    const waiting = this.hasWaitingPose(doc);
    document.getElementById('pose-use')!.hidden = !waiting;
    const state = this.timeline.projectState(), clip = doc.clips.find(item => item.id === state.clipId);
    document.getElementById('pose-hint')!.textContent = clip
      ? doc.animating ? (waiting ? 'Your pose from the Pose tab is not in this clip. Use it here, or r' : 'R')+'ecord or paste the whole pose at the playhead. Bones that never move get no keys. New clips start at 0 s.'
        : `Record this pose in “${clip.name}” at ${Number(state.seconds.toFixed(3))} s. New clips start at 0 s.`
      : 'Record this pose at 0 s, then move to another frame to animate.';
  }
}
