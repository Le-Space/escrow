// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts-next/token/ERC7984/ERC7984.sol";
import {
    ERC7984ERC20Wrapper
} from "@openzeppelin/confidential-contracts-next/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice OpenZeppelin's ERC-7984 wrapper as of 0.6.0-rc.0: the interface a token like cUSDC may be
/// upgraded to. It has no transfers that take a bare handle (OpenZeppelin's #367), and an operator
/// carries an encrypted spending limit (#445). The escrow must keep working against it.
contract ConfidentialTokenNextMock is ZamaEthereumConfig, ERC7984ERC20Wrapper {
    constructor(IERC20 underlying_)
        ERC7984("Confidential USDC (OpenZeppelin 0.6.0-rc.0)", "cUSDCNext")
        ERC7984ERC20Wrapper(underlying_)
    {}
}
