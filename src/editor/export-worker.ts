import { bakePosterSvg, bakeSvgWithFidelity, type BakeFidelity, type BakeOptions } from '../export/bake.ts';
import { decodeRuntimeAsset, evaluateRuntimeClip } from '../runtime/asset.ts';
import type { AnimationPreview } from '../animation/preview.ts';
import { isPoseWarning } from '../rig/weighted.ts';

export interface DeformationIssue {
  readonly output: 'Animation' | 'Poster';
  readonly board: string;
  readonly clip: string;
  readonly node: string;
  readonly time: number;
  readonly message: string;
}
export type SvgExportRequest = { readonly source: string; readonly options: BakeOptions; readonly posterTime: number }
  | { readonly source: string; readonly inspectJson: true };
export interface SvgExportResult {
  readonly svg: string;
  readonly poster: string;
  readonly fidelity: BakeFidelity;
  readonly fixed?: { readonly bytes: number; readonly deviation: number } | { readonly error: string };
}
export type SvgExportResponse = SvgExportResult | { readonly error: string } | { readonly issues: DeformationIssue[] };

self.addEventListener('message', ({ data }: MessageEvent<SvgExportRequest>) => {
  try {
    const asset = decodeRuntimeAsset(data.source);
    const issues: DeformationIssue[] = [];
    function inspector(board: string, clip: string, output: DeformationIssue['output'] = 'Animation') {
      const reported = new Set<string>();
      return (frame: AnimationPreview) => {
        for (const [node, mesh] of frame.weighted) {
          const problems = mesh.warnings.filter(isPoseWarning);
          if (!problems.length || reported.has(node)) continue;
          reported.add(node);
          issues.push({ output, board, clip, node, time:frame.time, message:problems.join(' ') });
        }
      };
    }
    if ('inspectJson' in data) {
      // JSON has no bake frames. Check authored poses plus a bounded grid between them.
      for (const board of asset.artboards) {
        if (!board.weightedBindings.length) continue;
        for (const clip of board.clips) {
          const inspect = inspector(board.id,clip.id);
          const times = new Set<number>();
          for (const track of clip.tracks) for (const key of track.keys) times.add(key.time);
          const steps = Math.min(120, Math.ceil(clip.duration * 30));
          for (let i = 0; i <= steps; i++) times.add(clip.duration * (i / steps));
          for (const time of times) inspect(evaluateRuntimeClip(asset,board.id,clip.id,time));
        }
      }
      self.postMessage({issues} satisfies SvgExportResponse);
      return;
    }
    const { options, posterTime } = data;
    const board = options.artboard ?? asset.artboards[0]!.id;
    const inspect = inspector(board,options.clip);
    const { svg, fidelity } = bakeSvgWithFidelity(asset, options, inspect);
    if (asset.artboards.find(item => item.id === board)?.weightedBindings.length) {
      inspector(board,options.clip,'Poster')(evaluateRuntimeClip(asset,board,options.clip,posterTime));
    }
    self.postMessage({issues} satisfies SvgExportResponse);
    const poster = bakePosterSvg(asset, { ...options, time: posterTime });
    const { tolerance, ...fixedOptions } = options;
    let result: SvgExportResult = { svg, poster, fidelity };
    if (tolerance !== undefined) {
      try {
        const fixed = bakeSvgWithFidelity(asset, fixedOptions);
        result = { ...result, fixed: { bytes: new Blob([fixed.svg]).size, deviation: fixed.fidelity.maxDeviation } };
      } catch (error) {
        result = { ...result, fixed: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
    self.postMessage(result satisfies SvgExportResponse);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies SvgExportResponse);
  }
});
