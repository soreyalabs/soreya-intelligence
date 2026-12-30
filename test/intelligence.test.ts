import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Chain, ZERO } from "soreya-indexer/testing";
import { Claude } from "./claude.js";

const chain = new Chain(), claude = new Claude();
Object.assign(process.env, { RPC_URL: await chain.listen(), ANTHROPIC_BASE_URL: await claude.listen(), ANTHROPIC_API_KEY: "test", INDEXER_URL: "http://127.0.0.1:9/v2", DEPOSIT_ADDRESS: `0x${"d".repeat(40)}` });
const { chargeFor, metered, modelById, planDeposit, planRevoke, runAgent, runArena, runStudio, staticChecks, usdcOn } = await import("../src/index.js");
type TxPlan = import("../src/index.js").TxPlan;

const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const TOKEN = addr(0xaaa1), USDC = usdcOn(196)!, me = addr(1), spender = addr(2);
chain.created.set(TOKEN, 1).set(USDC.toLowerCase(), 1);
chain.symbols.set(USDC.toLowerCase(), "USDC");
chain.allowances.set(`${me} ${spender}`, 777n);
chain.moves.push({ block: 2, token: TOKEN, from: ZERO, to: me, value: 5_000_000n }, { block: 3, token: USDC.toLowerCase(), from: ZERO, to: me, value: 20_000_000n });

const signal = new AbortController().signal;
let events: any[] = [];
const emit = (e: object) => void events.push(e);
const of = (type: string) => events.filter((e) => e.type === type);
beforeEach(() => {
  events = [];
  claude.asked = [];
});
const once = (name: string, input: object, then = "Done.") => (body: any) => (body.messages.at(-1).content.some?.((c: any) => c.type === "tool_result") ? { text: [then] } : { tools: [{ name, input }] });

test("the analyst reads the chain, then answers with the evidence in hand", async () => {
  claude.next = once("scan_token", { address: TOKEN }, "Supply is 5 TEST [E1].");
  const used = await metered(() => runStudio({ history: [], message: "supply?", pins: [], emit, signal }));
  assert.equal(of("evidence")[0].evidence.id, "E1");
  const given = claude.asked[1].messages.at(-1).content[0].content;
  assert.match(given, /<evidence id="E1" kind="token"/);
  assert.match(given, /"total_supply":\{"v":"5 TEST","src":"rpc"\}/);
  assert.match(given, /"usd_price":\{"unavailable"/);
  assert.equal(of("text").map((e) => e.delta).join(""), "Supply is 5 TEST [E1].");
  assert.equal(used.tokens, 240);
});
test("a tool call with a bad address reads nothing and tells the model", async () => {
  claude.next = once("scan_token", { address: "0x1234" });
  await runStudio({ history: [], message: "x", pins: [], emit, signal });
  assert.equal(of("evidence").length, 0);
  assert.equal(claude.asked[1].messages.at(-1).content[0].is_error, true);
});
test("a model that never stops calling tools is cut off", async () => {
  claude.next = () => ({ tools: [{ name: "scan_token", input: { address: TOKEN } }] });
  await runStudio({ history: [], message: "loop", pins: [], emit, signal });
  assert.equal(claude.asked.length, 4);
  assert.equal(of("error")[0].code, "rounds");
});
test("a stopped answer makes no further model call", async () => {
  const c = new AbortController();
  claude.next = () => (c.abort(), { tools: [{ name: "scan_token", input: { address: TOKEN } }] });
  await runStudio({ history: [], message: "x", pins: [], emit, signal: c.signal });
  assert.equal(claude.asked.length, 1);
});

test("both models get the same request, and a citation to nothing is flagged", async () => {
  claude.next = (b) => ({ text: [b.model.includes("haiku") ? "Five [E1] and [E7]." : "Five [E1]."] });
  assert.equal(await runArena({ kind: "token", address: TOKEN, question: "supply?", emit, signal }), 2);
  const [x, y] = claude.asked;
  assert.notEqual(x.model, y.model);
  assert.deepEqual({ ...x, model: 0 }, { ...y, model: 0 });
  const unknown = Object.fromEntries(of("lane_done").map((e) => [e.lane, e.citations.unknown]));
  assert.deepEqual(unknown, { a: [], b: ["E7"] });
});
test("one model failing leaves the other's answer alone", async () => {
  claude.next = (b) => (b.model.includes("haiku") ? { status: 400 } : { text: ["Five [E1]."] });
  await runArena({ kind: "token", address: TOKEN, question: "supply?", emit, signal });
  assert.deepEqual([of("lane_done")[0].lane, of("lane_error")[0].lane], ["a", "b"]);
});
test("no model is asked about an address that isn't a token", async () => {
  assert.equal(await runArena({ kind: "token", address: addr(99), question: "?", emit, signal }), 0);
  assert.equal(claude.asked.length, 0);
});

const ok = (p: object): TxPlan => (assert.ok(!("rejected" in p), JSON.stringify(p)), p as TxPlan);
test("a revoke sets exactly one allowance to zero", async () => {
  const p = ok(await planRevoke(me, TOKEN, spender));
  assert.deepEqual(staticChecks(p), []);
  assert.deepEqual([p.steps[0].functionName, p.steps[0].args[1], p.steps[0].sim.status], ["approve", "0", "ok"]);
  assert.equal((await planRevoke(me, TOKEN, addr(3)) as { code: string }).code, "already_zero");
  assert.equal((await planRevoke(me, addr(98), spender) as { code: string }).code, "not_token");
});
test("a deposit goes only to the configured address, in exact amounts", async () => {
  const p = ok(await planDeposit(me, "12.5"));
  assert.deepEqual(staticChecks(p), []);
  assert.equal(p.counterparty.toLowerCase(), process.env.DEPOSIT_ADDRESS);
  assert.equal(p.steps[0].args[1], "12500000");
  for (const a of ["0", "0.5", "-1", "1e9", "abc", "1.1234567", "21"]) assert.ok("rejected" in (await planDeposit(me, a)), a);
});
test("a plan changed after it was built fails the wallet-side checks", async () => {
  const d = ok(await planDeposit(me, "12.5")), r = ok(await planRevoke(me, TOKEN, spender)), [s] = d.steps, [v] = r.steps;
  const bad: TxPlan[] = [
    { ...d, chainId: 1 }, { ...d, action: "revoke" }, { ...d, counterparty: spender }, { ...d, steps: [s, s] },
    { ...d, steps: [{ ...s, to: spender }] }, { ...d, token: TOKEN, steps: [{ ...s, to: TOKEN }] },
    { ...d, steps: [{ ...s, args: [s.args[0], "99999999"] }] }, { ...d, steps: [{ ...s, functionName: "approve" }] },
    { ...r, steps: [{ ...v, args: [v.args[0], "1"] }] }, { ...r, steps: [{ ...v, value: "1" as "0" }] }, { ...r, steps: [{ ...v, calldata: "0x00" }] },
  ];
  bad.forEach((p, i) => assert.ok(staticChecks(p).length, `change ${i} passed`));
});
test("the agent prepares one plan at most, and none on the wrong chain", async () => {
  const revoke = { name: "prepare_revoke", input: { token: TOKEN, spender } };
  claude.next = (b) => (b.messages.length > 1 ? { text: ["Ready."] } : { tools: [revoke, revoke] });
  await runAgent({ history: [], message: "revoke it", account: me, chainId: 196, emit, signal });
  assert.equal(of("plan").length, 1);
  assert.equal(of("rejection")[0].rejection.code, "one_plan");
  events = [];
  await runAgent({ history: [], message: "revoke it", account: me, chainId: 1, emit, signal });
  assert.equal(of("plan").length, 0);
  assert.equal(of("rejection")[0].rejection.code, "wrong_chain");
});

test("a charge is exact and rounded up once", () => {
  const m = modelById("claude-sonnet-5-5")!;
  assert.equal(chargeFor(m, 1_000, 500), 7_000n);
  assert.equal(chargeFor({ ...m, input: 0.1, output: 0.5 }, 1, 0), 1n);
  assert.equal(chargeFor(modelById("claude-haiku-5-5")!, 200_000, 0), 100_000n, "long input costs more");
});
