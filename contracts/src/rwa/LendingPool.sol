// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CollateralRegistry} from "./CollateralRegistry.sol";

interface IRiskReserve {
    function cover(uint256 shortfall) external returns (uint256 covered);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
    function decimals() external view returns (uint8);
}

/// @title LendingPool — MVP: one borrow asset (USDC), tokenized-commodity collateral, data-quality LTV.
/// @dev Deliberately small: no oracles beyond the registry, no internal AMM, no governance module.
///      Not audited. Liquidation is "repay the debt, receive the collateral" — an external venue is
///      where the liquidator actually sells it.
contract LendingPool {
    IERC20 public immutable usdc;
    CollateralRegistry public immutable registry;
    address public owner;
    /// @dev Optional first-loss buffer: when a bad debt is written off, the reserve covers first.
    address public riskReserve;

    /// @dev utilization-based rate: rate = base + slope * utilization, per second, 1e18 scale.
    ///      utilization = totalDebt / totalSupplyAssets. Both terms are bounded by MAX_RATE.
    uint256 public baseRatePerSec;
    uint256 public slopeRatePerSec;
    uint256 public constant MAX_RATE = 1e10; // ~31.5%/yr
    uint256 public constant BPS = 10_000;
    uint256 public constant INDEX = 1e18;
    uint16 public liquidationBonusBps = 500; // 5% of seized value for the liquidator
    /// @dev collateral value is 1e18 USD; the borrow asset is 1e6. Debt is scaled up for comparison.
    uint256 public constant USD_SCALE = 1e12;

    /// @notice MVP compliance gate: only allow-listed addresses may supply or borrow. Governance adds
    ///         and removes them; the contract itself never does KYC, it only enforces a list.
    mapping(address => bool) public allowed;
    bool public paused;
    /// @dev absolute ceiling on total outstanding debt (1e6 USDC); 0 means unlimited.
    uint256 public debtCeiling;

    uint256 public totalSupplyAssets;
    uint256 public totalShares;
    uint256 public totalDebt;
    uint256 public borrowIndex = 1e18;
    uint256 public lastAccrual;

    mapping(address => uint256) public supplyShares;
    mapping(address => uint256) public debtShares;
    mapping(address => mapping(address => uint256)) public collateral;

    event Deposit(address indexed who, uint256 amount, uint256 shares);
    event Withdraw(address indexed who, uint256 amount, uint256 shares);
    event CollateralDeposited(address indexed who, address indexed token, uint256 amount);
    event CollateralWithdrawn(address indexed who, address indexed token, uint256 amount);
    event Borrowed(address indexed who, uint256 amount);
    event Repaid(address indexed who, uint256 amount);
    event Liquidated(address indexed who, address indexed by, uint256 debtRepaid);
    event AllowedSet(address indexed who, bool ok);
    event PausedSet(bool paused);
    event BadDebt(address indexed who, uint256 shortfall);
    event ReserveCovered(address indexed who, uint256 covered);
    event DebtCeilingSet(uint256 amount);

    error NotOwner();
    error BadInput();
    error Unhealthy();
    error InsufficientCash();
    error TooMuchDebt();
    error NotAllowed();
    error Paused();
    error Frozen();
    error Locked();

    uint256 private _lock = 1;

    modifier nonReentrant() {
        if (_lock != 1) revert Locked();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address usdc_, address registry_, address owner_) {
        if (usdc_ == address(0) || registry_ == address(0) || owner_ == address(0)) revert BadInput();
        if (IERC20(usdc_).decimals() != 6) revert BadInput();
        usdc = IERC20(usdc_);
        registry = CollateralRegistry(registry_);
        owner = owner_;
        lastAccrual = block.timestamp;
        allowed[owner_] = true;
    }

    // ---------------------------------------------------------------- admin

    function setOwner(address next) external onlyOwner {
        if (next == address(0)) revert BadInput();
        owner = next;
    }

    function setRateModel(uint256 base_, uint256 slope_) external onlyOwner {
        if (base_ > MAX_RATE || slope_ > MAX_RATE) revert BadInput();
        _accrue();
        baseRatePerSec = base_;
        slopeRatePerSec = slope_;
    }

    /// @notice Current per-second rate implied by utilization (0 when nothing is supplied).
    function currentRatePerSec() public view returns (uint256) {
        if (totalSupplyAssets == 0) return 0;
        uint256 util = (totalDebt * INDEX) / totalSupplyAssets;
        uint256 r = baseRatePerSec + (slopeRatePerSec * util) / INDEX;
        return r > MAX_RATE ? MAX_RATE : r;
    }

    function setLiquidationBonus(uint16 bps) external onlyOwner {
        if (bps > 1_500) revert BadInput();
        liquidationBonusBps = bps;
    }

    function setAllowed(address who, bool ok) external onlyOwner {
        allowed[who] = ok;
        emit AllowedSet(who, ok);
    }

    function setDebtCeiling(uint256 amount) external onlyOwner {
        debtCeiling = amount;
        emit DebtCeilingSet(amount);
    }

    function setRiskReserve(address reserve) external onlyOwner {
        riskReserve = reserve;
    }

    function setPaused(bool v) external onlyOwner {
        paused = v;
        emit PausedSet(v);
    }

    // ---------------------------------------------------------------- supply side

    function deposit(uint256 amount) external nonReentrant returns (uint256 shares) {
        if (paused) revert Paused();
        if (!allowed[msg.sender]) revert NotAllowed();
        if (amount == 0) revert BadInput();
        _accrue();
        shares = totalShares == 0 || totalSupplyAssets == 0 ? amount : (amount * totalShares) / totalSupplyAssets;
        totalShares += shares;
        totalSupplyAssets += amount;
        supplyShares[msg.sender] += shares;
        require(usdc.transferFrom(msg.sender, address(this), amount), "pull");
        emit Deposit(msg.sender, amount, shares);
    }

    function withdraw(uint256 shares) external nonReentrant returns (uint256 amount) {
        if (shares == 0 || shares > supplyShares[msg.sender]) revert BadInput();
        _accrue();
        amount = (shares * totalSupplyAssets) / totalShares;
        if (amount == 0) revert BadInput();
        if (usdc.balanceOf(address(this)) < amount) revert InsufficientCash();
        supplyShares[msg.sender] -= shares;
        totalShares -= shares;
        totalSupplyAssets -= amount;
        require(usdc.transfer(msg.sender, amount), "push");
        emit Withdraw(msg.sender, amount, shares);
    }

    // ---------------------------------------------------------------- borrow side

    function depositCollateral(address token, uint256 amount) external nonReentrant {
        if (paused) revert Paused();
        if (!allowed[msg.sender]) revert NotAllowed();
        if (amount == 0) revert BadInput();
        if (!registry.enabled(token)) revert BadInput(); // never hold an unknown token as collateral
        uint256 cap = registry.maxValue(token);
        if (cap != 0) {
            (uint256 after_, ) = registry.valueOf(token, collateral[msg.sender][token] + amount);
            if (after_ > cap) revert BadInput(); // per-asset cap: one asset cannot dominate the pool
        }
        collateral[msg.sender][token] += amount;
        require(IERC20(token).transferFrom(msg.sender, address(this), amount), "pull");
        emit CollateralDeposited(msg.sender, token, amount);
    }

    function withdrawCollateral(address token, uint256 amount) external nonReentrant {
        if (amount == 0 || amount > collateral[msg.sender][token]) revert BadInput();
        _accrue(); // C1: the health check must use debt accrued to now, not to the last interaction
        collateral[msg.sender][token] -= amount;
        if (!_healthy(msg.sender)) revert Unhealthy();
        require(IERC20(token).transfer(msg.sender, amount), "push");
        emit CollateralWithdrawn(msg.sender, token, amount);
    }

    function borrow(uint256 amount) external nonReentrant {
        if (paused) revert Paused();
        if (!allowed[msg.sender]) revert NotAllowed();
        if (amount == 0) revert BadInput();
        _accrue();
        if (usdc.balanceOf(address(this)) < amount) revert InsufficientCash();
        uint256 debt = _debtOf(msg.sender);
        if (debtCeiling != 0 && totalDebt + amount > debtCeiling) revert TooMuchDebt();
        if ((debt + amount) * USD_SCALE > borrowLimit(msg.sender)) revert TooMuchDebt();
        debtShares[msg.sender] += (amount * INDEX) / borrowIndex;
        totalDebt += amount;
        require(usdc.transfer(msg.sender, amount), "push");
        emit Borrowed(msg.sender, amount);
    }

    function repay(uint256 amount) external nonReentrant returns (uint256 paid) {
        _accrue();
        uint256 debt = _debtOf(msg.sender);
        paid = amount > debt ? debt : amount;
        if (paid == 0) revert BadInput();
        uint256 shares = (paid * INDEX) / borrowIndex;
        debtShares[msg.sender] = paid == debt || shares >= debtShares[msg.sender] ? 0 : debtShares[msg.sender] - shares;
        totalDebt -= paid;
        require(usdc.transferFrom(msg.sender, address(this), paid), "pull");
        emit Repaid(msg.sender, paid);
    }

    /// @notice Unhealthy position: the caller repays the debt and receives the collateral (seized
    ///         value = debt + bonus, capped at the collateral value). The liquidator sells elsewhere.
    function liquidate(address who) external nonReentrant {
        _accrue();
        if (_healthy(who)) revert Unhealthy();
        uint256 debt = _debtOf(who);
        if (debt == 0) revert BadInput();
        uint256 debt18 = debt * USD_SCALE;

        // A2: while any collateral feed is frozen, only a deeply underwater position may be closed
        // (same rule the perp used). A stale price must not liquidate a borderline borrower.
        if (_worstQuality(who) >= 2 && debt18 * 2 < liquidationLimit(who) * 3) revert Frozen();

        uint256 supply = collateralValue(who);

        // A1: if the collateral cannot cover the debt, the liquidator pays only what is recoverable,
        // takes all the collateral, and the remainder is written off explicitly (lenders share it).
        uint256 repay;
        uint256 seizeValue;
        if (supply < debt18) {
            repay = supply / USD_SCALE;
            seizeValue = supply;
        } else {
            repay = debt;
            seizeValue = debt18 + (debt18 * liquidationBonusBps) / BPS;
            if (seizeValue > supply) seizeValue = supply;
        }

        debtShares[who] = 0;
        totalDebt -= debt;
        if (repay > 0) require(usdc.transferFrom(msg.sender, address(this), repay), "pull");
        if (debt > repay) {
            uint256 shortfall = debt - repay;
            uint256 covered = 0;
            if (riskReserve != address(0)) {
                try IRiskReserve(riskReserve).cover(shortfall) returns (uint256 c) {
                    covered = c > shortfall ? shortfall : c;
                } catch { /* reserve failure must never block liquidation */ }
                if (covered > 0) emit ReserveCovered(who, covered);
            }
            uint256 uncovered = shortfall - covered;
            uint256 cut = uncovered > totalSupplyAssets ? totalSupplyAssets : uncovered;
            totalSupplyAssets -= cut; // lenders absorb only what the reserve could not cover
            emit BadDebt(who, shortfall);
        }

        uint256 n = registry.count();
        for (uint256 i; i < n; ++i) {
            address token = registry.tokens(i);
            uint256 bal = collateral[who][token];
            if (bal == 0) continue;
            (uint256 value, ) = registry.valueOf(token, bal);
            uint256 take = (bal * seizeValue) / supply;
            if (take > bal) take = bal;
            collateral[who][token] = bal - take;
            require(IERC20(token).transfer(msg.sender, take), "push");

        }
        emit Liquidated(who, msg.sender, debt);
    }

    // ---------------------------------------------------------------- views

    function debtOf(address who) external view returns (uint256) {
        uint256 idx = borrowIndex;
        uint256 r = currentRatePerSec();
        if (totalDebt > 0 && r > 0 && block.timestamp > lastAccrual) {
            idx += (r * (block.timestamp - lastAccrual) * idx) / INDEX;
        }
        return (debtShares[who] * idx) / INDEX;
    }

    function collateralValue(address who) public view returns (uint256 total) {
        uint256 n = registry.count();
        for (uint256 i; i < n; ++i) {
            address token = registry.tokens(i);
            uint256 bal = collateral[who][token];
            if (bal == 0) continue;
            (uint256 v, ) = registry.valueOf(token, bal);
            total += v;
        }
    }

    function borrowLimit(address who) public view returns (uint256 limit) {
        uint256 n = registry.count();
        for (uint256 i; i < n; ++i) {
            address token = registry.tokens(i);
            uint256 bal = collateral[who][token];
            if (bal == 0) continue;
            (uint256 v, ) = registry.valueOf(token, bal);
            (uint16 ltv, ) = registry.ltvOf(token);
            limit += (v * ltv) / BPS;
        }
    }

    function liquidationLimit(address who) public view returns (uint256 limit) {
        uint256 n = registry.count();
        for (uint256 i; i < n; ++i) {
            address token = registry.tokens(i);
            uint256 bal = collateral[who][token];
            if (bal == 0) continue;
            (uint256 v, ) = registry.valueOf(token, bal);
            limit += (v * registry.liqThresholdOf(token)) / BPS;
        }
    }

    /// @dev Worst quality level among the position's collateral feeds (0 normal, 1 caution, 2 frozen).
    function _worstQuality(address who) internal view returns (uint8 worst) {
        uint256 n = registry.count();
        for (uint256 i; i < n; ++i) {
            address token = registry.tokens(i);
            if (collateral[who][token] == 0) continue;
            (, uint8 q) = registry.valueOf(token, collateral[who][token]);
            if (q > worst) worst = q;
        }
    }

    function _healthy(address who) internal view returns (bool) {
        return _debtOf(who) * USD_SCALE <= liquidationLimit(who);
    }

    function _debtOf(address who) internal view returns (uint256) {
        return (debtShares[who] * borrowIndex) / INDEX;
    }

    function _accrue() internal {
        uint256 dt = block.timestamp - lastAccrual;
        if (dt == 0) return;
        lastAccrual = block.timestamp;
        if (totalDebt == 0) return;
        uint256 r = currentRatePerSec();
        if (r == 0) return;
        uint256 interest = (totalDebt * r * dt) / INDEX;
        totalDebt += interest;
        totalSupplyAssets += interest;
        borrowIndex += (r * dt * borrowIndex) / INDEX;
    }
}
