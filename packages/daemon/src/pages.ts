/**
 * Pages of a run: `r3` is the run, `r3.2` its steps 201-400. Pages are an address, not separate
 * runs: step ids count across the whole run, and the prompt, origin and final response belong to
 * the run. The boundaries are fixed, so a reference such as `r3.2` in feedback.md stays valid.
 */
export const STEPS_PER_PAGE = 200;

export const RUN_ID = /^r[0-9]{1,12}$/;
const RUN_REF = /^(r[0-9]{1,12})(?:\.([1-9][0-9]{0,8}))?$/;

/** Page holding a step (page 1 for a run without steps). */
export const pageOf = (step_id: number): number => Math.max(1, Math.ceil(step_id / STEPS_PER_PAGE));
export const pageId = (run_id: string, page: number): string => `${run_id}.${page}`;

/** "r3" or "r3.2"; undefined if it is neither. */
export function parseRunRef(ref: string): { run_id: string; page?: number } | undefined {
  const m = RUN_REF.exec(ref);
  if (!m) return undefined;
  return m[2] === undefined ? { run_id: m[1]! } : { run_id: m[1]!, page: Number(m[2]) };
}

/** First and last step shown: one page, or (no page) the latest steps, a page's worth of them. */
export function stepRange(last_step: number, page?: number): { from: number; to: number } {
  if (page === undefined) return { from: Math.max(1, last_step - STEPS_PER_PAGE + 1), to: last_step };
  return { from: (page - 1) * STEPS_PER_PAGE + 1, to: Math.min(page * STEPS_PER_PAGE, last_step) };
}
