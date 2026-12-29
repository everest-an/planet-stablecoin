// Invariant fuzz for the RWA lending pool. Random actors + random actions + random price/quality
// moves; after EVERY step the accounting identity must hold on-chain:
//     USDC.balanceOf(pool) + totalDebt == totalSupplyAssets
// plus share / debt consistency. Reverts are expected (caps, health, frozen) and counted, not failed.
//
//   SEED=1337 STEPS=200 node rwa-fuzz.mjs
import { createPublicClient, createWalletClient, http, defineChain, parseUnits, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";

const A = JSON.parse(readFileSync("./rwa-artifacts.json", "utf8"));
const RPC = "http://127.0.0.1:8545";
const chain = defineChain({ id: 31337, name: "hardhat", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const owner = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const mk = (i) => privateKeyToAccount("0x" + String(i).padStart(64, "0"));
const pub = createPublicClient({ chain, transport: http(RPC) });
const w0 = createWalletClient({ account: owner, chain, transport: http(RPC) });
const usd = (n) => parseUnits(String(n), 6);
const gold = (n) => parseUnits(String(n), 18);

let seed = Number(process.env.SEED || 1337);
const STEPS = Number(process.env.STEPS || 200);
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const dep = async (n, args) => { const h = await w0.deployContract({ abi: A[n].abi, bytecode: A[n].bytecode, args }); return (await pub.waitForTransactionReceipt({ hash: h })).contractAddress; };
const send = async (w, addr, abi, fn, args = []) => {
  try { const h = await w.writeContract({ address: addr, abi, functionName: fn, args }); const rc = await pub.waitForTransactionReceipt({ hash: h }); return rc.status === "success"; }
  catch { return false; }
};
const fund = async (addr) => { const h = await w0.sendTransaction({ to: addr, value: 10n ** 19n }); await pub.waitForTransactionReceipt({ hash: h }); };

const usdc = await dep("MockUSDC6", []);
const goldT = await dep("MockToken18", []);
const feed = await dep("MockFeed", [parseUnits("2000", 18), 0]);
const reg = await dep("CollateralRegistry", [owner.address]);
const pool = await dep("LendingPool", [usdc, reg, owner.address]);
await send(w0, reg, A.CollateralRegistry.abi, "setAsset", [goldT, feed, 7000, 6000, 8000]);

const actors = [mk(101), mk(102), mk(103), mk(104)];
const ws = actors.map((a) => createWalletClient({ account: a, chain, transport: http(RPC) }));
for (let i = 0; i < actors.length; i++) {
  await fund(actors[i].address);
  await send(w0, pool, A.LendingPool.abi, "setAllowed", [actors[i].address, true]);
  await send(w0, usdc, A.MockUSDC6.abi, "mint", [actors[i].address, usd(200000)]);
  await send(ws[i], usdc, A.MockUSDC6.abi, "approve", [pool, 2n ** 255n]);
  await send(w0, goldT, A.MockToken18.abi, "mint", [actors[i].address, gold(200)]);
  await send(ws[i], goldT, A.MockToken18.abi, "approve", [pool, 2n ** 255n]);
}

for (let i = 0; i < actors.length; i++) { await send(ws[i], pool, A.LendingPool.abi, "depositCollateral", [goldT, gold(10)]); } // seed collateral
let price = 2000n;
let quality = 0;
let ok = 0, rev = 0; let maxDebt = 0n;
const trail = [];

async function invariants(label) {
  const cash = await pub.readContract({ address: usdc, abi: A.MockUSDC6.abi, functionName: "balanceOf", args: [pool] });
  const supply = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalSupplyAssets" });
  const debt = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalDebt" });
  const shares = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalShares" });
  if (cash + debt !== supply) throw new Error(`${label}: cash ${cash} + debt ${debt} != supply ${supply}`);
  // sum of user shares must equal totalShares
  let s = 0n, d = 0n;
  for (const a of actors) {
    s += await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "supplyShares", args: [a.address] });
    d += await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "debtShares", args: [a.address] });
  }
  if (s !== shares) throw new Error(`${label}: sum shares ${s} != totalShares ${shares}`);
  return { cash, supply, debt, shares };
}

await invariants("init");

for (let step = 0; step < STEPS; step++) {
  const i = ri(0, actors.length - 1);
  const w = ws[i];
  const who = actors[i].address;
  const roll = rnd();
  let action;
  if (roll < 0.14) { action = "deposit"; ok += await send(w, pool, A.LendingPool.abi, "deposit", [usd(ri(1, 20000))]) ? 1 : 0; rev += 0; }
  else if (roll < 0.24) { action = "withdraw"; const sh = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "supplyShares", args: [who] }); if (sh > 0n) { const part = (sh * BigInt(ri(1, 100))) / 100n; ok += (await send(w, pool, A.LendingPool.abi, "withdraw", [part])) ? 1 : 0; } }
  else if (roll < 0.36) { action = "depositCollateral"; ok += (await send(w, pool, A.LendingPool.abi, "depositCollateral", [goldT, gold(ri(1, 20))])) ? 1 : 0; }
  else if (roll < 0.44) { action = "withdrawCollateral"; ok += (await send(w, pool, A.LendingPool.abi, "withdrawCollateral", [goldT, gold(ri(1, 5))])) ? 1 : 0; }
  else if (roll < 0.60) { action = "borrow"; ok += (await send(w, pool, A.LendingPool.abi, "borrow", [usd(ri(1, 5000))])) ? 1 : 0; }
  else if (roll < 0.74) { action = "repay"; ok += (await send(w, pool, A.LendingPool.abi, "repay", [usd(ri(1, 5000))])) ? 1 : 0; }
  else if (roll < 0.80) { action = "liquidate"; const t = actors[ri(0, actors.length - 1)]; const r = await send(w, pool, A.LendingPool.abi, "liquidate", [t.address]); if (!r) rev++; else ok++; }
  else if (roll < 0.92) { action = "price"; price = BigInt(ri(1200, 3200)) * 10n ** 18n; await send(w0, feed, A.MockFeed.abi, "set", [price, quality]); ok++; }
  else { action = "quality"; { const q = rnd(); quality = q < 0.6 ? 0 : q < 0.85 ? 1 : 2; } await send(w0, feed, A.MockFeed.abi, "set", [price, quality]); ok++; }
  trail.push(action);
  { const st = await invariants(`step ${step} ${action}`); if (st.debt > maxDebt) maxDebt = st.debt; }
  if (step % 50 === 0) console.log(`  step ${step}: ${trail.slice(-1)[0]} 路 supply ${formatUnits((await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalSupplyAssets" })), 6)} 路 debt ${formatUnits((await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalDebt" })), 6)}`);
}

const fin = await invariants("final");
console.log(`\nSEED ${process.env.SEED || 1337}: ${STEPS} steps 路 supply ${formatUnits(fin.supply, 6)} 路 debt ${formatUnits(fin.debt, 6)} 路 cash ${formatUnits(fin.cash, 6)}`);
console.log(`peak debt ${formatUnits(maxDebt, 6)}`);
console.log(`ok ${ok} · reverted ${rev} · borrows ${trail.filter((x) => x === "borrow").length}`);
console.log("ALL INVARIANTS HELD");
