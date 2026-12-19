// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title VaultCanary — a tripwire, not a honeypot.
/// @notice It looks like a vault with juicy one-call functions (withdraw, sweep, claim, setOwner).
///         Every call is recorded on-chain and emits CanaryHit. It holds no funds, accepts no ETH,
///         and has no function that moves value anywhere: the only thing an attacker spends is gas.
///         The purpose is detection: a hit on any of these selectors from an unknown address means
///         someone is scanning the deployment, and the monitor alerts on it.
contract VaultCanary {
    address public owner;
    uint256 public hits;
    address public lastCaller;
    bytes4 public lastSelector;

    event CanaryHit(address indexed caller, bytes4 indexed selector, uint256 count);

    constructor(address owner_) {
        require(owner_ != address(0), "owner");
        owner = owner_;
    }

    // Decoy entry points: the names attackers try first. None of them can move value.
    function withdraw() external { _hit(); }
    function withdrawAll() external { _hit(); }
    function claim() external { _hit(); }
    function sweep(address) external { _hit(); }
    function setOwner(address) external { _hit(); }
    function rescue() external { _hit(); }
    function drain() external { _hit(); }

    /// @dev Non-payable fallback: any call with value reverts, so the canary never holds ETH.
    fallback() external {
        _hit();
    }

    /// @dev Explicit receive reverts too: there is nothing to take and nothing to keep.
    receive() external payable {
        revert("canary: no funds");
    }

    function _hit() internal {
        hits += 1;
        lastCaller = msg.sender;
        lastSelector = msg.sig;
        emit CanaryHit(msg.sender, msg.sig, hits);
    }

    /// @dev Pure read helpers so the "vault" looks plausible to a scanner.
    function balance() external view returns (uint256) {
        return address(this).balance; // always 0
    }

    function totalAssets() external view returns (uint256) {
        return 0;
    }
}
