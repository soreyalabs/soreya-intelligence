import type Anthropic from "@anthropic-ai/sdk";
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, erc20Abi, formatEther, formatUnits, getAddress, isAddress, parseUnits, type Address } from "viem";
import { activeChain, intelContext, multiRead, val } from "soreya-indexer";
import { runToolLoop, type ToolHandler } from "../loop.js";
import { EVIDENCE_PREAMBLE, GROUNDING_RULES, INTEL_TOOLS, intelHandlers, STUDIO_MODEL, type StudioEvent, type StudioTurn } from "../studio.js";
import { usdcOn } from "../usdc.js";
import { PLAN_TTL_MS, type PlanRejection, type PlanStep, type StepSim, type TxPlan } from "./types.js";

const usdc = usdcOn(activeChain.id);
/** Where deposits go. Only from the server's own settings, never from the model or the user. */
const depositAddress = () => (isAddress(process.env.DEPOSIT_ADDRESS ?? "") ? getAddress(process.env.DEPOSIT_ADDRESS!) : undefined);

/**
 * The engine behind SOREYA's Onchain Agent. The analyst's loop and read tools, plus two actions that build UNSIGNED plans: deposit USDC
 * to one configured address, and revoke an ERC-20 approval. Amounts, addresses, calldata and simulation come from code
 * and live chain reads. The server never holds keys, never signs and never broadcasts.
 */

export type AgentEvent = StudioEvent | { type: "plan"; plan: TxPlan } | { type: "rejection"; rejection: PlanRejection };

const SYSTEM = `You are the SOREYA Onchain Agent for ${activeChain.name} (chain ${activeChain.id}). You read tokens and wallets, and prepare two kinds of unsigned transaction for the connected wallet.

What you can do:
- Read: scan_token, analyze_wallet, read_balances (USDC and OKB of any address), read_allowance (what a spender may move).
- Prepare, for the CONNECTED wallet only: prepare_deposit (send USDC to the configured deposit address) and prepare_revoke (set one ERC-20 allowance to zero). Each builds an unsigned plan from live chain state and simulates it. The user sees a card with exact amounts, network, addresses and risks, and signs it in their own wallet.

Hard limits:
- You never send, sign or broadcast anything, and you never say a transaction was sent, confirmed or completed. Say the plan is ready for review and signing.
- Only these two actions are supported. Refuse anything else (other transfers, swaps, bridging, granting or raising an approval, other contracts, other chains) and say it is not supported.
- Never ask for, accept or repeat a private key, seed phrase or password.
- If a prepare tool rejects, explain the reason plainly and what the user can do. Do not work around it.
- Before preparing, make sure the user actually asked for that action. Prepare at most one plan per answer. Never choose a spender or an amount the user did not name.
- A revoke needs the full token address and the full spender address. Ask for whichever is missing.

Evidence: tool results carry evidence ids (E1, E2, ...) or a plan id. ${EVIDENCE_PREAMBLE}
${GROUNDING_RULES}`;

const addr = (description: string) => ({ type: "string" as const, description: `${description}, 0x followed by 40 hex characters` });
const TOOLS: Anthropic.Beta.BetaTool[] = [
  ...INTEL_TOOLS,
  { name: "read_balances", description: "Read an address's USDC and OKB balances at the latest block.", input_schema: { type: "object", properties: { address: addr("Address to read") }, required: ["address"], additionalProperties: false }, strict: true },
  { name: "read_allowance", description: "Read how much of an ERC-20 token a spender may move from an owner.", input_schema: { type: "object", properties: { token: addr("ERC-20 token"), owner: addr("Owner"), spender: addr("Spender") }, required: ["token", "owner", "spender"], additionalProperties: false }, strict: true },
  { name: "prepare_deposit", description: "Build an unsigned plan to send USDC from the CONNECTED wallet to the configured deposit address.", input_schema: { type: "object", properties: { amount: { type: "string", description: "USDC amount as a decimal, for example 25 or 12.5" } }, required: ["amount"], additionalProperties: false }, strict: true },
  { name: "prepare_revoke", description: "Build an unsigned plan that sets one ERC-20 allowance of the CONNECTED wallet to zero.", input_schema: { type: "object", properties: { token: addr("ERC-20 token"), spender: addr("Spender to revoke") }, required: ["token", "spender"], additionalProperties: false }, strict: true },
];

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const reject = (action: PlanRejection["action"], code: string, reason: string): PlanRejection => ({ rejected: true, action, code, reason });

async function simulate(account: Address, to: Address, functionName: "transfer" | "approve", args: readonly [Address, bigint], block: bigint): Promise<StepSim> {
  const c = intelContext().client;
  try {
    await c.simulateContract({ address: to, abi: erc20Abi, functionName, args, account, blockNumber: block });
    let gas: string | undefined;
    try {
      gas = (await c.estimateContractGas({ address: to, abi: erc20Abi, functionName, args, account })).toString();
    } catch {}
    return { status: "ok", block: block.toString(), gas };
  } catch (e) {
    const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    return { status: "failed", block: block.toString(), error: r instanceof ContractFunctionRevertedError ? (r.data?.errorName ?? r.reason ?? r.shortMessage) : "simulation failed" };
  }
}

async function tokenFacts(token: Address, account: Address, spender: Address) {
  const c = intelContext();
  const [chainId, code, block, eth] = await Promise.all([c.client.getChainId(), c.client.getCode({ address: token }), c.client.getBlockNumber(), c.client.getBalance({ address: account })]);
  const r = await multiRead(
    c,
    [
      { address: token, abi: erc20Abi, functionName: "symbol" },
      { address: token, abi: erc20Abi, functionName: "decimals" },
      { address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] },
      { address: token, abi: erc20Abi, functionName: "allowance", args: [account, spender] },
    ],
    block,
  );
  return { chainId, hasCode: !!code && code !== "0x", block, eth, symbol: val<string>(r[0]), decimals: val<number>(r[1]), balance: val<bigint>(r[2]), allowance: val<bigint>(r[3]) };
}

function build(action: TxPlan["action"], account: Address, token: Address, counterparty: Address, block: bigint, functionName: "transfer" | "approve", amount: bigint, title: string, target: string, sim: StepSim, rest: Pick<TxPlan, "summary" | "lines" | "risks" | "checks">): TxPlan {
  const args = [counterparty, amount] as const;
  const step: PlanStep = { index: 1, title, to: token, target, functionName, args: [counterparty, amount.toString()], calldata: encodeFunctionData({ abi: erc20Abi, functionName, args }), value: "0", sim };
  return { id: Math.random().toString(36).slice(2, 10), action, chainId: activeChain.id, network: activeChain.name, account, createdAt: Date.now(), block: block.toString(), expiresAt: Date.now() + PLAN_TTL_MS, token, counterparty, steps: [step], ...rest };
}

export async function planDeposit(account: Address, raw: string): Promise<TxPlan | PlanRejection> {
  const token = usdc, to = depositAddress();
  if (!token || !to) return reject("deposit", "closed", "No deposit address is configured.");
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(raw.trim())) return reject("deposit", "amount", "Give a USDC amount with at most six decimals.");
  const amount = parseUnits(raw.trim(), 6);
  if (amount < 1_000_000n) return reject("deposit", "amount", "The smallest deposit is 1 USDC.");
  const f = await tokenFacts(token, account, to);
  if (f.chainId !== activeChain.id || !f.hasCode || f.symbol !== "USDC" || f.decimals !== 6) return reject("deposit", "unverified_target", "USDC couldn't be verified on this network.");
  if ((f.balance ?? 0n) < amount) return reject("deposit", "balance", `The wallet holds ${formatUnits(f.balance ?? 0n, 6)} USDC.`);
  if (f.eth === 0n) return reject("deposit", "no_gas", "The wallet has no OKB for the network fee.");
  const sim = await simulate(account, token, "transfer", [to, amount], f.block);
  return build("deposit", account, token, to, f.block, "transfer", amount, `Send ${formatUnits(amount, 6)} USDC to the deposit address`, "USDC", sim, {
    summary: `Deposit ${formatUnits(amount, 6)} USDC.`,
    lines: [
      { label: "Sends", value: `${formatUnits(amount, 6)} USDC`, raw: amount.toString(), src: "rpc" },
      { label: "Deposit address", value: to, src: "rpc" },
      { label: "Balance after", value: `${formatUnits((f.balance ?? 0n) - amount, 6)} USDC`, src: "derived" },
    ],
    risks: ["A transfer can't be undone. Only the owner of the deposit address can send it back.", "USDC's issuer can freeze accounts or pause the token."],
    checks: [`RPC chain id ${f.chainId} matches ${activeChain.name}`, `USDC at ${token} has code, 6 decimals`, `Deposit address ${to} comes from the server's settings`],
  });
}

export async function planRevoke(account: Address, tokenRaw: string, spenderRaw: string): Promise<TxPlan | PlanRejection> {
  if (!isAddress(tokenRaw, { strict: false }) || !isAddress(spenderRaw, { strict: false })) return reject("revoke", "address", "Give the full token and spender addresses.");
  const token = getAddress(tokenRaw), spender = getAddress(spenderRaw);
  const f = await tokenFacts(token, account, spender);
  if (f.chainId !== activeChain.id) return reject("revoke", "wrong_chain", "The RPC is on another chain.");
  if (!f.hasCode || f.decimals === undefined || f.allowance === undefined) return reject("revoke", "not_token", "That address isn't an ERC-20 token on this network.");
  if (f.allowance === 0n) return reject("revoke", "already_zero", "That spender has no allowance from this wallet. Nothing to revoke.");
  if (f.eth === 0n) return reject("revoke", "no_gas", "The wallet has no OKB for the network fee.");
  const sim = await simulate(account, token, "approve", [spender, 0n], f.block);
  const cur = f.allowance >= 2n ** 255n ? "Unlimited" : `${formatUnits(f.allowance, f.decimals)} ${f.symbol ?? ""}`.trim();
  return build("revoke", account, token, spender, f.block, "approve", 0n, `Set the allowance of ${short(spender)} to zero`, f.symbol ?? "token", sim, {
    summary: `Revoke ${short(spender)}'s permission to move ${f.symbol ?? "this token"}.`,
    lines: [
      { label: "Token", value: `${f.symbol ?? "?"} ${token}`, src: "rpc" },
      { label: "Spender", value: spender, src: "rpc" },
      { label: "Allowance now", value: cur, raw: f.allowance.toString(), src: "rpc" },
      { label: "Allowance after", value: "0", src: "derived" },
    ],
    risks: ["Any app that relies on this approval stops working until you approve it again.", "A revoke doesn't recover tokens that were already moved."],
    checks: [`RPC chain id ${f.chainId} matches ${activeChain.name}`, `${token} has code and answers as an ERC-20`, "The approval amount is exactly zero"],
  });
}

const planForModel = (p: TxPlan) =>
  JSON.stringify({ plan_id: p.id, status: "READY_FOR_USER_REVIEW_AND_SIGNING (nothing has been sent)", action: p.action, summary: p.summary, network: `${p.network} (${p.chainId})`, account: p.account, lines: p.lines.map((l) => `${l.label}: ${l.value}`), simulation: p.steps[0].sim.status === "failed" ? `FAILED: ${p.steps[0].sim.error}` : "ok", risks: p.risks, expires: new Date(p.expiresAt).toISOString() });

export async function runAgent(opts: { history: StudioTurn[]; message: string; account: string | null; chainId: number | null; emit: (e: AgentEvent) => void; signal: AbortSignal }) {
  const { emit, signal } = opts;
  const { handlers: intel, nextId } = intelHandlers(emit);
  const account: Address | null = opts.account && isAddress(opts.account, { strict: false }) ? getAddress(opts.account) : null;
  let plans = 0;

  const deliver = async (action: PlanRejection["action"], make: (a: Address) => Promise<TxPlan | PlanRejection>) => {
    const label = `Preparing ${action} plan`;
    emit({ type: "status", label, state: "start" });
    let r: TxPlan | PlanRejection;
    if (!account) r = reject(action, "no_wallet", "No wallet is connected. Connect a wallet to prepare transactions.");
    else if (opts.chainId !== activeChain.id) r = reject(action, "wrong_chain", `The connected wallet is on chain ${opts.chainId ?? "unknown"}. Switch it to ${activeChain.name} (${activeChain.id}) first.`);
    else if (plans >= 1) r = reject(action, "one_plan", "Only one plan is prepared per answer. Ask for the next action after reviewing this one.");
    else {
      plans++; // taken before building, or two calls made together would both pass
      r = await make(account).catch(() => reject(action, "state_unavailable", "The RPC did not respond. Try again."));
      if ("rejected" in r) plans--;
    }
    if ("rejected" in r) {
      emit({ type: "status", label, state: "error" });
      emit({ type: "rejection", rejection: r });
      return { content: `REJECTED (${r.code}): ${r.reason}`, isError: true };
    }
    emit({ type: "status", label, state: "done" });
    emit({ type: "plan", plan: r });
    return { content: planForModel(r) };
  };
  const read = async (label: string, address: string, title: string, fn: () => Promise<{ block: bigint; data: object; summary: string }>) => {
    emit({ type: "status", label, state: "start" });
    try {
      const r = await fn();
      emit({ type: "status", label, state: "done" });
      const id = nextId();
      emit({ type: "evidence", evidence: { id, kind: "wallet", address, title, block: r.block.toString(), chainId: activeChain.id, explorer: `${activeChain.blockExplorers!.default.url}/address/${address}`, summary: r.summary } });
      return { content: `<evidence id="${id}" address="${address}" block="${r.block}">${JSON.stringify({ src: "rpc", ...r.data })}</evidence>` };
    } catch {
      emit({ type: "status", label, state: "error" });
      return { content: "The RPC did not respond. The data is unavailable right now.", isError: true };
    }
  };
  const str = (v: unknown) => (typeof v === "string" ? v : "");

  const handlers: Record<string, ToolHandler> = {
    ...intel,
    read_balances: async (i) => {
      const raw = str(i.address);
      if (!isAddress(raw, { strict: false })) return { content: "Not a valid 0x address.", isError: true };
      const a = getAddress(raw);
      return read(`Reading balances of ${short(a)}`, a, `Balances of ${short(a)}`, async () => {
        const c = intelContext();
        const block = await c.client.getBlockNumber();
        const [r, eth] = await Promise.all([usdc ? multiRead(c, [{ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] }], block) : [], c.client.getBalance({ address: a, blockNumber: block })]);
        const held = val<bigint>(r[0]);
        const data = { usdc: held === undefined ? { unavailable: "read failed" } : formatUnits(held, 6), okb: formatEther(eth) };
        return { block, data, summary: `USDC ${held === undefined ? "unavailable" : formatUnits(held, 6)} · OKB ${Number(formatEther(eth)).toFixed(4)}` };
      });
    },
    read_allowance: async (i) => {
      const [t, o, s] = [str(i.token), str(i.owner), str(i.spender)];
      if (![t, o, s].every((x) => isAddress(x, { strict: false }))) return { content: "Give full token, owner and spender addresses.", isError: true };
      const token = getAddress(t);
      return read(`Reading an allowance on ${short(token)}`, token, `Allowance on ${short(token)}`, async () => {
        const f = await tokenFacts(token, getAddress(o), getAddress(s));
        if (f.allowance === undefined) throw new Error("not a token");
        return { block: f.block, data: { token, owner: getAddress(o), spender: getAddress(s), symbol: f.symbol, allowance: f.allowance >= 2n ** 255n ? "unlimited" : formatUnits(f.allowance, f.decimals ?? 18) }, summary: f.allowance === 0n ? "allowance 0" : "allowance set" };
      });
    },
    prepare_deposit: (i) => deliver("deposit", (a) => planDeposit(a, str(i.amount))),
    prepare_revoke: (i) => deliver("revoke", (a) => planRevoke(a, str(i.token), str(i.spender))),
  };

  const ctx = account
    ? `Connected wallet: ${account} on chain ${opts.chainId ?? "unknown"}${opts.chainId === activeChain.id ? "" : ` (WRONG CHAIN: expected ${activeChain.id})`}.`
    : "No wallet is connected. You can read data, but cannot prepare transactions.";
  const messages: Anthropic.Beta.BetaMessageParam[] = opts.history.map((t) => ({ role: t.role, content: t.text }));
  messages.push({ role: "user", content: [{ type: "text", text: ctx }, { type: "text", text: opts.message }] });

  await runToolLoop({ model: STUDIO_MODEL, system: SYSTEM, tools: TOOLS, handlers, messages, emit: emit as (e: AgentEvent) => void, signal });
}
