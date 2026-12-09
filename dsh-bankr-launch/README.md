# dsh-bankr-launch

Bankr token launcher for DeepSeek Harness over [`@bankr/launch-sdk`](https://www.npmjs.com/package/@bankr/launch-sdk) (1.0.0, from npm — no sibling checkout): `bankr_status` (factory/pad reads), `bankr_plan` (launch dry-run), `bankr_register_pad` (your own launchpad), `bankr_launch` (ERC-20 + locked Uniswap v4 pool in one tx), `bankr_launch_info`, `bankr_launches` (Bankr's index), `bankr_claim` / `bankr_claim_all` (fee sweeps). Reads are free; execute tools sign per operation through `ctx.wallet` — no signing key in Node or config. This plugin replaces the retired mint.club `dsh-royalty-router`.

> The one workflow fact that surprises newcomers: this SDK cannot launch on Bankr's own pad (id 0) — Bankr signs those launches itself. Register your own open launchpad once per chain with `bankr_register_pad`, then pass its returned `launchpadId` (or set config `launchpadId`) to plan/launch. `bankr_launch` refuses pad 0 up front instead of failing on a missing signature.

## Tools

| Tool | Kind | Network | Notes |
|---|---|---|---|
| `bankr_status` | read | live RPC | Factory `paused`/`gated`, named quotes + default quote, registration bond + levers, and — for a `launchpadId` (arg or config) — the pad's bound terms (`knobs`/`atLaunch`/`switches`/payees). Check before registering or launching. |
| `bankr_plan` | read | live RPC | Full dry-run: validated input held to the pad's ranges, predicted token + poolId, frozen terms (`resolved`), economics + volume split, approvals, gas estimate. Signs nothing. Plans go stale (start tick / authorization fixed in them) — re-plan right before sending. |
| `bankr_register_pad` | execute | live RPC + sends tx | Registers your own open launchpad: one tx paying the registry bond. Default sole payee = the signing wallet at 10000 bps of the pad share. Returns the new `launchpadId`. Refused while paused/gated. |
| `bankr_launch` | execute | live RPC + sends txs | Approve (ERC-20 dev buys) → simulate → send → receipt parse; re-plans on a moved start tick / lapsed pin before broadcast. The wallet funds gas + any `devBuyAmount`. The deterministic-salt default makes a retry of the same intent read back the committed token instead of launching twice. |
| `bankr_launch_info` | read | live RPC + index | Chain facts (pool, hook, pad, fee schedules, buckets, recipients), trading status, an account's claimable fee state, and the Bankr index entry (null until indexed). `info: null` = not a Bankr launch on this chain. |
| `bankr_launches` | read | Bankr index | Newest-first listing on this chain; filter by `launchpadId`, `launcher`, `builder`, or name/symbol search; page via `cursor`. On Ethereum/BNB pass `visibility: 'all'` (index hides them by default). |
| `bankr_claim` | execute | live RPC + sends tx | Claim one launch's fees for an account (default: signing wallet): reports claimable-before, sends the claim tx(s) (`side: 'token'|'quote'` for one currency). Check `bankr_launch_info` first; never claim dust below gas. |
| `bankr_claim_all` | execute | live RPC + index + sends txs | Everything owed on this chain (all buckets + pull balances) as an ordered settle/withdraw batch with its plan. Live chains only (refused on forks). |

Reads are `presentCall: {kind:'read'}` — free, never gated, never metered. Execute tools are `presentCall: {kind:'execute'}` — metered/gated by treasury policy like any other spend.

Agent workflow: `bankr_status` (paused/gated? bond? pad terms) → `bankr_register_pad` once → `bankr_plan` (show the frozen terms before any spend) → `bankr_launch` → `bankr_launch_info` to verify → `bankr_claim`/`bankr_claim_all` whenever the keep clears gas.

## Config

```yaml
- id: bankr-launch
  config:
    chain: base          # base | robinhood | arbitrum | arc | ethereum | bnb
    chainId: 8453        # alternative spelling of chain (must agree if both set)
    rpcUrl: https://mainnet.base.org   # SDK chain default when unset; required on Arc
    # launchpadId: '7'   # your pad from bankr_register_pad (decimal string)
    # wallet: my-wallet  # dsh-wallet name signing the execute tools
    # indexRegistration: true        # register launches with Bankr's index at 5 confirmations
    # apiUrl: https://api.bankr.bot  # index API override
```

`inject = ['tools', 'wallet']`, so both must be mounted (same shape as `dsh-storage-synapse` — Cordis forbids touching a service the plugin does not declare). Reads never sign, but the plugin stays dormant where `dsh-wallet` is absent; `dsh-wallet-ethereum` is additionally required for signing, and execute tools need a `wallet:` name. The plugin holds no secrets: config carries names and public ids, signing happens per operation inside `dsh-wallet`. Bigint args arrive as decimal strings and are validated (`0x`-address shape, decimal-integer shape, fee-split totals) with actionable errors; everything economic beyond shape is the SDK's to refuse against the pad's live ranges, with its coded errors surfaced unchanged.

`FORK_RPC` (else `RPC`) overrides the RPC URL — reads/plans against a local fork node. The SDK's shipped contract addresses still apply (a fork client with a custom contract record is not wired).

## Exactly-once (execute tools)

`bankr_launch` / `bankr_register_pad` / `bankr_claim` / `bankr_claim_all` run through one attempt ledger per mount: concurrent runs for one intent share a single send, settled runs replay, and a caller that times out (3-minute bound) leaves the send running so the retry finds the late result instead of double-sending. Sends serialize per wallet (`withWalletLane`: no shared nonces), and repeats after ambiguous outcomes read back first where a read-back exists:

- **Launch:** the salt is derived deterministically from the canonical launch input, so `plan()` predicts the exact token a committed launch created; `launchInfo` there + an ERC-20 name match proves our launch mined (restart cover). Pass an explicit `salt` (e.g. vanity-mined) to override — read-back then uses your salt via the same plan.
- **Claim:** zero claimable in both currencies proves the claim already landed.
- **Register pad / claim-all:** no reliable read-back (a pad id exists only in its receipt; owed-state moves with every trade) — ledger-only; after a timeout, check `bankr_status`/`bankr_launch_info` before retrying a registration (it pays a second bond).

## Trust notes (mirror in tool descriptions)

- `bankr_plan` is a dry-run: terms it shows are what would freeze *now*; the start tick can move between plan and send (the SDK re-plans before broadcast, and refuses loudly after).
- Pad 0 and signer-gated pads are unsupported: this SDK version cannot obtain Bankr's or a pad signer's authorization. Own open pads launch unsigned.
- A dev buy is real money from the signing wallet (native `msg.value` or an ERC-20 approval the SDK sends first); quote/slippage terms are frozen at launch like everything else.
- Launch terms (fees, supply, splits, curve, extension) are immutable once mined — `bankr_plan`'s `resolved` is the last free look.
- Index reads lag the chain: a fresh launch may read `index: null` until Bankr's indexer/registration catches up; chain reads (`bankr_launch_info.info`) are authoritative.

## Tests

Offline proofs, no network: `tests/bankr.spec.ts` (chain resolution, input translation/validation incl. deterministic salt + pad-0 refusal, JSON safety, stubbed-client status/plan/info/index/register/claim, wallet-bridge RSV assembly, docker/native profile rows) and `tests/exactly-once.spec.ts` (attempt keys, ledger attach/replay/timeout-late-settle/retry, wallet-lane branching, stubbed launch/claim read-backs, hook verdicts). Live launch paths are covered by `@bankr/launch-sdk`'s own suite; a funded end-to-end (register → plan → launch → claim on a fork with the SDK's `fork` client) is deliberately not duplicated here.
