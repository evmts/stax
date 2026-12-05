// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title AppEntrypoint
/// @notice Base on-chain immutable application registry for Stax.
///         Pins an immutable SRI integrity digest and manifest digest per (creator, appName, appVersion),
///         with append-only mirror sources and creator-controlled mutableData for non-breaking advisories.
contract AppEntrypoint {
    uint256 public constant MAX_SOURCES = 64;

    struct AppRecord {
        address creator;
        string appName;
        string appVersion;
        string integrity;
        string manifestIntegrity;
        bytes immutableData;
        bytes mutableData;
        uint64 registeredAt;
        string[] sources;
    }

    mapping(bytes32 => AppRecord) private _apps;
    mapping(bytes32 => mapping(bytes32 => bool)) private _sourceSeen;

    event AppRegistered(
        bytes32 indexed appKey,
        address indexed creator,
        string appName,
        string appVersion,
        string integrity,
        string manifestIntegrity,
        uint256 sourceCount
    );
    event SourcesAppended(
        bytes32 indexed appKey,
        address indexed creator,
        uint256 addedCount,
        uint256 totalSources
    );
    event MutableDataUpdated(
        bytes32 indexed appKey,
        address indexed creator,
        bytes32 dataHash
    );

    error EmptyAppName();
    error EmptyAppVersion();
    error InvalidIntegrity();
    error InvalidManifestIntegrity();
    error NoSourcesProvided();
    error EmptySource();
    error DuplicateSource(bytes32 sourceHash);
    error TooManySources(uint256 total, uint256 maxAllowed);
    error AppAlreadyRegistered(bytes32 appKey);
    error AppNotFound(bytes32 appKey);
    error UnauthorizedCreator(address caller, address expectedCreator);

    function computeAppKey(
        address creator,
        string calldata appName,
        string calldata appVersion
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(creator, appName, appVersion));
    }

    function registerApp(
        string calldata appName,
        string calldata appVersion,
        string calldata integrity,
        string calldata manifestIntegrity,
        string[] calldata initialSources,
        bytes calldata immutableData,
        bytes calldata mutableData
    ) external returns (bytes32 appKey) {
        if (bytes(appName).length == 0) revert EmptyAppName();
        if (bytes(appVersion).length == 0) revert EmptyAppVersion();
        if (!_isValidSri(integrity)) revert InvalidIntegrity();
        if (!_isValidSri(manifestIntegrity)) revert InvalidManifestIntegrity();
        if (initialSources.length == 0) revert NoSourcesProvided();
        if (initialSources.length > MAX_SOURCES) {
            revert TooManySources(initialSources.length, MAX_SOURCES);
        }

        appKey = computeAppKey(msg.sender, appName, appVersion);
        AppRecord storage record = _apps[appKey];
        if (record.creator != address(0)) revert AppAlreadyRegistered(appKey);

        record.creator = msg.sender;
        record.appName = appName;
        record.appVersion = appVersion;
        record.integrity = integrity;
        record.manifestIntegrity = manifestIntegrity;
        record.immutableData = immutableData;
        record.mutableData = mutableData;
        record.registeredAt = uint64(block.timestamp);

        for (uint256 i = 0; i < initialSources.length; ++i) {
            _appendSourceUnchecked(appKey, record, initialSources[i]);
        }

        emit AppRegistered(
            appKey,
            msg.sender,
            appName,
            appVersion,
            integrity,
            manifestIntegrity,
            initialSources.length
        );
    }

    function appendSources(bytes32 appKey, string[] calldata newSources) external {
        AppRecord storage record = _requireCreator(appKey);
        if (newSources.length == 0) revert NoSourcesProvided();
        uint256 nextTotal = record.sources.length + newSources.length;
        if (nextTotal > MAX_SOURCES) revert TooManySources(nextTotal, MAX_SOURCES);

        for (uint256 i = 0; i < newSources.length; ++i) {
            _appendSourceUnchecked(appKey, record, newSources[i]);
        }

        emit SourcesAppended(appKey, msg.sender, newSources.length, record.sources.length);
    }

    function updateMutableData(bytes32 appKey, bytes calldata newMutableData) external {
        AppRecord storage record = _requireCreator(appKey);
        record.mutableData = newMutableData;
        emit MutableDataUpdated(appKey, msg.sender, keccak256(newMutableData));
    }

    function isRegistered(bytes32 appKey) external view returns (bool) {
        return _apps[appKey].creator != address(0);
    }

    function getApp(
        address creator,
        string calldata appName,
        string calldata appVersion
    ) external view returns (AppRecord memory) {
        bytes32 appKey = computeAppKey(creator, appName, appVersion);
        return getAppByKey(appKey);
    }

    function getAppByKey(bytes32 appKey) public view returns (AppRecord memory) {
        AppRecord storage record = _apps[appKey];
        if (record.creator == address(0)) revert AppNotFound(appKey);
        return record;
    }

    function getSources(bytes32 appKey) external view returns (string[] memory) {
        AppRecord storage record = _apps[appKey];
        if (record.creator == address(0)) revert AppNotFound(appKey);
        return record.sources;
    }

    function _requireCreator(bytes32 appKey) private view returns (AppRecord storage record) {
        record = _apps[appKey];
        if (record.creator == address(0)) revert AppNotFound(appKey);
        if (record.creator != msg.sender) {
            revert UnauthorizedCreator(msg.sender, record.creator);
        }
    }

    function _appendSourceUnchecked(
        bytes32 appKey,
        AppRecord storage record,
        string calldata uri
    ) private {
        bytes memory raw = bytes(uri);
        if (raw.length == 0) revert EmptySource();
        bytes32 sourceHash = keccak256(raw);
        if (_sourceSeen[appKey][sourceHash]) revert DuplicateSource(sourceHash);
        _sourceSeen[appKey][sourceHash] = true;
        record.sources.push(uri);
    }

    /// @dev Requires SRI prefix "sha384-" or "sha256-" followed by a non-trivial base64 digest.
    function _isValidSri(string calldata sri) private pure returns (bool) {
        bytes memory b = bytes(sri);
        // "sha256-" (7 bytes) + 44 base64 chars = 51; "sha384-" (7 bytes) + 64 base64 chars = 71.
        if (b.length < 39) return false;
        bool isSha384 = b[0] == "s" && b[1] == "h" && b[2] == "a" && b[3] == "3" && b[4] == "8" && b[5] == "4"
            && b[6] == "-";
        bool isSha256 = b[0] == "s" && b[1] == "h" && b[2] == "a" && b[3] == "2" && b[4] == "5" && b[5] == "6"
            && b[6] == "-";
        if (!isSha384 && !isSha256) return false;
        for (uint256 i = 7; i < b.length; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "+"
                || c == "/" || c == "=";
            if (!ok) return false;
        }
        return true;
    }
}
