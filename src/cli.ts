#!/usr/bin/env node
import type { AddressInfo } from "node:net";
import { activeChain, close, serve } from "soreya-indexer";
import { metered, planRevoke, runAgent, runArena, runStudio, staticChecks, type AgentEvent, type ArenaEvent } from "./index.js";

const USAGE = `soreya-intelligence, for ${activeChain.name} (chain ${activeChain.id})

  ask "<question>"                        answer with cited chain readings
  compare token|wallet <address> "<question>"   two models, one report
  agent <wallet address> "<request>"      read, or prepare an unsigned deposit or revoke
  revoke <wallet> <token> <spender>       build and check a revoke plan. No AI key needed`;

const [cmd, ...a] = process.argv.slice(2);
if (!((cmd === "ask" && a[0]) || (cmd === "compare" && /^(token|wallet)$/.test(a[0] ?? "") && a[2]) || (cmd === "agent" && a[1]) || (cmd === "revoke" && a[2]))) {
  console.error(USAGE);
  process.exit(2);
}
if (cmd !== "revoke" && !process.env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY first.");
  process.exit(2);
}

// The readers need an index. Without INDEXER_URL, run one here for the length of this command.
const s = cmd === "revoke" || process.env.INDEXER_URL ? undefined : await serve(0);
if (s) process.env.INDEXER_URL = `http://127.0.0.1:${(s.address() as AddressInfo).port}/v2`;
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());

const lanes = new Map<string, string>();
const emit = (e: AgentEvent | ArenaEvent) => {
  if (e.type === "text" && "lane" in e) lanes.set(e.lane, (lanes.get(e.lane) ?? "") + e.delta);
  else if (e.type === "text") process.stdout.write(e.delta);
  else if (e.type === "status" && e.state !== "start") console.error(`[${e.state}] ${e.label}`);
  else if (e.type === "evidence") console.error(`[${e.evidence.id}] ${e.evidence.title}, block ${e.evidence.block}`);
  else if (e.type === "plan") console.log(JSON.stringify({ ...e.plan, problems: staticChecks(e.plan) }, null, 2));
  else if (e.type === "lane_done") console.log(`\n## ${e.model}\n${lanes.get(e.lane)}\n\n${e.usage.input} in, ${e.usage.output} out, first text ${e.ttftMs} ms, total ${e.totalMs} ms, citations to nothing: ${e.citations.unknown.join(", ") || "none"}`);
  else if (e.type === "lane_error" || e.type === "error") {
    console.error(`[${e.code}] ${e.message}`);
    process.exitCode = 1;
  }
};

if (cmd === "revoke") {
  const p = await planRevoke(a[0] as `0x${string}`, a[1], a[2]);
  console.log(JSON.stringify("rejected" in p ? p : { ...p, problems: staticChecks(p) }, null, 2));
} else {
  const signal = stop.signal;
  const r = await metered(() =>
    cmd === "ask" ? runStudio({ history: [], message: a[0], pins: [], emit, signal })
      : cmd === "compare" ? runArena({ kind: a[0] as "token" | "wallet", address: a[1], question: a[2], emit, signal })
      : runAgent({ history: [], message: a[1], account: a[0], chainId: activeChain.id, emit, signal }),
  );
  if (r.error) throw r.error;
  console.error(`\n${r.tokens} tokens`);
}
s?.close();
s?.closeAllConnections();
if (s) await close();
