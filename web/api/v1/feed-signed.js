// GET /api/v1/feed-signed?chainId=<id>&adapter=<address>&assetId=<ppi index>
//
// Signs ONE SignedFeedAdapter payload with the 2-of-3 oracle signer set, bound to the adapter's
// digest: keccak256(DOMAIN "PLANET_FEED_V1", adapter, chainId, assetId, price1e18, quality, timestamp).
// A consumer (venue, borrower, keeper) submits it in ITS OWN transaction via adapter.submit(payload,
// sigs) and pays that gas — the price they settle at is the one they just put on-chain, visible in the
// same block. The publisher pays nothing.
//
// assetId is the PPI asset index (0..13) the adapter was deployed with; price = that asset's current
// on-chain PPI price (1e6) scaled to 1e18; quality = its riskState (0 normal / 1 caution / 2 frozen).
import { keccak256, encodeAbiParameters, parseAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { rateLimit } from "../_ratelimit.js";

const KEY = process.env.ORACLE_SIGNER_KEY || "";
const KEY2 = process.env.ORACLE_SIGNER_KEY_2 || "";
const BASE = process.env.PUBLIC_BASE || "https://ppppp.space";
const DOMAIN = keccak256(new TextEncoder().encode("PLANET_FEED_V1"));

export default async function handler(req, res) {
  if (!rateLimit(req, res, { limit: 8, name: "feed-signed" })) return;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).json({ error: { code: "method_not_allowed", message: "GET only." } });
  }
  if (!KEY || !KEY2) {
    return res.status(503).json({ error: { code: "not_configured", message: "signer keys missing (2-of-3)." } });
  }

  const chainId = Number(req.query.chainId);
  const adapter = String(req.query.adapter || "");
  const assetId = Number(req.query.assetId);
  if (!Number.isInteger(chainId) || chainId <= 0) return res.status(400).json({ error: { code: "bad_request", message: "chainId required" } });
  if (!/^0x[0-9a-fA-F]{40}$/.test(adapter)) return res.status(400).json({ error: { code: "bad_request", message: "adapter address required" } });
  if (!Number.isInteger(assetId) || assetId < 0) return res.status(400).json({ error: { code: "bad_request", message: "assetId (PPI index) required" } });

  try {
    const r = await fetch(BASE + "/api/v1/ppi", { headers: { "cache-control": "no-cache" } });
    if (!r.ok) throw new Error("ppi api " + r.status);
    const j = await r.json();
    const a = (j.assets || []).find((x) => Number(x.index) === assetId);
    if (!a) return res.status(404).json({ error: { code: "unknown_asset", message: "assetId not in the PPI basket (0..13)" } });

    const price1e18 = BigInt(a.currentPrice) * 10n ** 12n; // PPI prices are 1e6 fixed; the adapter uses 1e18
    // quality = worst of (global staleness, this asset's riskState) - same rule the index computes:
    // >6h or any frozen asset => 2 (frozen); >30min or caution => 1; else 0.
    const age = Number(j.oracleAgeSeconds ?? 0);
    const rs = Number(a.riskState ?? 0);
    const quality = age > 6 * 3600 || rs >= 2 ? 2 : age > 30 * 60 || rs === 1 ? 1 : 0;
    const timestamp = BigInt(Math.floor(Date.now() / 1000) + 60); // slight lead; adapter rejects >5min ahead

    const digest = keccak256(
      encodeAbiParameters(
        parseAbiParameters("bytes32, address, uint256, uint256, uint256, uint8, uint64"),
        [DOMAIN, adapter, BigInt(chainId), BigInt(assetId), price1e18, quality, timestamp],
      ),
    );
    const account = privateKeyToAccount(KEY.startsWith("0x") ? KEY : "0x" + KEY);
    const account2 = privateKeyToAccount(KEY2.startsWith("0x") ? KEY2 : "0x" + KEY2);
    const s1 = await account.sign({ hash: digest });
    const s2 = await account2.sign({ hash: digest });
    const sigs = "0x" + s1.slice(2) + s2.slice(2);

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      chainId,
      adapter,
      assetId,
      symbol: a.symbol ?? null,
      source: "PPI index asset (currentPrice, riskState)",
      payload: {
        assetId: String(assetId),
        price1e18: price1e18.toString(),
        quality,
        timestamp: timestamp.toString(),
      },
      sigs,
      digest,
      signer: account.address,
      generatedAt: new Date().toISOString(),
      how: "call adapter.submit(payload, sigs) in your own transaction; you pay the gas",
    });
  } catch (e) {
    return res.status(503).json({ error: { code: "sign_failed", message: e.message } });
  }
}
