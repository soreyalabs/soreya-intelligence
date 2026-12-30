import Anthropic from "@anthropic-ai/sdk";
import { getAddress, type Address } from "viem";
import { activeChain } from "soreya-indexer";
import type { Evidence, EvidenceKind } from "./evidence.js";
import { LIMITS, recordTokens, recordUnfinished, Stopped, untilStopped } from "./limits.js";
import { apiError } from "./loop.js";
import { EVIDENCE_PREAMBLE, evidenceBlock, GROUNDING_RULES, runTool, summarize } from "./studio.js";

/**
 * SOREYA Model Arena. Reads one report once, then asks two models the same question with byte-identical
 * system prompt, evidence and settings, in parallel. Each lane streams on its own; one lane failing never
 * stops the other. Latency is measured on the server; token counts come only from the API's usage field.
 */

export const ARENA_LANES = [
  { lane: "a", model: process.env.ARENA_MODEL_A || "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { lane: "b", model: process.env.ARENA_MODEL_B || "claude-haiku-5-5", label: "Claude Haiku 5.5" },
] as const;
export type Lane = (typeof ARENA_LANES)[number]["lane"];
export const ARENA_SETTINGS = { effort: "medium", maxTokens: LIMITS.arenaMaxOutputTokens, thinking: "adaptive (provider default)", tools: "none", fallbacks: "off" } as const;

const SYSTEM = `You are an on-chain analyst for ${activeChain.name} (chain ${activeChain.id}) inside the SOREYA app, answering in a side-by-side model comparison.

Your only data is the evidence attached to the user's message, with evidence id E1. ${EVIDENCE_PREAMBLE} You have no tools and cannot read anything else. If the question needs data that is not in the evidence, say it is not available in this report.

Rules:
${GROUNDING_RULES}
- Keep the answer under 350 words.`;

export type ArenaUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type ArenaEvent =
  | { type: "status"; label: string; state: "start" | "done" | "error" }
  | { type: "evidence"; evidence: Omit<Evidence, "data"> & { summary: string; chars: number } }
  | { type: "lane_start"; lane: Lane; model: string; label: string }
  | { type: "text"; lane: Lane; delta: string }
  | { type: "lane_done"; lane: Lane; model: string; stopReason: string | null; usage: ArenaUsage; ttftMs: number | null; totalMs: number; citations: { ids: string[]; count: number; unknown: string[] } }
  | { type: "lane_error"; lane: Lane; code: string; message: string; partial: boolean; ttftMs: number | null; totalMs: number }
  | { type: "done"; settings: typeof ARENA_SETTINGS }
  | { type: "error"; code: string; message: string };

const cites = (text: string, known: Set<string>) => {
  const all = [...text.matchAll(/\[(E\d+(?:\s*,\s*E\d+)*)\]/g)].flatMap((m) => m[1].split(",").map((x) => x.trim()));
  const ids = [...new Set(all)];
  return { ids, count: all.length, unknown: ids.filter((i) => !known.has(i)) };
};

/** Returns how many model requests were made (0 when the run stopped at the evidence step). */
export async function runArena(opts: { kind: EvidenceKind; address: string; question: string; emit: (e: ArenaEvent) => void; signal: AbortSignal }): Promise<number> {
  const { emit, signal } = opts;
  const address = getAddress(opts.address) as Address;
  const label = `${opts.kind === "token" ? "Scanning token" : "Analyzing wallet"} ${address.slice(0, 6)}…${address.slice(-4)}`;

  // 1. One read, shared by both lanes.
  emit({ type: "status", label, state: "start" });
  let ev: Evidence;
  try {
    ev = await untilStopped(runTool(opts.kind, address, "E1"), signal);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    emit({ type: "status", label, state: "error" });
    emit({ type: "error", code: "evidence", message: "The RPC or indexer did not respond for this address, so neither model was asked." });
    return 0;
  }
  emit({ type: "status", label, state: "done" });
  if (opts.kind === "token" && !(ev.data as { is_erc20?: boolean }).is_erc20) {
    emit({ type: "error", code: "not_token", message: "This address does not answer as an ERC-20 token. Compare it as a wallet instead. Neither model was asked." });
    return 0;
  }
  const block = evidenceBlock(ev);
  const { data: _d, ...meta } = ev;
  void _d;
  emit({ type: "evidence", evidence: { ...meta, summary: summarize(ev), chars: block.length } });

  // 2. Identical request body for both lanes; only `model` differs.
  const userText = `Report attached (one read, block ${ev.block}):\n${block}\n\nQuestion: ${opts.question}`;
  const client = new Anthropic({ maxRetries: 1, timeout: 90_000 });
  const known = new Set([ev.id]);

  await Promise.all(
    ARENA_LANES.map(async ({ lane, model, label: name }) => {
      emit({ type: "lane_start", lane, model, label: name });
      const t0 = performance.now();
      let ttft: number | null = null;
      let text = "";
      let startedWith: number | null = null;
      try {
        const stream = client.messages.stream(
          {
            model,
            max_tokens: ARENA_SETTINGS.maxTokens,
            system: SYSTEM,
            messages: [{ role: "user", content: userText }],
            output_config: { effort: ARENA_SETTINGS.effort },
          },
          { signal },
        );
        stream.on("streamEvent", (e) => {
          if (e.type === "message_start") startedWith = e.message.usage.input_tokens + (e.message.usage.cache_creation_input_tokens ?? 0) + (e.message.usage.cache_read_input_tokens ?? 0);
        });
        stream.on("text", (delta) => {
          if (ttft === null) ttft = Math.round(performance.now() - t0);
          text += delta;
          emit({ type: "text", lane, delta });
        });
        const msg = await stream.finalMessage();
        const u = msg.usage;
        recordTokens(u.input_tokens + (u.cache_creation_input_tokens ?? 0) + u.output_tokens + Math.ceil((u.cache_read_input_tokens ?? 0) / 10));
        const totalMs = Math.round(performance.now() - t0);
        if (msg.stop_reason === "refusal") {
          emit({ type: "lane_error", lane, code: "refusal", message: "This model declined the question.", partial: text.length > 0, ttftMs: ttft, totalMs });
          return;
        }
        emit({
          type: "lane_done",
          lane,
          model: msg.model,
          stopReason: msg.stop_reason,
          usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
          ttftMs: ttft,
          totalMs,
          citations: cites(text, known),
        });
      } catch (err) {
        const refused = startedWith === null && !signal.aborted && err instanceof Anthropic.APIError && typeof err.status === "number";
        if (!refused) recordUnfinished(startedWith, SYSTEM.length + userText.length, ARENA_SETTINGS.maxTokens);
        if (signal.aborted) return;
        const e = apiError(err);
        emit({ type: "lane_error", lane, code: e.code, message: e.message, partial: text.length > 0, ttftMs: ttft, totalMs: Math.round(performance.now() - t0) });
      }
    }),
  );
  emit({ type: "done", settings: ARENA_SETTINGS });
  return ARENA_LANES.length;
}
