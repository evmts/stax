// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StaxBillingVault
/// @notice Base on-chain prepaid usage billing escrow for hosted stack.tevm.sh infrastructure.
///         ETH in v1 (extensible to ERC-20/USDC in future vault revisions):
///         - Pure prepaid deposits with pull-safe withdrawal of unspent balances
///         - Meter-operator settlement that is strictly idempotent per receiptHash and never overdrafts
///         - Account standings: 0 = New, 1 = Paid, 2 = Enterprise
contract StaxBillingVault {
    uint8 public constant STANDING_NEW = 0;
    uint8 public constant STANDING_PAID = 1;
    uint8 public constant STANDING_ENTERPRISE = 2;

    address public owner;
    address public meterOperator;

    uint256 public totalUserBalances;
    uint256 public accruedFees;
    uint256 private _locked;

    mapping(address => uint256) public balances;
    mapping(address => uint256) public totalDeposited;
    mapping(address => bool) public isEnterprise;
    mapping(bytes32 => bool) public settledReceipts;

    event Deposited(address indexed account, uint256 amount, uint256 newBalance);
    event Withdrawn(address indexed account, uint256 amount, uint256 newBalance);
    event UsageSettled(
        address indexed account,
        uint256 amount,
        bytes32 indexed receiptHash,
        uint256 remainingBalance
    );
    event ReceiptAlreadySettled(bytes32 indexed receiptHash);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event MeterOperatorUpdated(address indexed previousOperator, address indexed newOperator);
    event EnterpriseUpdated(address indexed account, bool enabled);

    error Unauthorized();
    error ZeroAddress();
    error ZeroAmount();
    error ZeroReceiptHash();
    error InsufficientBalance(address account, uint256 requested, uint256 available);
    error InsufficientFees(uint256 requested, uint256 available);
    error TransferFailed();
    error ReentrancyGuard();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyMeterOperator() {
        if (msg.sender != meterOperator) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (_locked == 1) revert ReentrancyGuard();
        _locked = 1;
        _;
        _locked = 0;
    }

    constructor(address initialOwner, address initialMeterOperator) {
        if (initialOwner == address(0) || initialMeterOperator == address(0)) {
            revert ZeroAddress();
        }
        owner = initialOwner;
        meterOperator = initialMeterOperator;
    }

    receive() external payable {
        _deposit(msg.sender, msg.value);
    }

    function deposit() external payable {
        _deposit(msg.sender, msg.value);
    }

    function depositFor(address account) external payable {
        if (account == address(0)) revert ZeroAddress();
        _deposit(account, msg.value);
    }

    /// @notice Pull-safe withdrawal of unspent prepaid balance. Never touches accruedFees.
    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 available = balances[msg.sender];
        if (amount > available) {
            revert InsufficientBalance(msg.sender, amount, available);
        }

        unchecked {
            balances[msg.sender] = available - amount;
            totalUserBalances -= amount;
        }

        emit Withdrawn(msg.sender, amount, balances[msg.sender]);

        (bool sent,) = payable(msg.sender).call{value: amount}("");
        if (!sent) revert TransferFailed();
    }

    /// @notice Settle metered usage against an account's prepaid balance.
    ///         - Strictly idempotent per receiptHash: repeat calls return false without charging again.
    ///         - Zero overdraft: reverts if amount > balances[account].
    function settleUsage(
        address account,
        uint256 amount,
        bytes32 receiptHash
    ) external onlyMeterOperator returns (bool settled) {
        if (account == address(0)) revert ZeroAddress();
        if (receiptHash == bytes32(0)) revert ZeroReceiptHash();

        if (settledReceipts[receiptHash]) {
            emit ReceiptAlreadySettled(receiptHash);
            return false;
        }

        uint256 available = balances[account];
        if (amount > available) {
            revert InsufficientBalance(account, amount, available);
        }

        settledReceipts[receiptHash] = true;
        unchecked {
            balances[account] = available - amount;
            totalUserBalances -= amount;
            accruedFees += amount;
        }

        emit UsageSettled(account, amount, receiptHash, balances[account]);
        return true;
    }

    /// @notice Account standing per Stax pricing policy: 0 = New, 1 = Paid, 2 = Enterprise.
    function standingOf(address account) external view returns (uint8) {
        if (isEnterprise[account]) return STANDING_ENTERPRISE;
        if (balances[account] > 0 || totalDeposited[account] > 0) return STANDING_PAID;
        return STANDING_NEW;
    }

    function setMeterOperator(address nextOperator) external onlyOwner {
        if (nextOperator == address(0)) revert ZeroAddress();
        address prev = meterOperator;
        meterOperator = nextOperator;
        emit MeterOperatorUpdated(prev, nextOperator);
    }

    function setEnterprise(address account, bool enabled) external onlyOwner {
        if (account == address(0)) revert ZeroAddress();
        isEnterprise[account] = enabled;
        emit EnterpriseUpdated(account, enabled);
    }

    /// @notice Owner may withdraw only settled usage fees; unspent user balances are strictly segregated.
    function withdrawFees(address payable to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > accruedFees) revert InsufficientFees(amount, accruedFees);

        unchecked {
            accruedFees -= amount;
        }

        emit FeesWithdrawn(to, amount);

        (bool sent,) = to.call{value: amount}("");
        if (!sent) revert TransferFailed();
    }

    function _deposit(address account, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        balances[account] += amount;
        totalDeposited[account] += amount;
        totalUserBalances += amount;
        emit Deposited(account, amount, balances[account]);
    }
}
