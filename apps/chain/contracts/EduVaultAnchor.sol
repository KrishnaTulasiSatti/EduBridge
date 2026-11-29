// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * Model C: public, permanent anchors of EduVault's transparency log.
 *
 * Every few minutes EduVault writes the size and Merkle root of its log here. One anchor covers every
 * key certificate, key retirement, issued and revoked marksheet logged so far, so the cost is one
 * transaction per batch, not per document.
 *
 * What the chain adds to the log:
 *  - anchors can never be changed or removed, and the log size must always grow;
 *  - each anchor carries the block time, which EduVault cannot choose. A marksheet that claims an
 *    old date but is missing from the anchors made after that date was backdated.
 *
 * Only IDs and hashes are in the log, and only the log root is stored here: no personal data is on chain.
 */
contract EduVaultAnchor {
    struct Anchor {
        uint64 treeSize;
        uint64 timestamp;
        bytes32 rootHash;
    }

    /// The EduVault account allowed to add anchors. It can add, never change.
    address public immutable operator;

    Anchor[] private anchors;

    event Anchored(uint256 indexed index, uint64 treeSize, bytes32 rootHash, uint64 timestamp);

    error NotOperator();
    error LogMustGrow(uint64 lastSize, uint64 newSize);

    constructor(address operator_) {
        operator = operator_;
    }

    function anchor(uint64 treeSize, bytes32 rootHash) external {
        if (msg.sender != operator) revert NotOperator();
        uint256 n = anchors.length;
        if (n > 0 && treeSize <= anchors[n - 1].treeSize) revert LogMustGrow(anchors[n - 1].treeSize, treeSize);
        if (n == 0 && treeSize == 0) revert LogMustGrow(0, 0);
        uint64 ts = uint64(block.timestamp);
        anchors.push(Anchor(treeSize, ts, rootHash));
        emit Anchored(n, treeSize, rootHash, ts);
    }

    function anchorCount() external view returns (uint256) {
        return anchors.length;
    }

    function anchorAt(uint256 index) external view returns (Anchor memory) {
        return anchors[index];
    }

    /// The newest anchor. Reverts when there is none yet.
    function latest() external view returns (Anchor memory) {
        return anchors[anchors.length - 1];
    }
}
