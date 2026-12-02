// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ReferralDistributor} from "./ReferralDistributor.sol";

/// @notice Member-funded savings for upgrades on an existing version-5 distributor.
/// No administrator can withdraw deposits or change their beneficiary/distributor.
contract UpgradeReserve is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant reserveVersion = 1;
    ReferralDistributor public immutable distributor;
    IERC20 public immutable paymentToken;
    mapping(address => mapping(uint8 => uint256)) public reserved;
    uint256 public totalReserved;

    error InvalidDeposit();
    error InvalidUpgrade();
    error RefundUnavailable();
    error UnsupportedToken();

    event Deposited(address indexed member, uint8 indexed level, uint256 amount);
    event Refunded(address indexed member, uint8 indexed level, uint256 amount);
    event UpgradeFunded(bytes32 indexed id, address indexed member, uint8 indexed level, bytes32 cycle, uint256 amount);

    constructor(address existingDistributor) {
        if (existingDistributor.code.length == 0) revert InvalidUpgrade();
        distributor = ReferralDistributor(existingDistributor);
        if (distributor.distributionVersion() != 5) revert InvalidUpgrade();
        paymentToken = distributor.paymentToken();
    }

    /// @dev Deposits are locked to the depositor and level. Excess funding is rejected.
    function deposit(uint8 level, uint256 amount) external nonReentrant {
        if (level < 2 || level > 15 || level <= distributor.levelOf(msg.sender) || amount == 0)
            revert InvalidDeposit();
        uint256 balance = reserved[msg.sender][level] + amount;
        if (balance > distributor.priceForLevel(level)) revert InvalidDeposit();
        reserved[msg.sender][level] = balance;
        totalReserved += amount;
        uint256 beforeBalance = paymentToken.balanceOf(address(this));
        paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        if (paymentToken.balanceOf(address(this)) != beforeBalance + amount) revert UnsupportedToken();
        emit Deposited(msg.sender, level, amount);
    }

    /// @notice Anyone may relay the distributor authority's signed completion quote.
    /// The distributor validates the quote and spends the buyer's existing allowance.
    /// A partial reserve combines with the buyer's wallet balance. Every step reverts
    /// together if the upgrade fails, including the transfer out of the reserve.
    function fundUpgrade(ReferralDistributor.Purchase calldata quote, address[18] calldata uplines, bytes calldata signature)
        external nonReentrant
    {
        uint256 amount = reserved[quote.buyer][quote.level];
        if (amount == 0 || quote.matrixCycle == bytes32(0) || quote.previousLevel == 0
            || quote.level != quote.previousLevel + 1) revert InvalidUpgrade();
        reserved[quote.buyer][quote.level] = 0;
        totalReserved -= amount;
        uint256 beforeBalance = paymentToken.balanceOf(quote.buyer);
        paymentToken.safeTransfer(quote.buyer, amount);
        if (paymentToken.balanceOf(quote.buyer) != beforeBalance + amount) revert UnsupportedToken();
        distributor.autoUpgrade(quote, uplines, signature);
        emit UpgradeFunded(quote.id, quote.buyer, quote.level, quote.matrixCycle, amount);
    }

    /// @notice Recover an unused deposit after buying that level another way.
    function refund(uint8 level) external nonReentrant {
        uint256 amount = reserved[msg.sender][level];
        if (amount == 0 || distributor.levelOf(msg.sender) < level) revert RefundUnavailable();
        reserved[msg.sender][level] = 0;
        totalReserved -= amount;
        uint256 beforeBalance = paymentToken.balanceOf(msg.sender);
        paymentToken.safeTransfer(msg.sender, amount);
        if (paymentToken.balanceOf(msg.sender) != beforeBalance + amount) revert UnsupportedToken();
        emit Refunded(msg.sender, level, amount);
    }
}
