/**
 * Unsigned transaction plans produced by the Onchain Agent. JSON-safe (bigints as decimal strings) so the
 * same object travels server -> model -> browser. The browser re-verifies every field before a wallet signs.
 */

export type PlanAction = "deposit" | "revoke";

export type StepSim = { status: "ok"; block: string; gas?: string } | { status: "failed"; block: string; error: string };

export type PlanStep = {
  index: number;
  title: string;
  to: `0x${string}`;
  target: string;
  functionName: "transfer" | "approve";
  args: string[];
  calldata: `0x${string}`;
  value: "0";
  sim: StepSim;
};

export type PlanLine = { label: string; value: string; raw?: string; src: "rpc" | "derived" };

export type TxPlan = {
  id: string;
  action: PlanAction;
  chainId: number;
  network: string;
  account: `0x${string}`;
  createdAt: number;
  block: string;
  expiresAt: number;
  token: `0x${string}`;
  /** Deposit address or the spender being revoked. */
  counterparty: `0x${string}`;
  checks: string[];
  summary: string;
  lines: PlanLine[];
  risks: string[];
  steps: PlanStep[];
};

export type PlanRejection = { rejected: true; action: PlanAction | "unsupported"; reason: string; code: string };

export const PLAN_TTL_MS = 120_000;
