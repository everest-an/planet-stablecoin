// Cancel a stale pending proposal on the PlanetTimelock (owner = operator EOA).
import { createPublicClient, createWalletClient, http, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";
import { readFileSync } from "node:fs";
const TL = "0xa1fdb9f95210af1d968872f6fc86f623a3e3017c";
const env = readFileSync("E:/Protocol Bank/.env.local", "utf8");
const key = env.match(/^AGENT_TEST_WALLET_PRIVATE_KEY=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const account = privateKeyToAccount(key.startsWith("0x") ? key : "0x" + key);
const pub = createPublicClient({ chain: arbitrum, transport: http("https://arb1.arbitrum.io/rpc") });
const wal = createWalletClient({ account, chain: arbitrum, transport: http("https://arb1.arbitrum.io/rpc") });
const ABI = [
  { name: "hasPending", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { name: "dest", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { name: "cancel", type: "function", stateMutability: "nonpayable", inputs: [], outputs: [] },
];
const hp = await pub.readContract({ address: TL, abi: ABI, functionName: "hasPending" });
if (!hp) { console.log("nothing pending"); process.exit(0); }
console.log("pending dest:", await pub.readContract({ address: TL, abi: ABI, functionName: "dest" }));
console.log("balance:", formatEther(await pub.getBalance({ address: account.address })));
try {
  const gas = await pub.estimateGas({ account: account.address, to: TL, data: "0xea8a1af0" }).catch((e) => { console.log("estimate failed:", e.shortMessage || e.message); return null; });
  if (gas !== null) console.log("gas estimate:", gas.toString());
  const h = await wal.writeContract({ address: TL, abi: ABI, functionName: "cancel" });
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  console.log("cancel tx:", h, "status", rc.status);
} catch (e) {
  console.log("cancel failed:", e.shortMessage || e.message);
}
