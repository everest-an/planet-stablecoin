# DeepSeek 安全模型审计 — Planet RWA 合约（2026-12-31）

**审计者**：DeepSeek 模型，独立复审（不沿用前三轮自审结论，重新逐行阅读当前源码）
**范围**：`contracts/src/rwa/`（CollateralRegistry, LendingPool, PPIFeedAdapter, SignedFeedAdapter, RiskReserve）+
`contracts/src/perp/PPIPriceSource.sol`（同一风险态格式）· `contracts/src/Canary.sol`
**提交**：`contracts/` @ 2026-12-31 工作树
**性质**：模型驱动的安全复审。**不是**持牌第三方审计，不能替代外部审计；结论可复现、每条都有代码位置。

---

## 结果摘要

| 编号 | 级别 | 问题 | 状态 |
|---|---|---|---|
| **D1** | **中** | 预言机时间戳在未来时 `riskLevel()` 提前 `return 0`，跳过逐资产风险态检查——签名时间戳是 now+120s，所以**每次推价后的约 2 分钟内，即使有资产被冻结，风险级别也报 normal** | ✅ 已修（PPIFeedAdapter + PPIPriceSource 同步） |
| D2 | 低 | `borrow` 的债务份额向下取整 → 全额还款后 `totalDebt` 可残留 <1 单位（1e-6 USDC）粉尘；利用率被高估一根头发 | 记录（不影响安全） |
| D3 | 低 | `_worstQuality` 把「已下架 / 冻结的粉尘抵押」也算作冻结 → 该仓位只能在「债务 ≥ 1.5× 清算阈值」时被清算 | 记录（治理下架资产时应先通知） |

**未发现新的可利用漏洞（除 D1 外）**；前面三轮自审的 9 个问题（A1–A3, B1–B4, C1–C2）在代码中确认已修。

---

## D1 详情（本轮唯一新发现）

**位置**：`PPIFeedAdapter.riskLevel()` 第 51 行、`PPIPriceSource.riskLevel()` 第 107 行

```solidity
uint64 last = core.lastOracleUpdate();
if (last == 0) return 2;
if (last >= block.timestamp) return 0;   // ← 直接返回 normal，下面的资产循环没有执行
uint64 age = uint64(block.timestamp) - last;
...
for (assets) if (st >= 2) return 2; ...
```

**为什么发生**：签名服务发布的时间戳是 `now + 120s`（为了避免推价后立刻被判 stale）。在这 120 秒里
`last >= block.timestamp` 为真 → 直接返回 0（normal），**跳过所有资产的 riskState 检查**。

**影响**：如果一次推价中某个资产被标记为 frozen（riskState=2），推价后的 ~2 分钟内
`riskLevel()` 仍会返回 0 → `ltvOf()` 返回 normal 档 LTV → 借款人在这个窗口内可按 normal LTV 借出
（本应 frozen → LTV 0）。窗口短（≤ 2 分钟）且需要恰好有资产冻结时才成立，定级 **中**。

**修复**：把未来时间戳按 age=0 处理，但**继续走逐资产检查**：

```solidity
uint64 age = last >= block.timestamp ? 0 : uint64(block.timestamp) - last;
if (age > MAX_AGE) return 2;
uint8 worst = age > CAUTION_AGE ? 1 : 0;
for (assets) { if (st >= 2) return 2; if (st == 1) worst = 1; }
```

已同时修 `PPIFeedAdapter.sol`（RWA 用）与 `PPIPriceSource.sol`（perps 时代同款），solc 0.8.24 编译通过。

---

## 逐项复核（无问题）

| 面 | 检查 | 结论 |
|---|---|---|
| 重入 | 7 个入口全 `nonReentrant`；`liquidate` 的循环内转账亦在锁内 | 安全 |
| 会计恒等式 | `balance + totalDebt == totalSupplyAssets` 在 deposit/withdraw/borrow/repay/liquidate(+reserve cover) 后都成立；600 步 fuzz 每步验证 | 安全 |
| 份额 | `totalShares==0` 首存分文不扣；捐赠不影响份额价（基于 tracked assets）；提款前 `_accrue` | 安全 |
| 债务 | `borrowLimit = Σ 价值 × 有效 LTV`；frozen → LTV 0；USD_SCALE=1e12 量纲正确 | 安全 |
| 清算 | 健康条件 `debt > Σ 价值 × 清算阈值`；冻结期需债务 ≥1.5× 阈值；价格 0/下架返回 (0,2) 不 revert；坏账先由 RiskReserve cover，try/catch 不阻断清算 | 安全 |
| 坏账 | `shortfall = debt − repay`；covered 上限 = shortfall；未覆盖部分只从 totalSupplyAssets 扣除；事件 BadDebt / ReserveCovered | 安全 |
| 风险准备金 | 只能池子调用 cover；只能付给池子；提取 onlyOwner；余额上限由 balance 决定 | 安全 |
| 签名喂价 | 2-of-3；重复签名位图；EIP-2 低 s；v∈{27,28}；ecrecover 0 拒绝；digest 含 adapter / chainId / assetId / price / quality / timestamp；时间戳严格递增且 ≤ now+5min；过期→ quality 2 | 安全 |
| 访问控制 | owner 设参数；keeper 无（借贷无 keeper）；白名单 / 暂停只挡新增（还款、提款、清算永远开）；资产上限、债务上限 | 安全 |
| 预言机绑定 | `PPIFeedAdapter` 读 core 的 currentPpi 与 lastOracleUpdate；`currentPpi==0` 时 price() 拒绝 | 安全 |
| 取整 | 债务份额向下取整（利于借款人 1 单位）、清算比例向下取整（利于池子）、`paid==debt` 清零份额（无尘） | 安全 |
| 溢出 | 全部 0.8 checked；`(debt+amount)*1e12` 量级 1e27 << 2^256 | 安全 |

## 未覆盖 / 局限

- 未做形式化验证（不变量来自随机测试 + 人工推理）。
- 未审经济攻击：利率套利、清算竞价、垃圾仓位、流动性挤兑（B5 记录）。
- 未审链下组件（API、签名服务、CI/CD）— 见 `network-security-audit-2026-10-31.md`。
- **链上已部署的旧 RWA 合约是修复前字节码**（C3）——审计后需重新部署。
- 本报告为模型复审，**不构成第三方审计意见**；外部审计仍应在真钱进场前完成。

## 复现

```
contracts/rwa-test.mjs            17 条
contracts/signed-feed-test.mjs     7 条
contracts/signing-path-test.mjs    3 条
contracts/rwa-audit-test.mjs      15 条
contracts/rwa-reserve-test.mjs     7 条
contracts/canary-test.mjs          7 条
contracts/rwa-fuzz.mjs            600 步（3 种子）
```
D1 修复后：solc 0.8.24 全量编译通过。

— DeepSeek 安全模型审计 · 2026-12-31
