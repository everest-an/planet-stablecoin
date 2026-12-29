// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Reserve {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title RiskReserve — the first-loss buffer for the lending pool.
/// @notice Funded by a share of protocol fees and, if an anchor partner (e.g. an ecosystem fund)
///         deposits, by that commitment. When the pool reports a BadDebt shortfall it calls cover():
///         the reserve pays up to its balance and only the remaining amount is socialised to lenders.
///         The reserve holds the same stablecoin as the pool and can only pay the pool.
contract RiskReserve {
    IERC20Reserve public immutable usdc;
    address public owner;
    address public pool;

    uint256 public totalDeposited;
    uint256 public totalCovered;

    event Deposited(address indexed from, uint256 amount);
    event Covered(address indexed pool, uint256 amount);
    event PoolSet(address indexed pool);
    event OwnerChanged(address indexed from, address indexed to);
    event Withdrawn(address indexed to, uint256 amount);

    error NotOwner();
    error NotPool();
    error BadInput();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address usdc_, address owner_) {
        if (usdc_ == address(0) || owner_ == address(0)) revert BadInput();
        usdc = IERC20Reserve(usdc_);
        owner = owner_;
    }

    function setOwner(address next) external onlyOwner {
        if (next == address(0)) revert BadInput();
        emit OwnerChanged(owner, next);
        owner = next;
    }

    function setPool(address next) external onlyOwner {
        if (next == address(0)) revert BadInput();
        pool = next;
        emit PoolSet(next);
    }

    /// @notice Anyone can top up the reserve (the protocol, a partner, a donor).
    function deposit(uint256 amount) external {
        if (amount == 0) revert BadInput();
        require(usdc.transferFrom(msg.sender, address(this), amount), "pull");
        totalDeposited += amount;
        emit Deposited(msg.sender, amount);
    }

    /// @notice Called by the pool when a liquidation leaves a shortfall. Pays up to the balance.
    function cover(uint256 shortfall) external returns (uint256 covered) {
        if (msg.sender != pool) revert NotPool();
        uint256 bal = usdc.balanceOf(address(this));
        covered = shortfall > bal ? bal : shortfall;
        if (covered > 0) {
            require(usdc.transfer(msg.sender, covered), "push");
            totalCovered += covered;
            emit Covered(msg.sender, covered);
        }
    }

    /// @notice Governance-only withdrawal (behind the timelock in production).
    function withdraw(address to, uint256 amount) external onlyOwner {
        if (to == address(0) || amount == 0) revert BadInput();
        require(usdc.transfer(to, amount), "push");
        emit Withdrawn(to, amount);
    }

    function balance() external view returns (uint256) {
        return usdc.balanceOf(address(this));
    }
}
