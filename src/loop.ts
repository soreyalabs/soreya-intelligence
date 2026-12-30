import Anthropic from "@anthropic-ai/sdk";
import { LIMITS, recordTokens, recordUnfinished, untilStopped } from "./limits.js";

/**
 * The bounded streaming tool loop shared by the analyst (studio.ts) and the agent.
 * Tools are plain async handlers that validate their own input and return text for the model.
 * Nothing here can sign or send a transaction; handlers only read chain state or build unsigned plans.
 */

export type LoopEvent =
  | { type: "text"; delta: string }
  | { type: "done"; stopReason: string | null; model: string; usage: { input: number; output: number; cacheRead: number }; fallback: boolean }
  | { type: "error"; code: string; message: string };

export type ToolResult = { content: string; isError?: boolean };
export type ToolHandler = (input: Record<string, unknown>) => Promise<ToolResult>;

export async function runToolLoop(opts: {
  model: string;
  system: string;
  tools: Anthropic.Beta.BetaTool[];
  handlers: Record<string, ToolHandler>;
  messages: Anthropic.Beta.BetaMessageParam[];
  emit: (e: LoopEvent) => void;
  signal: AbortSignal;
  maxRounds?: number;
  maxToolCalls?: number;
  maxTokens?: number;
}) {
  const { emit, signal, messages } = opts;
  const maxRounds = opts.maxRounds ?? LIMITS.maxRounds;
  const maxToolCalls = opts.maxToolCalls ?? LIMITS.maxToolReads;
  const client = new Anthropic({ maxRetries: 2, timeout: 110_000 });
  let toolCalls = 0;
  let wroteText = false;
  const usage = { input: 0, output: 0, cacheRead: 0 };
  let fallback = false;

  for (let round = 0; round < maxRounds; round++) {
    if (signal.aborted) return;
    const stream = client.beta.messages.stream(
      {
        model: opts.model,
        max_tokens: opts.maxTokens ?? LIMITS.maxOutputTokens,
        system: opts.system,
        tools: toolCalls >= maxToolCalls ? [] : opts.tools,
        messages,
        output_config: { effort: "medium" },
        cache_control: { type: "ephemeral" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal },
    );
    let first = true;
    let startedWith: number | null = null;
    stream.on("streamEvent", (e) => {
      if (e.type === "message_start") startedWith = e.message.usage.input_tokens + (e.message.usage.cache_creation_input_tokens ?? 0) + (e.message.usage.cache_read_input_tokens ?? 0);
    });
    stream.on("text", (delta) => {
      // Separate prose written before a tool call from the text written after it.
      if (first && wroteText && !/^\s/.test(delta)) emit({ type: "text", delta: "\n\n" });
      first = false;
      wroteText = true;
      emit({ type: "text", delta });
    });
    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await stream.finalMessage();
    } catch (err) {
      const refused = startedWith === null && !signal.aborted && err instanceof Anthropic.APIError && typeof err.status === "number";
      if (!refused) recordUnfinished(startedWith, opts.system.length + JSON.stringify(messages).length, opts.maxTokens ?? LIMITS.maxOutputTokens);
      if (signal.aborted) return;
      emit(apiError(err));
      return;
    }
    const u = msg.usage;
    usage.input += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    usage.output += u.output_tokens;
    usage.cacheRead += u.cache_read_input_tokens ?? 0;
    recordTokens(u.input_tokens + (u.cache_creation_input_tokens ?? 0) + u.output_tokens + Math.ceil((u.cache_read_input_tokens ?? 0) / 10));
    if (msg.content.some((b) => b.type === "fallback")) fallback = true;

    const toolUses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (msg.stop_reason === "refusal") {
      emit({ type: "error", code: "refusal", message: "The model declined this request. Try rephrasing it." });
      return;
    }
    if (msg.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: msg.content });
      continue;
    }
    if (msg.stop_reason !== "tool_use" || toolUses.length === 0) {
      emit({ type: "done", stopReason: msg.stop_reason, model: msg.model, usage, fallback });
      return;
    }
    if (usage.input >= LIMITS.maxInputTokensPerAnswer) {
      emit({ type: "error", code: "answer_budget", message: "This answer reached its usage limit before finishing. Ask a narrower question or start a new conversation." });
      return;
    }
    messages.push({ role: "assistant", content: msg.content });
    const reads = Promise.all(
      toolUses.map(async (t): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
        const h = opts.handlers[t.name];
        if (!h) return { type: "tool_result", tool_use_id: t.id, is_error: true, content: `Unknown tool ${t.name}.` };
        if (++toolCalls > maxToolCalls) return { type: "tool_result", tool_use_id: t.id, is_error: true, content: `Tool budget for this answer (${maxToolCalls} calls) is used up. Answer from what you have and say what was not done.` };
        const input = t.input && typeof t.input === "object" ? (t.input as Record<string, unknown>) : {};
        try {
          const r = await h(input);
          return { type: "tool_result", tool_use_id: t.id, content: r.content, is_error: r.isError || undefined };
        } catch {
          return { type: "tool_result", tool_use_id: t.id, is_error: true, content: "The tool failed unexpectedly. Its data is unavailable." };
        }
      }),
    );
    let results: Awaited<typeof reads>;
    try {
      results = await untilStopped(reads, signal);
    } catch {
      return; // stopped while reading the chain: no further model call is made
    }
    messages.push({ role: "user", content: results });
  }
  emit({ type: "error", code: "rounds", message: "The answer needed more steps than allowed. Ask a narrower question." });
}

/** Anthropic refused because of the account's money, not the request: a spend limit, no credit, or an account hold. */
export function isBudgetError(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError)) return false;
  if (err.status === 402 || err.type === "billing_error") return true;
  if (err.errorCode && /spend_limit|billing|on_hold|ramp_limit/.test(err.errorCode)) return true;
  // Older answers carry no type or code: a 400 whose text names the credit balance or a usage limit.
  return err.status === 400 && /credit balance|usage limit|spend limit/i.test(err.apiMessage ?? err.message);
}

export function apiError(err: unknown): Extract<LoopEvent, { type: "error" }> {
  if (isBudgetError(err)) return { type: "error", code: "provider_budget", message: "The AI provider account has no budget left." };
  if (err instanceof Anthropic.AuthenticationError) return { type: "error", code: "auth", message: "The AI provider rejected the server's API key. Set a valid ANTHROPIC_API_KEY." };
  if (err instanceof Anthropic.PermissionDeniedError) return { type: "error", code: "permission", message: "The API key is not allowed to use this model." };
  if (err instanceof Anthropic.NotFoundError) return { type: "error", code: "model_not_found", message: "This model is not available to the server's API key." };
  if (err instanceof Anthropic.RateLimitError) return { type: "error", code: "rate_limit", message: "The AI provider is rate limiting requests. Wait a moment and try again." };
  if (err instanceof Anthropic.APIError && err.status === 529) return { type: "error", code: "overloaded", message: "The AI provider is overloaded right now. Try again in a minute." };
  if (err instanceof Anthropic.BadRequestError) return { type: "error", code: "bad_request", message: "The request was rejected by the AI provider. Try a shorter conversation." };
  if (err instanceof Anthropic.InternalServerError) return { type: "error", code: "provider", message: "The AI provider had an error. Try again." };
  if (err instanceof Anthropic.APIConnectionError) return { type: "error", code: "network", message: "Could not reach the AI provider. Try again." };
  if (err instanceof Anthropic.APIError) return { type: "error", code: `api_${err.status ?? "unknown"}`, message: "The AI provider returned an error. Try again." };
  return { type: "error", code: "stream", message: "The response stream was interrupted. Try again." };
}
