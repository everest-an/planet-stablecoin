// Consumer side of the pull oracle: take the signed feed and submit it on-chain, paying the gas.
// This is what a venue would embed in its own transaction; run standalone it acts as a keeper.
//
// Usage: node submit-signed.mjs [--dry-run]
// Env:   RPC (default Arbitrum One), API (default the public feed), PRIVATE_KEY (payer)
import { createPublicClient, createWalletClient, http, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";

const RPC = process.env.RPC ?? "https://arb1.arbitrum.io/rpc";
const API = process.env.API ?? "https://ppppp.space/api/v1/price-signed";
const DRY = process.argv.includes("--dry-run");
const MOVED_ONLY = process.argv.includes("--moved-only");
const STALE_HRS = (() => { const i = process.argv.indexOf("--if-stale"); return i > -1 ? Number(process.argv[i + 1]) : 0; })();
const ASSET_ABI = [
  { name: "assets", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }],
    outputs: [{ type: "uint64" }, { type: "uint64" }, { type: "uint64" }, { type: "uint64" }, { type: "uint64" }, { type: "uint8" }, { type: "uint64" }] },
];
const CORE_ABI = [
  { name: "lastOracleUpdate", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  {
    name: "updatePriceSigned",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "p",
        type: "tuple",
        components: [
          { name: "index", type: "uint256" },
          { name: "price", type: "uint64" },
          { name: "volatility", type: "uint64" },
          { name: "liquidity", type: "uint64" },
          { name: "riskState", type: "uint8" },
          { name: "timestamp", type: "uint64" },
        ],
      },
      { name: "sigs", type: "bytes" },
    ],
    outputs: [],
  },
];

const feed = await (await fetch(API, { headers: { "cache-control": "no-cache" } })).json();
if (!feed.payloads?.length) {
  console.error("feed empty:", JSON.stringify(feed).slice(0, 200));
  process.exit(1);
}
const core = feed.core;
const pub = createPublicClient({ chain: arbitrum, transport: http(RPC) });
const last = await pub.readContract({ address: core, abi: CORE_ABI, functionName: "lastOracleUpdate" });
if (STALE_HRS > 0 && last > 0n) {
  const age = BigInt(Math.floor(Date.now() / 1000)) - BigInt(last);
  if (age < BigInt(Math.round(STALE_HRS * 3600))) {
    console.log("oracle fresh (age " + age + "s < " + STALE_HRS + "h) - a consumer already paid, skip");
    process.exit(0);
  }
}
console.log(`feed generated ${feed.generatedAt} | core ${core} | lastOracleUpdate ${last}`);

const usable = feed.payloads.filter((p) => BigInt(p.timestamp) > last);
console.log(`payloads: ${feed.payloads.length} | newer than on-chain: ${usable.length}`);
let toSubmit = usable;
if (MOVED_ONLY && usable.length) {
  toSubmit = [];
  for (const p of toSubmit) {
    const a = await pub.readContract({ address: core, abi: ASSET_ABI, functionName: "assets", args: [BigInt(p.index)] });
    const onChain = a[2]; // currentPrice
    const signed = BigInt(p.price);
    if (onChain === 0n) { toSubmit.push(p); continue; }
    const diff = onChain > signed ? onChain - signed : signed - onChain;
    if (diff * 10000n > onChain * 2n) toSubmit.push(p); // moved more than 2 bps
  }
  if (toSubmit.length === 0) toSubmit = [usable[0]]; // nothing moved: still refresh the global clock
  console.log(`moved-only: ${toSubmit.length}/${usable.length} to submit`);
}
if (!usable.length) {
  console.log("nothing to submit — the on-chain value is already at or past this batch");
  process.exit(0);
}

if (DRY) {
  console.log("dry run — would submit", toSubmit.length, "updates");
  process.exit(0);
}

const pk = process.env.PRIVATE_KEY;
if (!pk) {
  console.error("PRIVATE_KEY required to submit (this is the party that pays gas)");
  process.exit(1);
}
const account = privateKeyToAccount(pk.startsWith("0x") ? pk : "0x" + pk);
const wallet = createWalletClient({ account, chain: arbitrum, transport: http(RPC) });
console.log("payer:", account.address, "balance:", formatUnits(await pub.getBalance({ address: account.address }), 18), "ETH");

let ok = 0;
for (const p of usable) {
  const payload = {
    index: BigInt(p.index),
    price: BigInt(p.price),
    volatility: BigInt(p.volatility),
    liquidity: BigInt(p.liquidity),
    riskState: p.riskState,
    timestamp: BigInt(p.timestamp),
  };
  try {
    const hash = await wallet.writeContract({
      address: core,
      abi: CORE_ABI,
      functionName: "updatePriceSigned",
      args: [payload, p.sig],
    });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error("reverted " + hash);
    ok++;
    console.log(`#${p.index} ${p.symbol} -> ${p.price} (gas ${rc.gasUsed})`);
  } catch (e) {
    console.error(`#${p.index} ${p.symbol} FAILED: ${e.shortMessage || e.message}`);
  }
}
console.log(`submitted ${ok}/${usable.length}`);
if (ok === 0) {
  console.error("no payload was accepted - the index is still stale (check the relayer balance / RPC)");
  process.exit(1);
}
