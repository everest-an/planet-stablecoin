// Canary monitor: read CanaryHit events from the public RPC and alert the Telegram group.
// State (last processed block) is kept in relayer/canary-state.json and committed by the workflow.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createPublicClient, http, keccak256, toBytes } from "viem";
import { arbitrum } from "viem/chains";

const CANARY = process.env.CANARY_ADDRESS || (existsSync("./canary.json") ? JSON.parse(readFileSync("./canary.json", "utf8")).address : "");
if (!CANARY) { console.log("no canary address - nothing to watch"); process.exit(0); }

const RPC = process.env.RPC || "https://arb1.arbitrum.io/rpc";
const pub = createPublicClient({ chain: arbitrum, transport: http(RPC) });
const STATE = "./canary-state.json";
const st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { lastBlock: 0 };
const TOPIC = keccak256(toBytes("CanaryHit(address,bytes4,uint256)"));

const head = await pub.getBlockNumber();
const from = st.lastBlock ? st.lastBlock + 1n : head - 5000n;
if (from > head) { console.log("no new blocks"); process.exit(0); }

const logs = await pub.getLogs({ address: CANARY, fromBlock: from, toBlock: head, topics: [TOPIC] });
console.log(`blocks ${from}..${head} | hits: ${logs.length}`);

if (logs.length) {
  const lines = logs.slice(0, 5).map((l) => {
    const caller = "0x" + l.topics[1].slice(26);
    const selector = l.topics[2].slice(0, 10);
    return `• ${caller} called ${selector} (hit #${BigInt(l.data).toString()})`;
  }).join("\n");
  const text = `Canary hit on the deployment (${logs.length} new)\n${lines}\nNot a honeypot: no funds are held. This is a tripwire.`;
  const token = process.env.TG_BOT_TOKEN;
  const chat = process.env.TG_GROUP_CHAT_ID;
  if (token && chat) {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: Number(chat), text, disable_web_page_preview: true }),
    }).then((x) => x.json());
    console.log("telegram:", r.ok);
  } else console.log("TG secrets missing - alert skipped");
  st.hits = (st.hits || 0) + logs.length;
}

st.lastBlock = Number(head);
writeFileSync(STATE, JSON.stringify(st, null, 1));
console.log("state:", JSON.stringify(st));
