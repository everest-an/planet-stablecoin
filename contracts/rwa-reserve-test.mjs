// RiskReserve integration: a bad debt is covered by the reserve first, lenders lose only the rest.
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
let fails = 0;
const check = (l, c, e = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${e ? "  " + e : ""}`); if (!c) fails++; };
const tryIt = async (fn) => { try { await fn(); return true; } catch { return false; } };
const dep = async (n, args) => { const h = await w0.deployContract({ abi: A[n].abi, bytecode: A[n].bytecode, args }); return (await pub.waitForTransactionReceipt({ hash: h })).contractAddress; };
const send = async (w, addr, abi, fn, args = []) => { const h = await w.writeContract({ address: addr, abi, functionName: fn, args }); const rc = await pub.waitForTransactionReceipt({ hash: h }); if (rc.status !== "success") throw new Error(fn); return rc; };
const fund = async (addr) => { const h = await w0.sendTransaction({ to: addr, value: 10n ** 18n }); await pub.waitForTransactionReceipt({ hash: h }); };

const L = mk(31), B = mk(32), X = mk(33);
for (const a of [L, B, X]) await fund(a.address);
const wL = createWalletClient({ account: L, chain, transport: http(RPC) });
const wB = createWalletClient({ account: B, chain, transport: http(RPC) });
const wX = createWalletClient({ account: X, chain, transport: http(RPC) });

const usdc = await dep("MockUSDC6", []);
const goldT = await dep("MockToken18", []);
const feed = await dep("MockFeed", [parseUnits("2000", 18), 0]);
const reg = await dep("CollateralRegistry", [owner.address]);
const pool = await dep("LendingPool", [usdc, reg, owner.address]);
const reserve = await dep("RiskReserve", [usdc, owner.address]);

await send(w0, reg, A.CollateralRegistry.abi, "setAsset", [goldT, feed, 7000, 6000, 8000]);
await send(w0, pool, A.LendingPool.abi, "setRiskReserve", [reserve]);
await send(w0, reserve, A.RiskReserve.abi, "setPool", [pool]);
for (const w of [wL, wB, wX]) await send(w0, pool, A.LendingPool.abi, "setAllowed", [w.account.address, true]);

// reserve seeded with 1,000 USDC (the "HTX first-loss" analogue)
await send(w0, usdc, A.MockUSDC6.abi, "mint", [owner.address, usd(1000)]);
await send(w0, usdc, A.MockUSDC6.abi, "approve", [reserve, usd(1000)]);
await send(w0, reserve, A.RiskReserve.abi, "deposit", [usd(1000)]);

// lender 100k, borrower 10 gold = 20k, borrow 14k
await send(w0, usdc, A.MockUSDC6.abi, "mint", [L.address, usd(100000)]);
await send(wL, usdc, A.MockUSDC6.abi, "approve", [pool, usd(100000)]);
await send(wL, pool, A.LendingPool.abi, "deposit", [usd(100000)]);
await send(w0, goldT, A.MockToken18.abi, "mint", [B.address, gold(10)]);
await send(wB, goldT, A.MockToken18.abi, "approve", [pool, gold(10)]);
await send(wB, pool, A.LendingPool.abi, "depositCollateral", [goldT, gold(10)]);
await send(wB, pool, A.LendingPool.abi, "borrow", [usd(14000)]);

// crash: 10k value vs 14k debt -> 4k shortfall
await send(w0, feed, A.MockFeed.abi, "set", [parseUnits("1000", 18), 0]);
await send(w0, usdc, A.MockUSDC6.abi, "mint", [X.address, usd(100000)]);
await send(wX, usdc, A.MockUSDC6.abi, "approve", [pool, usd(100000)]);

const supplyBefore = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalSupplyAssets" });
check("liquidation with reserve executes", await tryIt(() => send(wX, pool, A.LendingPool.abi, "liquidate", [B.address])));
const supplyAfter = await pub.readContract({ address: pool, abi: A.LendingPool.abi, functionName: "totalSupplyAssets" });
const covered = await pub.readContract({ address: reserve, abi: A.RiskReserve.abi, functionName: "totalCovered" });
const resBal = await pub.readContract({ address: reserve, abi: A.RiskReserve.abi, functionName: "balance" });
check("reserve paid 1,000 of the 4,000 shortfall", covered === usd(1000), formatUnits(covered, 6));
check("reserve is empty after covering", resBal === 0n);
check("lenders lost only the uncovered 3,000 (not 4,000)", supplyBefore - supplyAfter === usd(3000), formatUnits(supplyBefore - supplyAfter, 6));

// access control
check("non-pool cannot call cover", !(await tryIt(() => send(wL, reserve, A.RiskReserve.abi, "cover", [usd(1)]))));
check("non-owner cannot withdraw", !(await tryIt(() => send(wL, reserve, A.RiskReserve.abi, "withdraw", [L.address, usd(1)]))));
await send(w0, usdc, A.MockUSDC6.abi, "mint", [owner.address, usd(50)]);
await send(w0, usdc, A.MockUSDC6.abi, "approve", [reserve, usd(50)]);
await send(w0, reserve, A.RiskReserve.abi, "deposit", [usd(50)]);
check("owner can withdraw", await tryIt(() => send(w0, reserve, A.RiskReserve.abi, "withdraw", [owner.address, usd(50)])));

console.log(fails === 0 ? "\nRESERVE OK" : `\n${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
