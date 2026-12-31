// Deploy the full fixed RWA set and wire it, leaving the pool PAUSED.
//   Registry + LendingPool + RiskReserve + SignedFeedAdapter(for PAXG) — all post-audit code.
//
// env: CHAIN=ethereum|arbitrum|local   RPC=...   USDC=0x...   PAXG=0x...   ASSET_ID=3
//      SIGNERS=0x..,0x..  (default: read from the Arbitrum oracle 0x0daf...)   ORACLE=...
//      LTV_BPS=7000 CAUTION_LTV_BPS=6000 LIQ_BPS=8000 CAP=0 DEBT_CEILING=0
//      PRIVATE_KEY (optional; else read from the local .env.local)
// Idempotent: state in rwa-v2-deployment.json.
import { createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum, mainnet, foundry } from "viem/chains";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const A = JSON.parse(readFileSync("./rwa-artifacts.json", "utf8"));
const STATE = "./rwa-v2-deployment.json";
const st = existsSync(STATE) ? JSON.parse(STATE) : {};
const save = () => writeFileSync(STATE, JSON.stringify(st, null, 1));

const CHAIN = process.env.CHAIN || "local";
const CHAINS = { ethereum: mainnet, arbitrum, local: foundry };
const chain = CHAINS[CHAIN] || foundry;
const RPC = process.env.RPC || (CHAIN === "local" ? "http://127.0.0.1:8545" : "https://eth.llamarpc.com");
const USDC = process.env.USDC || "";
const PAXG = process.env.PAXG || "";
const ASSET_ID = BigInt(process.env.ASSET_ID || "3");
const LTV = BigInt(process.env.LTV_BPS || "7000");
const CAUTION = BigInt(process.env.CAUTION_LTV_BPS || "6000");
const LIQ = BigInt(process.env.LIQ_BPS || "8000");
const ORACLE = process.env.ORACLE || "0x0daf541ef7e41402070bc549f91475ab368d1824";
const ARB_RPC = process.env.ARB_RPC || "https://arb1.arbitrum.io/rpc";

function key() {
  if (process.env.PRIVATE_KEY) return process.env.PRIVATE_KEY;
  const env = readFileSync("E:/Protocol Bank/.env.local", "utf8");
  return env.match(/^AGENT_TEST_WALLET_PRIVATE_KEY=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
}

const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(key().startsWith("0x") ? key() : "0x" + key());
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const wait = async (h) => { const rc = await pub.waitForTransactionReceipt({ hash: h }); if (rc.status !== "success") throw new Error("tx failed " + h); return rc; };

async function signers() {
  if (process.env.SIGNERS) return process.env.SIGNERS.split(",").map((s) => s.trim());
  const arb = createPublicClient({ chain: arbitrum, transport: http(ARB_RPC) });
  const abi = [{ name: "signerCount", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
               { name: "signers", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] }];
  const n = Number(await arb.readContract({ address: ORACLE, abi, functionName: "signerCount" }));
  const out = [];
  for (let i = 0; i < n; i++) out.push(await arb.readContract({ address: ORACLE, abi, functionName: "signers", args: [BigInt(i)] }));
  return out;
}

console.log(`chain: ${chain.name} (${chain.id}) | payer: ${account.address} | balance: ${(await pub.getBalance({ address: account.address })).toString()} wei`);
if (!USDC || !PAXG) { console.error("USDC and PAXG are required"); process.exit(1); }

const deploy = async (name, args, k) => {
  if (st[k]) { console.log(k, "exists:", st[k]); return st[k]; }
  const h = await wallet.deployContract({ abi: A[name].abi, bytecode: A[name].bytecode, args });
  const rc = await wait(h);
  st[k] = rc.contractAddress; save();
  console.log(k, ":", st[k], "gas", rc.gasUsed);
  return st[k];
};
const send = async (addr, abi, fn, args) => { const h = await wallet.writeContract({ address: addr, abi, functionName: fn, args }); return wait(h); };

st.registry      = await deploy("CollateralRegistry", [account.address], "registry");
st.pool          = await deploy("LendingPool", [USDC, st.registry, account.address], "pool");
st.reserve       = await deploy("RiskReserve", [USDC, account.address], "reserve");
st.signedAdapter = st.signedAdapter || await (async () => {
  const sg = await signers();
  if (sg.length < 2) throw new Error("need 2+ signers");
  console.log("signers:", sg.join(", "));
  const h = await wallet.deployContract({ abi: A.SignedFeedAdapter.abi, bytecode: A.SignedFeedAdapter.bytecode, args: [account.address, sg, 2, ASSET_ID] });
  const rc = await wait(h); st.signedAdapter = rc.contractAddress; save();
  console.log("signedAdapter :", st.signedAdapter, "gas", rc.gasUsed);
  return st.signedAdapter;
})();

// wiring (idempotent: set again is cheap and harmless)
if (!st.wired) {
  await send(st.pool, A.LendingPool.abi, "setRiskReserve", [st.reserve]);
  await send(st.reserve, A.RiskReserve.abi, "setPool", [st.pool]);
  await send(st.registry, A.CollateralRegistry.abi, "setAsset", [PAXG, st.signedAdapter, LTV, CAUTION, LIQ]);
  if (process.env.CAP && process.env.CAP !== "0") await send(st.registry, A.CollateralRegistry.abi, "setAssetCap", [PAXG, BigInt(process.env.CAP)]);
  if (process.env.DEBT_CEILING && process.env.DEBT_CEILING !== "0") await send(st.pool, A.LendingPool.abi, "setDebtCeiling", [BigInt(process.env.DEBT_CEILING)]);
  st.wired = true; save();
  console.log("wired: riskReserve, reserve.pool, asset LTV", LTV.toString(), "/", CAUTION.toString(), "/", LIQ.toString());
}

// always leave the pool paused after a fresh deployment
const p = await pub.readContract({ address: st.pool, abi: A.LendingPool.abi, functionName: "paused" });
if (!p) { await send(st.pool, A.LendingPool.abi, "setPaused", [true]); console.log("pool paused"); }

// verification
const reg = st.registry, pool = st.pool, res = st.reserve, sa = st.signedAdapter;
const out = {
  registry: reg, pool, reserve: res, signedAdapter: sa, usdc: USDC, paxg: PAXG,
  paused: await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "paused" }),
  owner: await pub.readContract({ address: reg, abi: A.CollateralRegistry.abi, functionName: "owner" }),
  assetEnabled: (await pub.readContract({ address: reg, abi: A.CollateralRegistry.abi, functionName: "assets", args: [PAXG] }))[0],
};
console.log("VERIFY:", JSON.stringify(out));
console.log("next: (1) consumer submits a feed-signed payload to signedAdapter  (2) allowlist pilot  (3) unpause when audit is in place");
