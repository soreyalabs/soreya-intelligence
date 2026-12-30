import { encodeFunctionData, erc20Abi, getAddress, isAddress } from "viem";
import { activeChain } from "soreya-indexer";
import { usdcOn } from "../usdc.js";
import type { PlanStep, TxPlan } from "./types.js";

/** Pure plan verification: run it where the wallet is, right before asking it to sign. */
export const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export const abiArgs = (s: PlanStep): readonly [`0x${string}`, bigint] => [getAddress(s.args[0]), BigInt(s.args[1])];

/**
 * Static guardrails, re-checked in the browser before any wallet prompt. A plan that fails any of them
 * cannot be signed from this card, whatever the server or model said.
 */
export function staticChecks(plan: TxPlan): string[] {
  const problems: string[] = [];
  const usdc = usdcOn(activeChain.id);
  if (plan.chainId !== activeChain.id) problems.push(`Plan is for chain ${plan.chainId}, this app runs on ${activeChain.id}.`);
  if (plan.steps.length !== 1) problems.push("A plan has exactly one step.");
  for (const s of plan.steps) {
    if (s.value !== "0") problems.push("The step sends OKB, which no supported action does.");
    if (!isAddress(s.args[0] ?? "", { strict: false }) || !/^\d+$/.test(s.args[1] ?? "")) {
      problems.push("The step's arguments are malformed.");
      continue;
    }
    if (!eq(s.to, plan.token)) problems.push("The step targets a different contract than the plan names.");
    if (!eq(s.args[0], plan.counterparty)) problems.push("The step names a different address than the plan.");
    if (plan.action === "deposit") {
      if (s.functionName !== "transfer") problems.push("A deposit must be a transfer.");
      if (!usdc || !eq(s.to, usdc)) problems.push("The step's token isn't USDC on this network.");
      if (BigInt(s.args[1]) === 0n) problems.push("The deposit amount is zero.");
    } else if (plan.action === "revoke") {
      if (s.functionName !== "approve") problems.push("A revoke must be an approval.");
      if (s.args[1] !== "0") problems.push("A revoke must set the allowance to exactly zero.");
    } else problems.push("Unsupported action.");
    try {
      if (encodeFunctionData({ abi: erc20Abi, functionName: s.functionName, args: abiArgs(s) }) !== s.calldata) problems.push("Calldata does not match the function and arguments.");
    } catch {
      problems.push("Arguments do not encode.");
    }
  }
  return problems;
}
