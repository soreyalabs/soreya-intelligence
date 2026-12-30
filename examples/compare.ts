// Two models, one report:   ANTHROPIC_API_KEY=... npx tsx examples/compare.ts <token> "<question>"
import { runArena } from "../src/index.js";

const [address = "0xB6CEceAB302E2E4948951eE7843FC24E92933061", question = "Can this token's supply grow?"] = process.argv.slice(2);
const text: Record<string, string> = { a: "", b: "" };
await runArena({
  kind: "token",
  address,
  question,
  signal: AbortSignal.timeout(110_000),
  emit: (e) => {
    if (e.type === "text") text[e.lane] += e.delta;
    if (e.type === "lane_done") console.log(`\n${e.model}: ${e.totalMs} ms, ${e.usage.output} tokens, ${e.citations.unknown.length} invented citations\n${text[e.lane]}`);
    if (e.type === "error" || e.type === "lane_error") console.error(e.message);
  },
});
