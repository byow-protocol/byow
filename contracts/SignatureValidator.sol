// SPDX-License-Identifier: CC0-1.0
pragma solidity 0.8.28;

// Did this smart account sign this hash? Never deployed: the whole contract is sent as the data of one eth_call with no
// recipient, so it runs, answers with one byte (1 yes, 0 no) and leaves nothing behind.
//
// It follows ERC-6492's verifier order for contract accounts. (An account with its own key never gets here: that check needs
// no chain.) `node scripts/build-validator.mjs` compiles it into src/evm/validator.ts.

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

contract SignatureValidator {
    /// A signature that ends with this carries the call that creates (or readies) the account. ERC-6492.
    bytes32 private constant WRAPPED = 0x6492649264926492649264926492649264926492649264926492649264926492;

    constructor(address account, bytes32 hash, bytes memory signature) {
        bool yes = check(account, hash, signature);
        assembly {
            mstore(0, yes)
            return(31, 1)
        }
    }

    function check(address account, bytes32 hash, bytes memory signature) private returns (bool) {
        uint256 size = signature.length;
        bytes32 end;
        if (size >= 32) {
            assembly {
                end := mload(add(signature, size))
            }
        }
        if (end != WRAPPED) return accepts(account, hash, signature);
        assembly {
            mstore(signature, sub(size, 32))
        }
        (address factory, bytes memory creation, bytes memory inner) = abi.decode(signature, (address, bytes, bytes));
        // An account that already exists answers as it is now, so that keys it has dropped since stay dropped.
        if (accepts(account, hash, inner)) return true;
        (bool made, ) = factory.call(creation);
        return made && accepts(account, hash, inner);
    }

    function accepts(address account, bytes32 hash, bytes memory signature) private view returns (bool) {
        if (account.code.length == 0) return false;
        (bool ok, bytes memory answer) = account.staticcall(abi.encodeCall(IERC1271.isValidSignature, (hash, signature)));
        return ok && answer.length >= 32 && bytes32(answer) == bytes32(IERC1271.isValidSignature.selector);
    }
}
