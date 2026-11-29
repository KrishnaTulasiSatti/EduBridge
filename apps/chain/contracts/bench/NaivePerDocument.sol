// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * BENCHMARK BASELINE ONLY — not used by EduBridge or EduVault.
 * The common "blockchain certificate" design from the literature: every document hash is stored on
 * chain, one by one or in batches. Used to compare its gas cost with EduVaultAnchor's log anchoring.
 */
contract NaivePerDocument {
    address public immutable operator;
    mapping(bytes32 => uint64) public issuedAt;
    mapping(bytes32 => bool) public revoked;

    constructor(address operator_) {
        operator = operator_;
    }

    function register(bytes32 documentHash) external {
        require(msg.sender == operator, 'not operator');
        issuedAt[documentHash] = uint64(block.timestamp);
    }

    function registerBatch(bytes32[] calldata hashes) external {
        require(msg.sender == operator, 'not operator');
        uint64 ts = uint64(block.timestamp);
        for (uint256 i = 0; i < hashes.length; i++) issuedAt[hashes[i]] = ts;
    }

    function revoke(bytes32 documentHash) external {
        require(msg.sender == operator, 'not operator');
        revoked[documentHash] = true;
    }
}
