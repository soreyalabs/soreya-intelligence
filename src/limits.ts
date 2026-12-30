import { AsyncLocalStorage } from "node:async_hooks";

const num = (v: string | undefined, d: number) => (v && Number(v) >= 0 ? Number(v) : d);

/** Per-answer caps. How many answers a visitor may ask for is the caller's job. */
export const LIMITS = {
  maxRounds: 4,
  maxToolReads: 4,
  maxOutputTokens: num(process.env.STUDIO_MAX_OUTPUT_TOKENS, 3000),
  maxInputTokensPerAnswer: num(process.env.STUDIO_MAX_INPUT_TOKENS_PER_ANSWER, 60_000),
  arenaMaxOutputTokens: num(process.env.ARENA_MAX_OUTPUT_TOKENS, 1500),
};

const meters = new AsyncLocalStorage<{ tokens: number }>();
/** Runs one answer and returns the tokens it used, however it ended. Cached input counts a tenth. */
export async function metered(work: () => Promise<unknown>): Promise<{ tokens: number; error?: unknown }> {
  const m = { tokens: 0 };
  try {
    await meters.run(m, work);
    return m;
  } catch (error) {
    return { ...m, error };
  }
}
export function recordTokens(n: number) {
  const m = meters.getStore();
  if (m) m.tokens += n;
}
/** A model call that never reported its usage: counts its input plus everything it was allowed to write. */
export function recordUnfinished(input: number | null, promptChars: number, maxOut: number) {
  recordTokens((input ?? Math.ceil(promptChars / 3)) + maxOut);
}

export class Stopped extends Error {}
/** Resolves with the work, or rejects as soon as the run is stopped, so slow chain reads never hold a stopped run open. */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(new Stopped());
  }
  return new Promise<T>((ok, no) => {
    const onAbort = () => no(new Stopped());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(ok, no).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
