# Planet — 代币化大宗商品的抵押借贷层（RWA Collateral Marketplace）

> **当前方向（路线 B/D）**：借款人抵押代币化大宗商品（PAXG / XAUT / 代币化商品 ETF），
> 出借人提供 USDC / USDT，协议做资产接入、估值、抵押风控与撮合。
> **旧产品已停止并下架**：PPI 永续市场、PLT 代币（站点 /perps /lp /app /dashboard 均已停用）。
> **状态**：合约自审 3 轮（9 个缺陷已修）、56 条断言 + 600 步不变量 fuzz 全过；**无外部审计**；
> 池子暂停、白名单为空、**未开放任何存款**。

## 产品是什么

- **借款人**：抵押代币化商品（优先 PAXG / XAUT），借出 USDC / USDT
- **出借人**：提供 USDC / USDT（锚定资金方 / 机构 / 做市商）
- **Planet**：资产接入、估值、抵押率、撮合、清算规则 —— 不发行资产、不托管底层、不发行稳定币
- **差异化：数据质量定价** —— 抵押品按价格源的 riskState 分三档：normal / caution / frozen → LTV 三档，
  冻结时禁止新增借款
- **风控层保留**：14 商品 PPI 指数（Arbitrum One，2-of-3 签名拉取式预言机，风险态）作为估值交叉校验与降级信号

## 合约（`contracts/src/`）

| 合约 | 作用 |
|---|---|
| `rwa/CollateralRegistry.sol` | 资产白名单、LTV / caution-LTV / 清算阈值、每资产抵押上限 |
| `rwa/LendingPool.sol` | 存贷记账、利用率利率、清算、坏账核销、重入锁、白名单/暂停、债务上限 |
| `rwa/PPIFeedAdapter.sol` | 指数价格 + 风险态 → 抵押价格源 |
| `rwa/SignedFeedAdapter.sol` | 跨链 2-of-3 签名喂价（每资产一个实例，陈旧→冻结） |
| `rwa/RiskReserve.sol` | 首损准备金：坏账先赔，不足才向出借人稀释 |
| `Canary.sol` | 诱捕（tripwire）：记录攻击尝试，不持有资金 |
| `PlanetCore.sol` 等 | PPI 指数层（保留；永续已停止使用） |

已部署（Arbitrum One，**池子已暂停**）：registry `0x960b6c89…4580f`、pool `0x619e8fc8…1661e`、
PPIFeedAdapter `0x775d686c…e355`；SignedFeedAdapter / RiskReserve 尚未主网部署。

## 链的选择

- **抵押与借贷**：以太坊主网（PAXG / XAUT 原生、USDC 机构资金）— 待主网 gas
- **指数与风控**：Arbitrum One（现状）
- **跨链只传数据**：SignedFeedAdapter，chainId 绑定在 digest
- **Tron**：待谈（USDT 资金侧 + XAUT-TRC20 抵押），见 `docs/strategy/htx-tron-collaboration-en.md`

## 仓库结构

```
contracts/       Solidity 0.8.24 合约 + 测试（rwa-test / signed-feed / signing-path / audit / reserve / fuzz / canary）
relayer/         EVM 脚本：部署、签名喂价、监控、快照
web/             官网 + /rwa + /ppi + /history + /methodology + /api/v1/*
docs/            策略、审计、方法论文档（见下）
monad/ ton/ legacy-solana/  历史归档，不参与当前部署
```

## 测试

```bash
cd contracts && npm i                 # 需要本地节点：npx hardhat node
node rwa-test.mjs                     # 17 条
node signed-feed-test.mjs             # 7
node signing-path-test.mjs            # 3
node rwa-audit-test.mjs               # 15
node rwa-reserve-test.mjs             # 7
node canary-test.mjs                  # 7
SEED=1337 STEPS=200 node rwa-fuzz.mjs # 600 步不变量
```

## 关键文档

- `docs/strategy/rwa-collateral-marketplace.md` — 路线 B 规格
- `docs/strategy/one-pager-issuers-lenders.md` — 发行商 / 资金方一页纸
- `docs/strategy/htx-tron-collaboration-en.md` — 给 HTX/Tron 的书面回复（含三个要价）
- `docs/strategy/term-loan-design.md` — 固定期限固定利率 Term Loan 设计
- `docs/strategy/proposal-htx/proposal.pdf` — 5 页提案
- `docs/audit/rwa-self-audit-2026-11.md` — 三轮自审与残余问题
- `docs/audit/rfq-2026-11.md` — 外部审计询价包
- `docs/ppi-methodology-v1.md` — 指数方法论

## 声明

这不是投资建议。协议未经外部审计；历史产品（永续、PLT）已停止。不要存入任何资金。
