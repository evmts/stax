// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Minimal ERC-20 interface with zero external library dependencies.
interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @title StaxBillingVault
/// @notice Base on-chain 3-bucket prepaid compute escrow (Base USDC + native ETH) for stack.tevm.sh.
///         Implements hardened accounting invariants:
///         1. Multi-asset exact-transfer support (`address(0)` = ETH, owner-allowlisted non-rebasing ERC-20s).
///            Both incoming deposits and outgoing withdrawals/fee claims enforce exact before/after balance deltas
///            (measuring both vault and recipient balances on outgoing ERC-20 transfers) and reject codeless tokens
///            or self-transfers.
///         2. Three-bucket solvency partitioning per asset:
///            `freeBalance[account][asset]` + `reservedBalance[account][asset]` + `claimableFees[asset]`.
///         3. Payer-namespaced bounded per-job reservations (`keccak256(abi.encode(payer, reservationId))`) with
///            minimum claim window enforcement (`MIN_CLAIM_WINDOW_SECONDS`), monotonic cumulative settlement by
///            `meterOperator` (equal-amount replay is a zero-delta idempotent no-op), and permissionless
///            post-expiry reclaim so the operator can never trap unused customer reserves.
///         4. Two-step ownership transfer (`transferOwnership` / `acceptOwnership`).
///         5. Account standings: `0 = New`, `1 = Paid`, `2 = Enterprise`.
contract StaxBillingVault {
    address public constant NATIVE_ETH = address(0);

    uint8 public constant STANDING_NEW = 0;
    uint8 public constant STANDING_PAID = 1;
    uint8 public constant STANDING_ENTERPRISE = 2;

    uint64 public constant MIN_CLAIM_WINDOW_SECONDS = 300;

    struct Reservation {
        address account;
        address asset;
        uint128 maxAmount;
        uint128 settledAmount;
        uint64 expiry;
        uint64 claimWindowEnd;
        bool closed;
    }

    address public owner;
    address public pendingOwner;
    address public meterOperator;
    uint256 private _locked;

    mapping(address asset => bool allowed) public supportedAsset;
    mapping(address account => mapping(address asset => uint256)) public freeBalance;
    mapping(address account => mapping(address asset => uint256)) public reservedBalance;
    mapping(address asset => uint256) public totalFreeBalance;
    mapping(address asset => uint256) public totalReservedBalance;
    mapping(address asset => uint256) public claimableFees;

    mapping(address account => mapping(address asset => uint256)) public totalDeposited;
    mapping(address account => bool) public hasPaidHistory;
    mapping(address account => bool) public isEnterprise;
    mapping(bytes32 storageKey => Reservation) public reservations;

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event SupportedAssetUpdated(address indexed asset, bool allowed);
    event MeterOperatorUpdated(address indexed previousOperator, address indexed newOperator);
    event EnterpriseUpdated(address indexed account, bool enabled);
    event Deposited(address indexed account, address indexed asset, uint256 amount, uint256 newFreeBalance);
    event Withdrawn(address indexed account, address indexed asset, uint256 amount, uint256 newFreeBalance);
    event ReservationOpened(
        bytes32 indexed reservationId,
        address indexed account,
        address indexed asset,
        uint128 maxAmount,
        uint64 expiry,
        uint64 claimWindowEnd
    );
    event ReservationSettled(
        bytes32 indexed reservationId,
        address indexed account,
        address indexed asset,
        uint128 delta,
        uint128 newCumulativeAmount
    );
    event ReservationClosed(
        bytes32 indexed reservationId,
        address indexed account,
        address indexed asset,
        uint128 finalSettledAmount,
        uint128 refundedAmount,
        address closedBy
    );
    event FeesClaimed(address indexed asset, address indexed to, uint256 amount);

    error Unauthorized();
    error ZeroAddress();
    error InvalidRecipient();
    error InvalidToken();
    error ZeroAmount();
    error InvalidAsset(address asset);
    error UnsupportedAsset(address asset);
    error FeeOnTransferUnsupported(address token, uint256 expected, uint256 received);
    error FeeOnTransferNotSupported();
    error ZeroReservationId();
    error InvalidExpiry(uint64 expiry, uint256 currentTimestamp);
    error ClaimWindowTooShort(uint64 claimWindowSeconds, uint64 minClaimWindowSeconds);
    error ClaimWindowOverflow();
    error ReservationAlreadyExists(bytes32 reservationId);
    error ReservationNotFound(bytes32 reservationId);
    error ReservationAlreadyClosed(bytes32 reservationId);
    error ClaimWindowClosed(bytes32 reservationId, uint64 claimWindowEnd, uint256 currentTimestamp);
    error ClaimWindowStillOpen(bytes32 reservationId, uint64 claimWindowEnd, uint256 currentTimestamp);
    error ExceedsReservationMax(bytes32 reservationId, uint128 requested, uint128 maxAmount);
    error NonMonotonicSettlement(bytes32 reservationId, uint128 requested, uint128 currentSettled);
    error InsufficientFreeBalance(address account, address asset, uint256 requested, uint256 available);
    error InsufficientFees(address asset, uint256 requested, uint256 available);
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

    constructor(address initialOwner, address initialMeterOperator, address initialUsdc) {
        if (initialOwner == address(0) || initialMeterOperator == address(0)) {
            revert ZeroAddress();
        }
        owner = initialOwner;
        meterOperator = initialMeterOperator;
        emit OwnershipTransferred(address(0), initialOwner);

        supportedAsset[NATIVE_ETH] = true;
        emit SupportedAssetUpdated(NATIVE_ETH, true);

        if (initialUsdc != address(0)) {
            if (initialUsdc.code.length == 0) revert InvalidAsset(initialUsdc);
            supportedAsset[initialUsdc] = true;
            emit SupportedAssetUpdated(initialUsdc, true);
        }
    }

    receive() external payable nonReentrant {
        _depositEth(msg.sender, msg.value);
    }

    /// @notice Compute the payer-namespaced storage key for `(payer, reservationId)`.
    function computeReservationKey(address payer, bytes32 reservationId) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, reservationId));
    }

    /// @notice Deposit native ETH into caller's immediately withdrawable `freeBalance`.
    function depositEth() external payable nonReentrant {
        _depositEth(msg.sender, msg.value);
    }

    /// @notice Deposit native ETH on behalf of `account`.
    function depositEthFor(address account) external payable nonReentrant {
        if (account == address(0)) revert ZeroAddress();
        _depositEth(account, msg.value);
    }

    /// @notice Deposit an allowlisted exact-transfer ERC-20 token (e.g. Base USDC) into caller's `freeBalance`.
    ///         Reverts with `FeeOnTransferUnsupported` if actual vault balance delta differs from `amount`.
    function depositToken(address token, uint256 amount) external nonReentrant {
        _depositToken(msg.sender, msg.sender, token, amount);
    }

    /// @notice Deposit an allowlisted exact-transfer ERC-20 token on behalf of `account`.
    function depositTokenFor(address account, address token, uint256 amount) external nonReentrant {
        if (account == address(0)) revert ZeroAddress();
        _depositToken(msg.sender, account, token, amount);
    }

    /// @notice Pull-safe withdrawal strictly bounded by caller's `freeBalance[msg.sender][asset]`.
    ///         Never touches `reservedBalance` or `claimableFees`.
    function withdraw(address asset, uint256 amount) external nonReentrant {
        if (msg.sender == address(this)) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();
        uint256 available = freeBalance[msg.sender][asset];
        if (amount > available) {
            revert InsufficientFreeBalance(msg.sender, asset, amount, available);
        }

        freeBalance[msg.sender][asset] = available - amount;
        totalFreeBalance[asset] -= amount;

        emit Withdrawn(msg.sender, asset, amount, freeBalance[msg.sender][asset]);

        _transferOut(asset, msg.sender, amount);
    }

    /// @notice Lock up to `maxAmount` of caller's `freeBalance` into a payer-namespaced bounded per-job
    ///         compute reservation. Enforces `claimWindowSeconds >= MIN_CLAIM_WINDOW_SECONDS` and
    ///         `expiry >= block.timestamp + MIN_CLAIM_WINDOW_SECONDS`, sets
    ///         `claimWindowEnd = expiry + claimWindowSeconds`, and upgrades standing to Paid.
    function openReservation(
        bytes32 reservationId,
        address asset,
        uint128 maxAmount,
        uint64 expiry,
        uint64 claimWindowSeconds
    ) external nonReentrant {
        if (reservationId == bytes32(0)) revert ZeroReservationId();
        if (!supportedAsset[asset]) revert UnsupportedAsset(asset);
        if (maxAmount == 0) revert ZeroAmount();
        if (claimWindowSeconds < MIN_CLAIM_WINDOW_SECONDS) {
            revert ClaimWindowTooShort(claimWindowSeconds, MIN_CLAIM_WINDOW_SECONDS);
        }
        if (uint256(expiry) < block.timestamp + uint256(MIN_CLAIM_WINDOW_SECONDS)) {
            revert InvalidExpiry(expiry, block.timestamp);
        }

        uint256 windowEnd256 = uint256(expiry) + uint256(claimWindowSeconds);
        if (windowEnd256 > type(uint64).max) revert ClaimWindowOverflow();
        uint64 claimWindowEnd = uint64(windowEnd256);

        bytes32 storageKey = computeReservationKey(msg.sender, reservationId);
        if (reservations[storageKey].account != address(0)) {
            revert ReservationAlreadyExists(reservationId);
        }

        uint256 available = freeBalance[msg.sender][asset];
        if (maxAmount > available) {
            revert InsufficientFreeBalance(msg.sender, asset, maxAmount, available);
        }

        freeBalance[msg.sender][asset] = available - maxAmount;
        totalFreeBalance[asset] -= maxAmount;
        reservedBalance[msg.sender][asset] += maxAmount;
        totalReservedBalance[asset] += maxAmount;
        hasPaidHistory[msg.sender] = true;

        reservations[storageKey] = Reservation({
            account: msg.sender,
            asset: asset,
            maxAmount: maxAmount,
            settledAmount: 0,
            expiry: expiry,
            claimWindowEnd: claimWindowEnd,
            closed: false
        });

        emit ReservationOpened(reservationId, msg.sender, asset, maxAmount, expiry, claimWindowEnd);
    }

    /// @notice Monotonic cumulative settlement callable only by `meterOperator` while reservation is open
    ///         and within `claimWindowEnd`.
    ///         - Reverts if `newCumulativeAmount > maxAmount` or `< settledAmount`.
    ///         - Equal replay (`newCumulativeAmount == settledAmount`) is an idempotent zero-delta no-op.
    ///         - Moves exact `delta` from `reservedBalance` into `claimableFees`.
    function settleCumulative(
        address payer,
        bytes32 reservationId,
        uint128 newCumulativeAmount
    ) external onlyMeterOperator nonReentrant returns (uint128 delta) {
        bytes32 storageKey = computeReservationKey(payer, reservationId);
        Reservation storage r = reservations[storageKey];
        if (r.account == address(0)) revert ReservationNotFound(reservationId);
        if (r.closed) revert ReservationAlreadyClosed(reservationId);
        if (block.timestamp > r.claimWindowEnd) {
            revert ClaimWindowClosed(reservationId, r.claimWindowEnd, block.timestamp);
        }
        if (newCumulativeAmount > r.maxAmount) {
            revert ExceedsReservationMax(reservationId, newCumulativeAmount, r.maxAmount);
        }

        uint128 prevSettled = r.settledAmount;
        if (newCumulativeAmount < prevSettled) {
            revert NonMonotonicSettlement(reservationId, newCumulativeAmount, prevSettled);
        }
        if (newCumulativeAmount == prevSettled) {
            return 0;
        }

        delta = newCumulativeAmount - prevSettled;
        r.settledAmount = newCumulativeAmount;

        address acct = r.account;
        address asset = r.asset;
        reservedBalance[acct][asset] -= delta;
        totalReservedBalance[asset] -= delta;
        claimableFees[asset] += delta;

        emit ReservationSettled(reservationId, acct, asset, delta, newCumulativeAmount);
    }

    /// @notice Close a reservation and refund `maxAmount - settledAmount` from `reservedBalance` back to
    ///         `freeBalance`. Callable early by `meterOperator`, OR permissionlessly by anyone (including
    ///         the customer) once `block.timestamp > claimWindowEnd`.
    function closeReservation(
        address payer,
        bytes32 reservationId
    ) external nonReentrant returns (uint128 refunded) {
        return _closeReservation(payer, reservationId, false);
    }

    /// @notice Explicit permissionless post-expiry reclaim. Anyone may reclaim unused reserves strictly
    ///         after `claimWindowEnd` even if the operator disappears.
    function reclaimExpired(
        address payer,
        bytes32 reservationId
    ) external nonReentrant returns (uint128 refunded) {
        return _closeReservation(payer, reservationId, true);
    }

    /// @notice Owner/treasury claims all settled `claimableFees[asset]`. Never touches customer free or reserved funds.
    function claimFees(address asset, address to) external onlyOwner nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        amount = claimableFees[asset];
        if (amount == 0) revert ZeroAmount();

        claimableFees[asset] = 0;
        emit FeesClaimed(asset, to, amount);

        _transferOut(asset, to, amount);
    }

    /// @notice Owner/treasury claims a specific amount of settled `claimableFees[asset]`.
    function claimFeesAmount(address asset, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this)) revert InvalidRecipient();
        if (amount == 0) revert ZeroAmount();
        uint256 available = claimableFees[asset];
        if (amount > available) revert InsufficientFees(asset, amount, available);

        claimableFees[asset] = available - amount;
        emit FeesClaimed(asset, to, amount);

        _transferOut(asset, to, amount);
    }

    /// @notice Start a two-step ownership transfer to `newOwner`.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Complete a pending two-step ownership transfer. Callable only by `pendingOwner`.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert Unauthorized();
        address previousOwner = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previousOwner, msg.sender);
    }

    /// @notice Allowlist or delist an exact-transfer, non-rebasing asset (`address(0)` for ETH).
    ///         Delisting blocks new deposits and reservations while preserving withdrawals, closes, and fee claims.
    function setSupportedAsset(address asset, bool allowed) external onlyOwner {
        if (allowed && asset != NATIVE_ETH && asset.code.length == 0) {
            revert InvalidAsset(asset);
        }
        supportedAsset[asset] = allowed;
        emit SupportedAssetUpdated(asset, allowed);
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

    /// @notice Account standing per Stax pricing policy: 0 = New, 1 = Paid, 2 = Enterprise.
    function standingOf(address account) external view returns (uint8) {
        if (isEnterprise[account]) return STANDING_ENTERPRISE;
        if (hasPaidHistory[account]) return STANDING_PAID;
        return STANDING_NEW;
    }

    /// @notice Returns the full `Reservation` struct for `(payer, reservationId)`.
    function getReservation(address payer, bytes32 reservationId) external view returns (Reservation memory) {
        return reservations[computeReservationKey(payer, reservationId)];
    }

    /// @notice Total 3-bucket accounted balance (`totalFree + totalReserved + claimableFees`) for `asset`.
    function totalAccountedBalance(address asset) external view returns (uint256) {
        return totalFreeBalance[asset] + totalReservedBalance[asset] + claimableFees[asset];
    }

    function _depositEth(address account, uint256 amount) private {
        if (!supportedAsset[NATIVE_ETH]) revert UnsupportedAsset(NATIVE_ETH);
        if (amount == 0) revert ZeroAmount();

        freeBalance[account][NATIVE_ETH] += amount;
        totalFreeBalance[NATIVE_ETH] += amount;
        totalDeposited[account][NATIVE_ETH] += amount;
        hasPaidHistory[account] = true;

        emit Deposited(account, NATIVE_ETH, amount, freeBalance[account][NATIVE_ETH]);
    }

    function _depositToken(address payer, address account, address token, uint256 amount) private {
        if (token == NATIVE_ETH) revert InvalidAsset(token);
        if (!supportedAsset[token]) revert UnsupportedAsset(token);
        if (amount == 0) revert ZeroAmount();
        if (token.code.length == 0) revert InvalidToken();

        uint256 balBefore = IERC20(token).balanceOf(address(this));
        _safeTransferFrom(token, payer, address(this), amount);
        uint256 balAfter = IERC20(token).balanceOf(address(this));

        if (balAfter < balBefore) revert FeeOnTransferUnsupported(token, amount, 0);
        uint256 received = balAfter - balBefore;
        if (received != amount) revert FeeOnTransferUnsupported(token, amount, received);

        freeBalance[account][token] += amount;
        totalFreeBalance[token] += amount;
        totalDeposited[account][token] += amount;
        hasPaidHistory[account] = true;

        emit Deposited(account, token, amount, freeBalance[account][token]);
    }

    function _closeReservation(
        address payer,
        bytes32 reservationId,
        bool requireExpired
    ) private returns (uint128 refunded) {
        bytes32 storageKey = computeReservationKey(payer, reservationId);
        Reservation storage r = reservations[storageKey];
        if (r.account == address(0)) revert ReservationNotFound(reservationId);
        if (r.closed) revert ReservationAlreadyClosed(reservationId);

        bool expired = block.timestamp > r.claimWindowEnd;
        if (requireExpired) {
            if (!expired) {
                revert ClaimWindowStillOpen(reservationId, r.claimWindowEnd, block.timestamp);
            }
        } else if (msg.sender != meterOperator && !expired) {
            revert ClaimWindowStillOpen(reservationId, r.claimWindowEnd, block.timestamp);
        }

        uint128 finalSettled = r.settledAmount;
        refunded = r.maxAmount - finalSettled;
        r.closed = true;

        address acct = r.account;
        address asset = r.asset;
        if (refunded > 0) {
            reservedBalance[acct][asset] -= refunded;
            totalReservedBalance[asset] -= refunded;
            freeBalance[acct][asset] += refunded;
            totalFreeBalance[asset] += refunded;
        }

        emit ReservationClosed(reservationId, acct, asset, finalSettled, refunded, msg.sender);
    }

    function _transferOut(address asset, address to, uint256 amount) private {
        if (to == address(this)) revert InvalidRecipient();
        if (asset == NATIVE_ETH) {
            (bool sent,) = payable(to).call{value: amount}("");
            if (!sent) revert TransferFailed();
        } else {
            if (asset.code.length == 0) revert InvalidToken();
            uint256 vaultBefore = IERC20(asset).balanceOf(address(this));
            uint256 recipientBefore = IERC20(asset).balanceOf(to);

            _safeTransfer(asset, to, amount);

            uint256 vaultAfter = IERC20(asset).balanceOf(address(this));
            uint256 recipientAfter = IERC20(asset).balanceOf(to);
            if (
                vaultAfter > vaultBefore ||
                vaultBefore - vaultAfter != amount ||
                recipientAfter < recipientBefore ||
                recipientAfter - recipientBefore != amount
            ) {
                revert FeeOnTransferNotSupported();
            }
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        if (token.code.length == 0) revert InvalidToken();
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!ok || (data.length != 0 && (data.length < 32 || !abi.decode(data, (bool))))) {
            revert TransferFailed();
        }
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        if (token.code.length == 0) revert InvalidToken();
        (bool ok, bytes memory data) = token.call(abi.encodeCall(IERC20.transferFrom, (from, to, amount)));
        if (!ok || (data.length != 0 && (data.length < 32 || !abi.decode(data, (bool))))) {
            revert TransferFailed();
        }
    }
}
