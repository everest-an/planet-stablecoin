# HTX / Tron collaboration — written reply (EN)

## What Planet is (30 seconds)

Planet is a **collateral lending layer for tokenized commodities**: borrowers pledge tokenized
commodities (PAXG, XAUT, tokenized commodity ETFs), lenders supply USDT / USDC, and the protocol
handles asset onboarding, valuation, loan-to-value and liquidation. The differentiator is
**data-quality pricing**: when a price feed degrades, LTV drops; when it is frozen, new borrowing is
blocked. The valuation and risk signal comes from a 14-commodity PPI index live on Arbitrum One
(2-of-3 signed oracle, risk states).

**It is not**: a stablecoin, a token issuer, a perp/DEX, or a yield-bearing stablecoin wrapper
(rToken / RUSD are a different product class).

## Answers to your five questions

**Which tokens do you support today?**
Zero are live right now (contracts deployed but paused, whitelist empty, not audited). The design
accepts any token with a credible price feed: PAXG, XAUT (Ethereum; XAUT is also on Tron), later
KAG / VNXAU and tokenized commodity ETF shares. **We do not accept a token we issue ourselves.**

**Where does your U come from?**
From lenders. We do not issue a stablecoin and do not run our own capital pool. On Tron the funding
side would be USDT-TRC20 — it needs an anchor lender, which is exactly what we would like HTX's
ecosystem to consider.

**What do you need most right now?**
(1) Anchor lending liquidity (USDT). (2) A risk reserve / first-loss backstop. (3) External audit +
a legal opinion. (4) Distribution (users and issuers). (5) A Tron (TVM) port and audit capacity.

**What can HTX / Tron solve specifically?**
- **Capital**: an anchor USDT liquidity pool (first tranche $1–5M)
- **Risk**: a first-loss reserve / bad-debt backstop commitment ($300k–1M)
- **Distribution**: HTX Wallet / Earn placement
- **Resources**: audit introduction or budget, Tron port and audit, compliance introduction

**Have you solved the cost of lending capital and the risk reserve?**
Not yet. That is the current gap, and it is what we would like to design together with HTX (section 3).

## 3. Cost of capital + risk reserve: architecture

```
Lenders (incl. HTX anchor) ── USDT ──▶ LendingPool ──▶ Borrowers (PAXG/XAUT/ETF collateral)
                                          │
                                          ├─ interest (utilisation-priced) ──▶ lenders
                                          ├─ 10–20% of interest ──▶ RiskReserve (first-loss pool)
                                          └─ bad debt ──▶ RiskReserve covers first → remainder socialised to lenders
```

**Cost of capital (choose one)**
- **A. Anchor lender**: HTX ecosystem deposits USDT at an agreed rate (reference 3%); the borrow
  rate floats with utilisation (5–8%); the spread funds the reserve and protocol revenue.
- **B. Tranches**: senior = HTX anchor (fixed rate); junior = other lenders (floating, first loss).

**Risk reserve (RiskReserve contract — written)**
- Funded by: a share of protocol fees (10–20% of interest) + an HTX first-loss commitment
- On a bad-debt event the reserve covers first; only the remainder is socialised to lenders
- Governance parameters: coverage target (reserve / outstanding), alert threshold, withdrawals via timelock

## 4. Red lines (will go into the agreement)

1. **No yield promise** — 3% is a reference range/target only
2. **Audit before launch** (we are happy to publish it jointly)
3. **No self-issued collateral**
4. Cost of capital and bad-debt responsibility stated in the legal structure

## 5. Three things we are asking HTX for

| # | Ask | Size | In return |
|---|---|---|---|
| 1 | **Anchor USDT liquidity** (Tron, or the chain we launch on) | **$1–5M** first tranche | agreed-rate yield + a governance observer seat |
| 2 | **First-loss reserve / bad-debt backstop** | **$300k–1M** commitment | initial funder of the risk reserve |
| 3 | **Joint external audit** (fund or introduce a firm) | $15k–40k | joint publication of the report |

Plus, to discuss: HTX Wallet / Earn distribution, Tron (TVM) port and audit capacity, a compliance
introduction.
