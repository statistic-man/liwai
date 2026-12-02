// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IClock {
    function currentDay() external view returns (uint256);
    function currentEpoch() external view returns (uint256);
    function dayStart(uint256 day) external view returns (uint256);
}
interface IGate {
    function DAILY_OPENS_AFTER() external view returns (uint256);
    function BURN_OPENS_AT() external view returns (uint256);
    function dailyMaximumLgns() external view returns (uint256);
    function burnedLgnsToday() external view returns (uint256);
    function burnEpochOf(address wallet) external view returns (uint256);
    function stakeOf(address wallet) external view returns (uint256);
    function minimumStake() external view returns (uint256);
}
interface ILedger {
    function lgnsBurnGate() external view returns (address);
    function lgns() external view returns (address);
    function lgnsPowerRate() external view returns (uint256);
    function depositsOpen() external view returns (bool);
    function queuedPowerOf(address wallet) external view returns (uint256);
    function burnForPower(uint256 amount) external;
}
interface IToken {
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function balanceOf(address wallet) external view returns (uint256);
}

/// @notice Fixed-function EIP-7702 delegate and batch entry point for Anubis.
/// The delegate has no general call, upgrade, or withdrawal functions.
contract WeeklyBurnOperator {
    error Unauthorized();
    error OutsideWindow();
    error WrongParent();
    error QuotaFull();
    error InvalidPolicy();
    error NothingBurned();
    error UnexpectedProtocol();
    error IncorrectBurn();
    error DepositFailed();

    event PolicyUpdated(uint128 maxGasShare, uint48 validUntil);
    event GasDeposit(address indexed wallet, uint256 amount);
    event BurnResult(address indexed wallet, bool succeeded);

    IClock private constant CLOCK = IClock(0x6C5352E15A8327C3F44898FE220100Edc2989C58);
    IGate private constant GATE = IGate(0xb975Fd9B03fF440d6a43a52A7F072154CB520a4B);
    ILedger private constant LEDGER = ILedger(0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b);
    IToken private constant TOKEN = IToken(0x4D1D808a081FdAc440703b3765FC61f8028C06B8);
    uint256 private constant AMOUNT = 500_000_000_000;
    uint256 private constant POWER = 1_000 ether;
    uint256 public constant WALLET_GAS_LIMIT = 520_000;
    uint256 public constant MAX_BATCH_SIZE = 64;
    bytes32 private constant POLICY_SLOT = keccak256("statistic-man.liwai.weekly-burn-policy.v1");

    address public immutable implementation;
    address payable public immutable operator;

    struct Policy { uint128 maxGasShare; uint48 validUntil; uint256 lastEpoch; }
    struct Window { uint64 opensAt; uint64 expiresAt; uint64 parent; bytes32 parentHash; uint256 day; uint256 epoch; }

    constructor(address payable owner) {
        if (block.chainid != 6714 || owner == address(0)) revert Unauthorized();
        implementation = address(this);
        operator = owner;
    }

    receive() external payable {
        if (address(this) == implementation) revert Unauthorized();
    }

    function policy() external view returns (uint128 maxGasShare, uint48 validUntil, uint256 lastEpoch) {
        Policy storage p = state();
        return (p.maxGasShare, p.validUntil, p.lastEpoch);
    }

    function setPolicy(uint128 maxGasShare, uint48 validUntil) external {
        if (address(this) == implementation || msg.sender != address(this) || block.chainid != 6714) revert Unauthorized();
        if (maxGasShare == 0 || (validUntil != 0 && validUntil <= block.timestamp)) revert InvalidPolicy();
        Policy storage p = state();
        p.maxGasShare = maxGasShare;
        p.validUntil = validUntil;
        emit PolicyUpdated(maxGasShare, validUntil);
    }

    function revoke() external {
        if (address(this) == implementation || msg.sender != address(this)) revert Unauthorized();
        Policy storage p = state();
        p.maxGasShare = 0;
        p.validUntil = 0;
        emit PolicyUpdated(0, 0);
    }

    function deposit() external payable {
        if (address(this) != implementation || !isDelegated(msg.sender) || msg.value == 0) revert InvalidPolicy();
        (uint128 limit, uint48 until,) = WeeklyBurnOperator(payable(msg.sender)).policy();
        if (limit == 0 || (until != 0 && until <= block.timestamp)) revert InvalidPolicy();
        (bool sent,) = operator.call{value: msg.value}("");
        if (!sent) revert DepositFailed();
        emit GasDeposit(msg.sender, msg.value);
    }

    function runBatch(address[] calldata wallets, Window calldata window, uint128 maxGasShare) external {
        if (address(this) != implementation || msg.sender != operator || block.chainid != 6714) revert Unauthorized();
        if (wallets.length == 0 || wallets.length > MAX_BATCH_SIZE || maxGasShare == 0) revert InvalidPolicy();
        if (block.timestamp < window.opensAt || block.timestamp > window.expiresAt
            || window.expiresAt - window.opensAt > 5) revert OutsideWindow();
        if (window.parent != 0) {
            uint256 next = uint256(window.parent) + 1;
            if ((block.number != next && block.number != next + 1)
                || window.parentHash == bytes32(0) || blockhash(window.parent) != window.parentHash) revert WrongParent();
        } else if (window.parentHash != bytes32(0)) revert WrongParent();
        if (CLOCK.currentDay() != window.day || CLOCK.currentEpoch() != window.epoch
            || CLOCK.dayStart(window.day) + GATE.DAILY_OPENS_AFTER() != window.opensAt
            || GATE.BURN_OPENS_AT() > block.timestamp) revert OutsideWindow();

        uint256 cap = GATE.dailyMaximumLgns();
        uint256 used = GATE.burnedLgnsToday();
        if (cap < AMOUNT || used > cap - AMOUNT) revert QuotaFull();
        if (!LEDGER.depositsOpen() || LEDGER.lgnsBurnGate() != address(GATE)
            || LEDGER.lgns() != address(TOKEN) || LEDGER.lgnsPowerRate() != 2 ether) revert UnexpectedProtocol();

        uint256 remaining = (cap - used) / AMOUNT;
        uint256 completed;
        for (uint256 index; index < wallets.length && remaining != 0; ++index) {
            address wallet = wallets[index];
            if (!isDelegated(wallet)) {
                emit BurnResult(wallet, false);
                continue;
            }
            try WeeklyBurnOperator(payable(wallet)).executeBurn{gas: WALLET_GAS_LIMIT}(window.epoch, maxGasShare) {
                ++completed;
                --remaining;
                emit BurnResult(wallet, true);
            } catch {
                emit BurnResult(wallet, false);
            }
        }
        if (completed == 0) revert NothingBurned();
    }

    function executeBurn(uint256 epoch, uint128 feeCeiling) external {
        if (msg.sender != implementation || address(this) == implementation) revert Unauthorized();
        Policy storage p = state();
        if (p.maxGasShare < feeCeiling || (p.validUntil != 0 && block.timestamp >= p.validUntil)
            || p.lastEpoch == epoch || GATE.burnEpochOf(address(this)) == epoch
            || GATE.stakeOf(address(this)) < GATE.minimumStake()) revert InvalidPolicy();
        uint256 balance = TOKEN.balanceOf(address(this));
        if (balance < AMOUNT) revert InvalidPolicy();
        p.lastEpoch = epoch;
        uint256 allowance = TOKEN.allowance(address(this), address(LEDGER));
        if (allowance < AMOUNT) {
            if (allowance != 0 && !TOKEN.approve(address(LEDGER), 0)) revert IncorrectBurn();
            if (!TOKEN.approve(address(LEDGER), AMOUNT)) revert IncorrectBurn();
        }
        uint256 beforePower = LEDGER.queuedPowerOf(address(this));
        LEDGER.burnForPower(AMOUNT);
        if (TOKEN.balanceOf(address(this)) != balance - AMOUNT
            || LEDGER.queuedPowerOf(address(this)) != beforePower + POWER
            || GATE.burnEpochOf(address(this)) != epoch) revert IncorrectBurn();
    }

    function isDelegated(address wallet) private view returns (bool) {
        return wallet.codehash == keccak256(abi.encodePacked(hex"ef0100", implementation));
    }

    function state() private pure returns (Policy storage p) {
        bytes32 location = POLICY_SLOT;
        assembly { p.slot := location }
    }
}
