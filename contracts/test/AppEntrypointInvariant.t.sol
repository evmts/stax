// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AppEntrypoint} from "../src/AppEntrypoint.sol";
import {Harness, InvariantHarness} from "./Harness.sol";

/// @notice Stateful Foundry invariant handler for AppEntrypoint proving:
///         1. Registered integrity, manifestIntegrity, and immutableData NEVER mutate.
///         2. sources.length is strictly monotonically non-decreasing (and <= MAX_SOURCES) and getSourceAt matches.
///         3. Per-(creator, appName) releaseCount and getReleaseAt are monotonically enumerable.
///         4. Non-creators NEVER mutate another creator's app, and missing versions always revert.
contract AppEntrypointHandler is Harness {
    struct GhostApp {
        bytes32 appKey;
        address creator;
        string appName;
        string appVersion;
        string integrity;
        string manifestIntegrity;
        bytes immutableData;
        uint256 initialSources;
        uint256 expectedSources;
        bytes32 expectedMutableHash;
    }

    struct CreatorAppPair {
        address creator;
        string appName;
        bytes32 nameKey;
    }

    AppEntrypoint public immutable entrypoint;

    address[] public creators;
    string[] public appNames;
    string[] public validSris;

    bytes32[] public registeredKeys;
    mapping(bytes32 => GhostApp) private _ghostApps;
    mapping(bytes32 => uint256) private _nextVersionSeq;
    mapping(bytes32 => uint256) private _sourceSeq;
    mapping(bytes32 => bytes32[]) private _ghostReleases;
    mapping(bytes32 => bool) private _pairTracked;
    CreatorAppPair[] private _trackedPairs;

    uint256 public ghostBlockedImpersonations;
    uint256 public ghostImpersonationSucceeded;
    uint256 public ghostMissingVersionUpdateSucceeded;
    uint256 public ghostDuplicateRegisterSucceeded;

    constructor(AppEntrypoint _entrypoint) {
        entrypoint = _entrypoint;

        creators.push(actor("app-creator-alice"));
        creators.push(actor("app-creator-bob"));
        creators.push(actor("app-creator-carol"));
        creators.push(actor("app-creator-dave"));

        appNames.push("stax-swap");
        appNames.push("stax-wallet");
        appNames.push("stax-explorer");
        appNames.push("stax-vault");

        // Exact canonical 71-char SHA-384, 51-char SHA-256, and 95-char SHA-512 base64 SRIs
        validSris.push("sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC");
        validSris.push("sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        validSris.push("sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=");
        validSris.push("sha256-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=");
        validSris.push(
            "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=="
        );
    }

    function registeredCount() external view returns (uint256) {
        return registeredKeys.length;
    }

    function trackedPairCount() external view returns (uint256) {
        return _trackedPairs.length;
    }

    function getGhostApp(bytes32 appKey) external view returns (GhostApp memory) {
        return _ghostApps[appKey];
    }

    function getTrackedPair(uint256 index) external view returns (CreatorAppPair memory) {
        return _trackedPairs[index];
    }

    function getGhostReleases(bytes32 nameKey) external view returns (bytes32[] memory) {
        return _ghostReleases[nameKey];
    }

    function registerApp(
        uint256 creatorSeed,
        uint256 nameSeed,
        uint256 sriSeed,
        bytes calldata immutableDataRaw,
        bytes calldata mutableDataRaw
    ) external {
        uint256 maxData = entrypoint.MAX_DATA_BYTES();
        bytes calldata immutableData = immutableDataRaw.length > maxData ? immutableDataRaw[:maxData] : immutableDataRaw;
        bytes calldata mutableData = mutableDataRaw.length > maxData ? mutableDataRaw[:maxData] : mutableDataRaw;

        address creator = creators[creatorSeed % creators.length];
        string memory appName = appNames[nameSeed % appNames.length];
        bytes32 nameKey = entrypoint.computeAppNameKey(creator, appName);

        uint256 seq = ++_nextVersionSeq[nameKey];
        string memory appVersion = string.concat("1.0.", _toString(seq));
        uint256 sriIdx = sriSeed % validSris.length;
        string memory integrity = validSris[sriIdx];
        string memory manifestIntegrity = validSris[(sriIdx + 1) % validSris.length];

        string[] memory initialSources = new string[](1);
        initialSources[0] = string.concat("https://stack.tevm.sh/", appName, "/", appVersion);

        vm.prank(creator);
        bytes32 appKey = entrypoint.registerApp(
            appName,
            appVersion,
            integrity,
            manifestIntegrity,
            initialSources,
            immutableData,
            mutableData
        );

        registeredKeys.push(appKey);
        _ghostApps[appKey] = GhostApp({
            appKey: appKey,
            creator: creator,
            appName: appName,
            appVersion: appVersion,
            integrity: integrity,
            manifestIntegrity: manifestIntegrity,
            immutableData: immutableData,
            initialSources: 1,
            expectedSources: 1,
            expectedMutableHash: keccak256(mutableData)
        });

        if (!_pairTracked[nameKey]) {
            _pairTracked[nameKey] = true;
            _trackedPairs.push(CreatorAppPair({creator: creator, appName: appName, nameKey: nameKey}));
        }
        _ghostReleases[nameKey].push(appKey);
    }

    function appendSources(uint256 appSeed, uint8 countRaw) external {
        uint256 len = registeredKeys.length;
        if (len == 0) return;

        bytes32 appKey = registeredKeys[appSeed % len];
        GhostApp storage g = _ghostApps[appKey];
        uint256 maxSources = entrypoint.MAX_SOURCES();
        if (g.expectedSources >= maxSources) return;

        uint256 remaining = maxSources - g.expectedSources;
        uint256 toAdd = (uint256(countRaw) % 3) + 1;
        if (toAdd > remaining) toAdd = remaining;

        string[] memory batch = new string[](toAdd);
        for (uint256 i = 0; i < toAdd; ++i) {
            uint256 s = ++_sourceSeq[appKey];
            batch[i] = string.concat("ipfs://mirror-", _toString(s));
        }

        vm.prank(g.creator);
        entrypoint.appendSources(appKey, batch);
        g.expectedSources += toAdd;
    }

    function updateMutableData(uint256 appSeed, bytes calldata newMutableDataRaw) external {
        uint256 len = registeredKeys.length;
        if (len == 0) return;

        uint256 maxData = entrypoint.MAX_DATA_BYTES();
        bytes calldata newMutableData =
            newMutableDataRaw.length > maxData ? newMutableDataRaw[:maxData] : newMutableDataRaw;

        bytes32 appKey = registeredKeys[appSeed % len];
        GhostApp storage g = _ghostApps[appKey];

        vm.prank(g.creator);
        entrypoint.updateMutableData(appKey, newMutableData);
        g.expectedMutableHash = keccak256(newMutableData);
    }

    function attemptImpersonation(
        uint256 appSeed,
        uint256 attackerSeed,
        uint8 modeRaw,
        bytes calldata maliciousDataRaw
    ) external {
        uint256 maxData = entrypoint.MAX_DATA_BYTES();
        bytes calldata maliciousData =
            maliciousDataRaw.length > maxData ? maliciousDataRaw[:maxData] : maliciousDataRaw;

        uint256 mode = modeRaw % 4;
        if (mode == 3) {
            // Attempting updateMutableData on a non-existent appKey MUST revert
            address caller = creators[attackerSeed % creators.length];
            bytes32 missingKey = keccak256(abi.encode("non-existent-app", appSeed, attackerSeed));
            if (!entrypoint.isRegistered(missingKey)) {
                vm.prank(caller);
                try entrypoint.updateMutableData(missingKey, maliciousData) {
                    ghostMissingVersionUpdateSucceeded += 1;
                } catch {
                    ghostBlockedImpersonations += 1;
                }
            }
            return;
        }

        uint256 len = registeredKeys.length;
        if (len == 0) return;

        bytes32 appKey = registeredKeys[appSeed % len];
        GhostApp storage g = _ghostApps[appKey];

        uint256 attackerIdx = attackerSeed % creators.length;
        address attacker = creators[attackerIdx];
        if (attacker == g.creator) {
            attacker = creators[(attackerIdx + 1) % creators.length];
        }

        if (mode == 0) {
            string[] memory evilSources = new string[](1);
            evilSources[0] = "https://attacker.invalid/hijack";
            vm.prank(attacker);
            try entrypoint.appendSources(appKey, evilSources) {
                ghostImpersonationSucceeded += 1;
            } catch {
                ghostBlockedImpersonations += 1;
            }
        } else if (mode == 1) {
            vm.prank(attacker);
            try entrypoint.updateMutableData(appKey, maliciousData) {
                ghostImpersonationSucceeded += 1;
            } catch {
                ghostBlockedImpersonations += 1;
            }
        } else {
            // Re-registering an existing (creator, appName, appVersion) with altered integrity MUST revert
            string[] memory evilSources = new string[](1);
            evilSources[0] = "https://attacker.invalid/re-register";
            vm.prank(g.creator);
            try entrypoint.registerApp(
                g.appName,
                g.appVersion,
                validSris[1],
                validSris[2],
                evilSources,
                bytes("overwritten"),
                maliciousData
            ) {
                ghostDuplicateRegisterSucceeded += 1;
            } catch {
                ghostBlockedImpersonations += 1;
            }
        }
    }

    function _toString(uint256 value) private pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}

/// @notice Stateful invariant campaign for AppEntrypoint (runs=128, depth=64 -> 8,192+ calls per invariant).
contract AppEntrypointInvariantTest is InvariantHarness {
    AppEntrypoint internal entrypoint;
    AppEntrypointHandler internal handler;

    function setUp() public {
        vm.warp(1_765_000_000);
        entrypoint = new AppEntrypoint();
        handler = new AppEntrypointHandler(entrypoint);

        bytes4[] memory selectors = new bytes4[](4);
        selectors[0] = AppEntrypointHandler.registerApp.selector;
        selectors[1] = AppEntrypointHandler.appendSources.selector;
        selectors[2] = AppEntrypointHandler.updateMutableData.selector;
        selectors[3] = AppEntrypointHandler.attemptImpersonation.selector;

        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_immutabilityAndMonotonicSources() public view {
        uint256 len = handler.registeredCount();
        uint256 maxSources = entrypoint.MAX_SOURCES();

        for (uint256 i = 0; i < len; ++i) {
            bytes32 key = handler.registeredKeys(i);
            AppEntrypointHandler.GhostApp memory g = handler.getGhostApp(key);
            ok(entrypoint.isRegistered(key), "registered app disappeared");

            AppEntrypoint.AppRecord memory rec = entrypoint.getAppByKey(key);
            eqAddr(rec.creator, g.creator, "creator mutated");
            eqStr(rec.appName, g.appName, "appName mutated");
            eqStr(rec.appVersion, g.appVersion, "appVersion mutated");
            eqStr(rec.integrity, g.integrity, "integrity mutated after registration");
            eqStr(rec.manifestIntegrity, g.manifestIntegrity, "manifestIntegrity mutated after registration");
            eqBytes(rec.immutableData, g.immutableData, "immutableData mutated after registration");

            ok(rec.sources.length >= g.initialSources, "sources shrank below initial count");
            eq(rec.sources.length, g.expectedSources, "sources count diverged from monotonic ghost");
            ok(rec.sources.length <= maxSources, "sources exceeded MAX_SOURCES");
            eqStr(entrypoint.getSourceAt(key, 0), rec.sources[0], "getSourceAt(0) mismatch");
            eqStr(
                entrypoint.getSourceAt(key, rec.sources.length - 1),
                rec.sources[rec.sources.length - 1],
                "getSourceAt(last) mismatch"
            );
            eq(uint256(keccak256(rec.mutableData)), uint256(g.expectedMutableHash), "unauthorized mutableData change");
        }
    }

    function invariant_enumerableReleaseHistoryMonotonic() public view {
        uint256 pairLen = handler.trackedPairCount();
        for (uint256 i = 0; i < pairLen; ++i) {
            AppEntrypointHandler.CreatorAppPair memory pair = handler.getTrackedPair(i);
            bytes32[] memory expectedReleases = handler.getGhostReleases(pair.nameKey);
            uint256 count = entrypoint.releaseCount(pair.creator, pair.appName);
            eq(count, expectedReleases.length, "releaseCount mismatch with ghost history");

            for (uint256 j = 0; j < count; ++j) {
                bytes32 keyAt = entrypoint.getReleaseKeyAt(pair.creator, pair.appName, j);
                eq(uint256(keyAt), uint256(expectedReleases[j]), "releaseKeyAt order mismatch");

                AppEntrypoint.AppRecord memory recAt = entrypoint.getReleaseAt(pair.creator, pair.appName, j);
                AppEntrypointHandler.GhostApp memory g = handler.getGhostApp(keyAt);
                eqStr(recAt.integrity, g.integrity, "getReleaseAt integrity mismatch");
                eqStr(recAt.appVersion, g.appVersion, "getReleaseAt version mismatch");
            }
        }
    }

    function invariant_nonCreatorNeverModifiesApp() public view {
        eq(handler.ghostImpersonationSucceeded(), 0, "attacker modified another creator's app");
        eq(handler.ghostMissingVersionUpdateSucceeded(), 0, "updateMutableData succeeded on missing version");
        eq(handler.ghostDuplicateRegisterSucceeded(), 0, "duplicate registration overwrote existing version");
    }
}
