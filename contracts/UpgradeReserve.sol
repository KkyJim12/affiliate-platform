// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReferralDistributor} from "./ReferralDistributor.sol";

/// @notice Automatically locks approved last-row commissions without changing the distributor.
/// No administrator can withdraw deposits or change their beneficiary/distributor.
contract UpgradeReserve is ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant reserveVersion = 2;
    uint256 public immutable deployedAt;
    bytes32 public constant COLLECTION_TYPEHASH = keccak256(
        "Collection(bytes32 purchaseId,address member,uint8 sourceLevel,uint256 configNonce,uint256 deadline)"
    );
    ReferralDistributor public immutable distributor;
    IERC20 public immutable paymentToken;
    mapping(address => mapping(uint8 => uint256)) public reserved;
    uint256 public totalReserved;
    mapping(bytes32 => bool) public collected;

    struct Collection {
        bytes32 purchaseId;
        address member;
        uint8 sourceLevel;
        uint256 configNonce;
        uint256 deadline;
    }

    error InvalidDeposit();
    error InvalidUpgrade();
    error RefundUnavailable();
    error UnsupportedToken();
    error InvalidCollection();

    event Deposited(address indexed member, uint8 indexed level, uint256 amount);
    event Refunded(address indexed member, uint8 indexed level, uint256 amount);
    event UpgradeFunded(bytes32 indexed id, address indexed member, uint8 indexed level, bytes32 cycle, uint256 amount);
    event AutomaticallyLocked(bytes32 indexed purchaseId, address indexed member, uint8 indexed level, uint256 amount);

    constructor(address existingDistributor) EIP712("UNXO Upgrade Reserve", "2") {
        if (existingDistributor.code.length == 0) revert InvalidUpgrade();
        distributor = ReferralDistributor(existingDistributor);
        if (distributor.distributionVersion() != 5) revert InvalidUpgrade();
        paymentToken = distributor.paymentToken();
        deployedAt = block.number;
    }

    /// @notice Anyone may relay an authority-attested, confirmed last-row commission.
    /// The same authority that attests placement to the distributor attests the
    /// paid recipient and source level here. Each purchase can be collected once.
    /// Members must first approve this reserve; only their own savings are credited.
    function collect(Collection calldata proof, bytes calldata signature) external nonReentrant {
        if (proof.member == address(0) || proof.member == address(this) || proof.purchaseId == bytes32(0)
            || proof.sourceLevel == 0 || proof.sourceLevel >= 15 || collected[proof.purchaseId]
            || block.timestamp > proof.deadline || proof.configNonce != distributor.configNonce()
            || !distributor.purchased(proof.purchaseId) || !distributor.commissionQualified(proof.member)
            || distributor.paused()) revert InvalidCollection();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(COLLECTION_TYPEHASH,
            proof.purchaseId, proof.member, proof.sourceLevel, proof.configNonce, proof.deadline)));
        if (ECDSA.recover(digest, signature) != distributor.quoteSigner()) revert InvalidCollection();
        uint8 level = proof.sourceLevel + 1;
        uint256 price = distributor.priceForLevel(level);
        uint256 remaining = price - reserved[proof.member][level];
        uint256 amount = price / 8;
        if (amount > remaining) amount = remaining;
        if (distributor.levelOf(proof.member) >= level) amount = 0;
        collected[proof.purchaseId] = true;
        if (amount != 0) {
            reserved[proof.member][level] += amount;
            totalReserved += amount;
            uint256 beforeBalance = paymentToken.balanceOf(address(this));
            paymentToken.safeTransferFrom(proof.member, address(this), amount);
            if (paymentToken.balanceOf(address(this)) != beforeBalance + amount) revert UnsupportedToken();
            emit Deposited(proof.member, level, amount);
        }
        emit AutomaticallyLocked(proof.purchaseId, proof.member, level, amount);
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
