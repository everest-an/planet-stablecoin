# Consumer-paid price refresh — integration note for venues

*Status: 2026-12 · live on Arbitrum One (PlanetCore). The lending contracts read the same feed through PPIFeedAdapter.*

## The one-line version

The PPI on-chain is a **pull oracle**: prices are signed off-chain for free by the 2-of-3
signer set, and **whoever needs a fresh price submits the batch in its own transaction and
pays the gas**. Nobody is allowed to charge for the signature, nobody is needed to
permission a submission, and the value a venue settles at is the value it put on-chain in
that same transaction.

If nobody submits for 6 hours the index is *frozen* (`riskLevel = 2`): the number is still
readable, but a market built on it must be close-only / no new borrowing. That is a signal,
not a failure.

## What the feed gives you

`GET https://ppppp.space/api/v1/price-signed` →

```json
{
  "oracle": "0x0daf…1824", "core": "0x61de…cbbb", "chainId": 42161,
  "generatedAt": "2026-12-31T03:18:18.204Z", "signer": "0x…",
  "payloads": [
    { "index": 0, "symbol": "CL=F", "price": "…", "volatility": "0",
      "liquidity": "1000000", "riskState": 0, "timestamp": "…", "sig": "0x…" }
  ]
}
```

- 14 payloads, one per asset (index 0..13).
- `sig` is 130 bytes: two 65-byte signatures (r‖s‖v) from independent signer keys, checked
  by `SignedPriceOracle` (threshold 2).
- Each signature binds `DOMAIN("PLANET_PRICE_V1")`, oracle address, chainId, core address,
  asset index, price, volatility, liquidity, riskState and timestamp — a payload signed for
  one chain or one asset cannot be replayed on another.
- `timestamp` is minted as `max(now + 120s, lastOracleUpdate + 1) + index`. It is always
  ahead of the current on-chain clock and strictly increasing with index. Submit in index
  order (the batch below does).

## How to submit — one transaction for the whole basket

`PlanetCore.updatePriceSigned(p, sig)` is open to anyone. Submitting 14 of them one by one
costs 14 transactions; `Multicall3.aggregate3` does it in one, with `allowFailure: true`.

```js
import { createWalletClient, custom, encodeFunctionData, parseAbi } from "viem";

const CORE = "0x61de052af7cb7dc957a07b1e6298152bb851cbbb";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11"; // Arbitrum One

const CORE_ABI = parseAbi([
  "function updatePriceSigned((uint256 index, uint64 price, uint64 volatility, uint64 liquidity, uint8 riskState, uint64 timestamp) p, bytes sigs)",
]);
const MC_ABI = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

const feed = await (await fetch("https://ppppp.space/api/v1/price-signed")).json();
const calls = feed.payloads.map((p) => ({
  target: CORE,
  allowFailure: true,
  callData: encodeFunctionData({
    abi: CORE_ABI,
    functionName: "updatePriceSigned",
    args: [
      { index: BigInt(p.index), price: BigInt(p.price), volatility: BigInt(p.volatility),
        liquidity: BigInt(p.liquidity), riskState: p.riskState, timestamp: BigInt(p.timestamp) },
      p.sig,
    ],
  }),
}));

const wallet = createWalletClient({ account, chain: arbitrum, transport: custom(window.ethereum) });
const hash = await wallet.writeContract({
  address: MULTICALL3, abi: MC_ABI, functionName: "aggregate3", args: [calls], gas: 3_500_000n,
});
```

Every successful sub-call emits `PriceUpdated(index, price, ppi, timestamp)` from PlanetCore,
so the result is countable from the receipt (`logs` from the core address).

### Cost (measured, Arbitrum One, Dec 2026)

| item | value |
|---|---|
| gas for a full 14-asset batch | ≈ 2.12M gas |
| cost at 0.02 gwei L2 gas + L1 data | ≈ 0.000042 ETH |
| frequency for "normal" quality | once per ≤ 30 min; once per 4.5 h keeps it out of frozen |
| wallet balance that covers a month of 4.8 batches/day | ≈ 0.006 ETH |

A venue that already sends a transaction (a settlement, a borrow, a liquidation) can put
the `updatePriceSigned` call **in the same transaction** ahead of its own logic and settle
against the price it just made canonical. That is the intended use.

## What the index says after a push

`PPIFeedAdapter` (used by the collateral registry) turns PlanetCore state into
`(price, riskLevel)`:

| condition | riskLevel | effect on borrowing (planned config: 70 % / 60 % / LIQ 80 %) |
|---|---|---|
| age ≤ 30 min, no asset caution/frozen | 0 normal | full LTV (70 %) |
| age 30 min – 6 h, or any asset caution | 1 caution | lower LTV (60 %) |
| age > 6 h, or any asset riskState = 2 | 2 frozen | no new borrowing |

`age` is measured from `lastOracleUpdate`; a timestamp slightly in the future counts as age
zero (that is how the +120s lead is treated).

## Edge cases a venue should handle

- **50 % jump guard.** `_applyPrice` rejects a price that moves more than 50 % from the
  last on-chain price for that asset. With `allowFailure: true` the other 13 assets still
  land; the rejected one keeps its old price and needs an owner-forced update (or a fresh
  batch once the guard passes). Always re-read `lastOracleUpdate` after a partial batch.
- **Timestamp ordering.** A payload is only valid while `timestamp > lastOracleUpdate`.
  A batch fetched before someone else's push may be partly stale. Fetch → submit → re-read;
  if some payloads were rejected because the clock moved, fetch again and resubmit only the
  remaining ones. `relayer/submit-signed.mjs` does exactly this for the automated fallback.
- **Paused core.** If both mints and redeems are paused, `updatePriceSigned` reverts
  (`IsPaused`). That is the only governance switch that stops submissions.
- **Rate limit.** The public endpoint allows 8 requests/min per IP. Cache the signed batch
  for the duration of one submission; do not loop on it.
- **Single-asset feed for the lending adapter.** `SignedFeedAdapter.submit(payload, sigs)`
  takes one asset at a time (`/api/v1/feed-signed?chainId=&adapter=&assetId=`), with quality
  folded in and the digest bound to the adapter address. It is compiled and tested; it will
  be deployed with the post-audit RWA set, not before.

## For the browser

`https://ppppp.space/rwa#refresh` does the whole flow with an injected wallet: fetch the
batch, show the current on-chain oracle age and data-quality flag, submit the 14 prices in
one transaction, report how many were accepted. It is the same code path a venue would
embed.

## Honest limits

- This is a keeper-less design: **nobody is paid to keep the index fresh**. When the
  operator's own relayer runs out of gas the index freezes until a consumer pushes it.
  That is the deliberate trade for not promising a subsidised feed; the refresh box and
  this note exist so a consumer can act on it in under a minute.
- The 2-of-3 signer set is an operator-controlled multisig of independent keys, not a
  decentralised validator set. A venue that needs stronger guarantees should wait for the
  licensed audit and the key-ceremony write-up.
- Not a third-party licensed audit. See `https://ppppp.space/audit`.
