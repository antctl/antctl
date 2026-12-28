// What another script would use of a run (P74): it is run once against what is finished, nothing is
// written, and the finished steps it hasn't asked for by its first new step are named.
import type { Ledger } from '../../ledger/ledger.js';
import { isDroppedWait, OWN_KINDS, valueOf } from './calls.js';
import { replayScript } from './replay.js';

export async function changePreview(
  ledger: Ledger,
  run: string,
  source: string,
): Promise<{ kept?: number; again?: string[]; twins?: string[]; why?: string }> {
  const state = await ledger.scriptState(run);
  if (!state) return {};
  const finished = state.calls
    .filter((one) => one.answer !== null && one.epoch === state.run.epoch)
    .filter((one) => !OWN_KINDS.has(one.call.kind) && !isDroppedWait(one))
    .sort((a, b) => a.answeredSeq! - b.answeredSeq!);
  const out = await replayScript({
    file: `${state.run.flow}.js`,
    source,
    input: state.run.input,
    before: [],
    parts: state.options.parts ?? [],
    finished: finished.map((one) => ({
      id: one.call.id,
      step: one.step,
      value: valueOf({
        call: one.call,
        step: one.step,
        answer: one.answer!,
        source: one.source ?? 'report',
        raw: one.raw,
        outputs: state.outputs.filter((output) => output.entry === one.entry),
      }),
    })),
  });
  const again = finished.filter((one) => out.unused.includes(one.call.id)).map((one) => one.step);
  // The same call made fewer times than before: the ones left get the first results.
  const hash = (id: string): string => id.split(':')[0]!;
  const gone = finished.filter((one) => out.unused.includes(one.call.id));
  const twins = finished
    .filter((one) => !out.unused.includes(one.call.id))
    .filter((one) => gone.some((other) => hash(other.call.id) === hash(one.call.id)))
    .map((one) => one.step);
  return {
    ...(twins.length === 0 ? {} : { twins }),
    kept: finished.length - again.length,
    again,
    ...(out.state === 'failed' ? { why: out.why ?? 'it failed' } : {}),
  };
}
