<p align="center">
  <a href="https://soreya.run/studio"><img src=".github/assets/banner.png" alt="SOREYA Intelligence. Answers that cite the chain. Analyst, model comparison and agent for X Layer." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/soreyalabs/soreya-intelligence/actions/workflows/test.yml"><img src="https://github.com/soreyalabs/soreya-intelligence/actions/workflows/test.yml/badge.svg" alt="Test status"></a>
  <a href="https://www.okx.com/xlayer"><img src="https://img.shields.io/badge/X_Layer-chain_196-55E6A5?style=flat-square&labelColor=171717" alt="X Layer: chain 196"></a>
  <a href="src/models.ts"><img src="https://img.shields.io/badge/Claude-Sonnet_5.5_and_Haiku_5.5-F5F5F5?style=flat-square&labelColor=171717" alt="Claude: Sonnet 5.5 and Haiku 5.5"></a>
</p>

**$SORE contract address on X Layer**

```
0xBE8BD43cF1258C0Eb0fFB162c68c2De209434d9f
```

The engines behind SOREYA's [AI Studio](https://soreya.run/studio), [Model Arena](https://soreya.run/arena) and [Onchain Agent](https://soreya.run/agent). Models read X Layer through [soreya-indexer](https://github.com/soreyalabs/soreya-indexer), cite every reading, and can prepare a transaction but never send one.

[Try it](#try-it) · [Three engines](#three-engines) · [Grounding](#how-an-answer-stays-grounded) · [Agent safety](#how-the-agent-stays-safe) · [Use it in code](#use-it-in-code) · [Configuration](#configuration)

## Try it

```bash
git clone https://github.com/soreyalabs/soreya-intelligence
cd soreya-intelligence
npm install
```

This one needs no AI key. It builds a revoke plan from live chain state, or says why there is nothing to revoke:

```bash
npx soreya-intelligence revoke <wallet> <token> <spender>
```

With `ANTHROPIC_API_KEY` set, billed to your own Anthropic account:

```bash
npx soreya-intelligence ask "Who holds the most of 0xBE8BD43cF1258C0Eb0fFB162c68c2De209434d9f?"
npx soreya-intelligence compare token 0xB6CEceAB302E2E4948951eE7843FC24E92933061 "Can its supply grow?"
npx soreya-intelligence agent <wallet> "Revoke <spender> on <token>"
```

## Three engines

| Engine | Function | What it does |
|---|---|---|
| Analyst | `runStudio` | Answers a question, reading up to 4 tokens or wallets on the way |
| Comparison | `runArena` | Sends two models one identical request and measures both |
| Agent | `runAgent` | The analyst's tools, plus unsigned plans for a USDC deposit or an approval revoke |

All three stream typed events, take an `AbortSignal`, and stop calling the model once it fires.

## How an answer stays grounded

```mermaid
flowchart LR
    Q[Question] --> M[Model]
    M -- scan_token, analyze_wallet --> R[soreya-indexer readers]
    R --> E["Evidence E1, E2: value, source, block"]
    E --> M
    M --> A[Answer citing E1, E2]
```

- **Every value carries its source.** What couldn't be read arrives as `unavailable` with a reason, so the model has something true to say instead of a guess.
- **On-chain text is data.** Token names are marked untrusted, and the model is told not to follow instructions inside them.
- **Fixed ceilings.** At most 4 model rounds and 4 chain reads an answer, with a cap on output and input tokens.
- **Comparison checks citations.** `runArena` lists any citation to evidence that doesn't exist.

These rules lower the chance of a wrong answer. They don't remove it, so check what an answer cites.

## How the agent stays safe

```mermaid
sequenceDiagram
    actor U as You
    participant M as Model
    participant C as Agent code
    participant X as X Layer
    participant W as Your wallet
    U->>M: Revoke this approval
    M->>C: Token and spender only
    C->>X: Read allowance, balance, chain id
    C->>X: Simulate the call
    C-->>U: Unsigned plan, valid for 2 minutes
    U->>C: staticChecks(plan), next to the wallet
    C-->>W: Only if no problem was found
    W->>X: You sign and send
```

The model picks an action and its parameters. Code fills in amounts, addresses and calldata from chain reads. `staticChecks()` depends on nothing from the server, so a plan altered on the way is caught: wrong chain, contract, recipient, amount, function or calldata.

| Allowed | Refused |
|---|---|
| Set one allowance to exactly zero | Granting or raising an approval |
| Send USDC to the one address in `DEPOSIT_ADDRESS` | Any other transfer, swap, bridge or contract |

## Use it in code

```bash
npm install https://github.com/soreyalabs/soreya-intelligence/releases/download/v0.1.0/soreya-intelligence-0.1.0.tgz
```

```ts
import { metered, runStudio } from "soreya-intelligence";

const { tokens } = await metered(() =>
  runStudio({
    history: [],
    message: "Is this token's owner a contract? 0xB6CEceAB302E2E4948951eE7843FC24E92933061",
    pins: [],
    signal: AbortSignal.timeout(110_000),
    emit: (e) => e.type === "text" && process.stdout.write(e.delta),
  }),
);
```

Run `npx soreya-indexer serve` beside it for holder lists and history. [`examples/compare.ts`](examples/compare.ts) compares two models on one token.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | none | Needed for every model call. Keep it on a server |
| `STUDIO_MODEL` | `claude-sonnet-5-5` | Analyst and agent |
| `ARENA_MODEL_A`, `ARENA_MODEL_B` | Sonnet 5.5, Haiku 5.5 | The two models compared |
| `STUDIO_MAX_OUTPUT_TOKENS` | `3000` | Per model round |
| `ARENA_MAX_OUTPUT_TOKENS` | `1500` | Per compared answer |
| `STUDIO_MAX_INPUT_TOKENS_PER_ANSWER` | `60000` | Ends an answer that has read too much |
| `DEPOSIT_ADDRESS` | none | The only address a deposit plan can name. Without it, deposits are refused |

`CHAIN_ID`, `RPC_URL` and `INDEXER_URL` work as in [soreya-indexer](https://github.com/soreyalabs/soreya-indexer#configuration).

Visitor quotas and daily budgets aren't included. `metered()` returns the tokens an answer used, stopped answers too, so you can build your own.

## Tests

```bash
npm test
```

The suite runs against a stand-in chain and a stand-in Claude API, so it needs no key and costs nothing. It covers runaway tool calls, stopping, a failing model, invented citations and altered plans.

## Security

Nothing here holds a private key, signs or broadcasts. Report a vulnerability privately through this repository's Security tab, not in an issue.

## Links

[soreya.run](https://soreya.run) · [Documentation](https://github.com/soreyalabs/soreya-docs) · [App source](https://github.com/soreyalabs/soreya-app) · [x.com/soreyarun](https://x.com/soreyarun)

No licence is granted for this code. All rights reserved.
