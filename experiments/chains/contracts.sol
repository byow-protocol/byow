// SPDX-License-Identifier: CC0-1.0
// Two contracts for trying things out on a test network. contracts.ts holds them compiled: solc 0.8.28, evmVersion paris,
// optimizer on with 1 run, no metadata. They hold nothing and protect nothing.
pragma solidity 0.8.28;

/// The smallest smart account: one owner, and ERC-1271's question answered for that owner's signature.
contract TestAccount {
    address private immutable owner;

    constructor(address o) {
        owner = o;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        address signer = ecrecover(hash, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64]));
        return signer != address(0) && signer == owner ? this.isValidSignature.selector : bytes4(0xffffffff);
    }
}

/// The smallest token: whoever creates it has all of it.
contract TestToken {
    string public constant symbol = "TEST";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor() {
        balanceOf[msg.sender] = 1e12;
        emit Transfer(address(0), msg.sender, 1e12);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
        return true;
    }
}
