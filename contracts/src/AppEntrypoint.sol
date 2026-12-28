// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title AppEntrypoint
/// @notice Base on-chain immutable application registry for Stax.
///         Pins an immutable canonical W3C SRI integrity digest (`sha256-`, `sha384-`, or `sha512-`)
///         and manifest digest per `(creator, appName, appVersion)`,
///         maintains monotonic enumerable release history per `(creator, appName)`,
///         with bounded append-only mirror sources and creator-controlled `mutableData` for non-breaking advisories.
contract AppEntrypoint {
    uint256 public constant MAX_SOURCES = 64;
    uint256 public constant MAX_NAME_BYTES = 128;
    uint256 public constant MAX_VERSION_BYTES = 64;
    uint256 public constant MAX_SOURCE_BYTES = 512;
    uint256 public constant MAX_DATA_BYTES = 16384;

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
    mapping(bytes32 => bytes32[]) private _releases;

    event AppRegistered(
        bytes32 indexed appKey,
        address indexed creator,
        bytes32 indexed nameKey,
        uint256 releaseIndex,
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
        bytes32 indexed dataHash
    );

    error EmptyAppName();
    error EmptyAppVersion();
    error FieldTooLarge();
    error InvalidIntegrity();
    error InvalidManifestIntegrity();
    error NoSourcesProvided();
    error EmptySource();
    error DuplicateSource(bytes32 sourceHash);
    error TooManySources(uint256 total, uint256 maxAllowed);
    error AppAlreadyRegistered(bytes32 appKey);
    error AppNotFound(bytes32 appKey);
    error UnauthorizedCreator(address caller, address expectedCreator);
    error ReleaseIndexOutOfBounds(bytes32 nameKey, uint256 index, uint256 length);
    error SourceIndexOutOfBounds();

    function computeAppKey(
        address creator,
        string calldata appName,
        string calldata appVersion
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(creator, appName, appVersion));
    }

    function computeAppNameKey(
        address creator,
        string calldata appName
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(creator, appName));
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
        if (bytes(appName).length > MAX_NAME_BYTES) revert FieldTooLarge();
        if (bytes(appVersion).length == 0) revert EmptyAppVersion();
        if (bytes(appVersion).length > MAX_VERSION_BYTES) revert FieldTooLarge();
        if (immutableData.length > MAX_DATA_BYTES) revert FieldTooLarge();
        if (mutableData.length > MAX_DATA_BYTES) revert FieldTooLarge();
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

        bytes32 nameKey = computeAppNameKey(msg.sender, appName);
        uint256 releaseIndex = _releases[nameKey].length;
        _releases[nameKey].push(appKey);

        emit AppRegistered(
            appKey,
            msg.sender,
            nameKey,
            releaseIndex,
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
        if (newMutableData.length > MAX_DATA_BYTES) revert FieldTooLarge();
        record.mutableData = newMutableData;
        emit MutableDataUpdated(appKey, msg.sender, keccak256(newMutableData));
    }

    function isRegistered(bytes32 appKey) external view returns (bool) {
        return _apps[appKey].creator != address(0);
    }

    function releaseCount(address creator, string calldata appName) external view returns (uint256) {
        return _releases[computeAppNameKey(creator, appName)].length;
    }

    function getReleaseKeyAt(
        address creator,
        string calldata appName,
        uint256 index
    ) public view returns (bytes32) {
        bytes32 nameKey = computeAppNameKey(creator, appName);
        bytes32[] storage list = _releases[nameKey];
        if (index >= list.length) revert ReleaseIndexOutOfBounds(nameKey, index, list.length);
        return list[index];
    }

    function getReleaseAt(
        address creator,
        string calldata appName,
        uint256 index
    ) external view returns (AppRecord memory) {
        return getAppByKey(getReleaseKeyAt(creator, appName, index));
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

    function getSourceAt(bytes32 key, uint256 index) external view returns (string memory) {
        AppRecord storage record = _apps[key];
        if (record.creator == address(0)) revert AppNotFound(key);
        if (index >= record.sources.length) revert SourceIndexOutOfBounds();
        return record.sources[index];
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
        if (raw.length > MAX_SOURCE_BYTES) revert FieldTooLarge();
        bytes32 sourceHash = keccak256(raw);
        if (_sourceSeen[appKey][sourceHash]) revert DuplicateSource(sourceHash);
        _sourceSeen[appKey][sourceHash] = true;
        record.sources.push(uri);
    }

    /// @dev Enforces exact canonical base64 SRI formats for all three `@stax/integrity` algorithms:
    ///      - `sha256-`: exact length 51 (`7 + 44`), payload chars 0..42 base64 alphabet (no `=`), char 43 must be `=`.
    ///      - `sha384-`: exact length 71 (`7 + 64`), payload chars 0..63 base64 alphabet, zero `=` padding.
    ///      - `sha512-`: exact length 95 (`7 + 88`), payload chars 0..85 base64 alphabet (no `=`), chars 86..87 must be `==`.
    ///      The unused low bits of the last data character must be zero (2 bits for `sha256-`, 4 bits for `sha512-`),
    ///      so each digest has exactly one accepted spelling.
    function _isValidSri(string calldata sri) private pure returns (bool) {
        bytes memory b = bytes(sri);
        uint256 len = b.length;

        uint256 dataEnd;
        if (len == 51) {
            if (
                b[0] != "s" || b[1] != "h" || b[2] != "a" || b[3] != "2" || b[4] != "5" || b[5] != "6" || b[6] != "-"
            ) {
                return false;
            }
            if (b[50] != "=") return false;
            dataEnd = 50;
        } else if (len == 71) {
            if (
                b[0] != "s" || b[1] != "h" || b[2] != "a" || b[3] != "3" || b[4] != "8" || b[5] != "4" || b[6] != "-"
            ) {
                return false;
            }
            dataEnd = 71;
        } else if (len == 95) {
            if (
                b[0] != "s" || b[1] != "h" || b[2] != "a" || b[3] != "5" || b[4] != "1" || b[5] != "2" || b[6] != "-"
            ) {
                return false;
            }
            if (b[93] != "=" || b[94] != "=") return false;
            dataEnd = 93;
        } else {
            return false;
        }

        for (uint256 i = 7; i < dataEnd; ++i) {
            if (!_isBase64Char(b[i])) return false;
        }
        // The loop has checked the alphabet, so the last data character can be decoded.
        if (len == 51) return _base64Value(b[49]) % 4 == 0;
        if (len == 95) return _base64Value(b[92]) % 16 == 0;
        return true;
    }

    function _isBase64Char(bytes1 c) private pure returns (bool) {
        return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "+" || c == "/";
    }

    /// @dev Six-bit value of `c`, which must already satisfy `_isBase64Char`.
    function _base64Value(bytes1 c) private pure returns (uint8) {
        if (c >= "A" && c <= "Z") return uint8(c) - 65;
        if (c >= "a" && c <= "z") return uint8(c) - 71;
        if (c >= "0" && c <= "9") return uint8(c) + 4;
        return c == "+" ? 62 : 63;
    }
}
