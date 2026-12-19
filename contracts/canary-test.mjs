import { createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { readFileSync } from "node:fs";

const A = JSON.parse(readFileSync("./rwa-artifacts.json", "utf8"));
const RPC = "http://127.0.0.1:8545";
const chain = defineChain({ id: 31337, name: "hardhat", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const owner = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const mk = (i) => privateKeyToAccount("0x" + String(i).padStart(64, "0"));
const pub = createPublicClient({ chain, transport: http(RPC) });
const w0 = createWalletClient({ account: owner, chain, transport: http(RPC) });
let fails = 0;
const check = (l, c, e = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${l}${e ? "  " + e : ""}`); if (!c) fails++; };
const tryIt = async (fn) => { try { await fn(); return true; } catch { return false; } };

const h = await w0.deployContract({ abi: A.VaultCanary.abi, bytecode: A.VaultCanary.bytecode, args: [owner.address] });
const canary = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;

const attacker = mk(21);
await (async () => { const t = await w0.sendTransaction({ to: attacker.address, value: 10n ** 18n }); await pub.waitForTransactionReceipt({ hash: t }); })();
const wA = createWalletClient({ account: attacker, chain, transport: http(RPC) });

const tx = await wA.writeContract({ address: canary, abi: A.VaultCanary.abi, functionName: "withdraw" });
const rc = await pub.waitForTransactionReceipt({ hash: tx });
check("decoy withdraw() succeeds (records the attempt)", rc.status === "success");
check("hit counted", (await pub.readContract({ address: canary, abi: A.VaultCanary.abi, functionName: "hits" })) === 1n);
check("caller recorded", (await pub.readContract({ address: canary, abi: A.VaultCanary.abi, functionName: "lastCaller" })) === attacker.address);
const ev = rc.logs.filter((l) => l.address.toLowerCase() === canary.toLowerCase());
check("CanaryHit emitted", ev.length > 0);

check("ETH sent to canary reverts (holds no funds)", !(await tryIt(() => wA.sendTransaction({ to: canary, value: 10n ** 16n }))));
check("fallback with value reverts", !(await tryIt(() => wA.writeContract({ address: canary, abi: A.VaultCanary.abi, functionName: "drain", value: 10n ** 16n }))));
check("canary balance is 0", (await pub.getBalance({ address: canary })) === 0n);
check("second hit increments", await tryIt(async () => { const t2 = await wA.writeContract({ address: canary, abi: A.VaultCanary.abi, functionName: "sweep", args: [attacker.address] }); await pub.waitForTransactionReceipt({ hash: t2 }); }).then(async () => (await pub.readContract({ address: canary, abi: A.VaultCanary.abi, functionName: "hits" })) === 2n));

console.log(fails === 0 ? "\nCANARY OK" : `\n${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
