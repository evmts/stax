// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AppEntrypoint} from "../src/AppEntrypoint.sol";
import {Harness} from "./Harness.sol";

contract AppEntrypointTest is Harness {
    AppEntrypoint internal entrypoint;
    address internal alice;
    address internal bob;

    // Exact canonical 71-char SHA-384 (7 + 64 base64 chars, zero '=')
    string internal constant VALID_SRI_384 =
        "sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC";
    // Exact canonical 51-char SHA-256 (7 + 43 base64 chars + '=')
    string internal constant VALID_SRI_256 =
        "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
    // Exact canonical 95-char SHA-512 (7 + 86 base64 chars + '==')
    string internal constant VALID_SRI_512 =
        "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==";
    string internal constant ALT_SRI_384 =
        "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    function setUp() public {
        entrypoint = new AppEntrypoint();
        alice = actor("alice");
        bob = actor("bob");
    }

    function _singleSource(string memory uri) internal pure returns (string[] memory arr) {
        arr = new string[](1);
        arr[0] = uri;
    }

    function _repeatChar(bytes1 ch, uint256 count) internal pure returns (string memory) {
        bytes memory out = new bytes(count);
        for (uint256 i = 0; i < count; ++i) {
            out[i] = ch;
        }
        return string(out);
    }

    function testRegisterAndReadApp() public {
        vm.warp(1_765_000_000);
        string[] memory sources = new string[](2);
        sources[0] = "https://stack.tevm.sh/apps/swap/v1/";
        sources[1] = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            "stax-swap",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            sources,
            bytes("immutable-meta"),
            bytes("mutable-initial")
        );

        ok(entrypoint.isRegistered(key), "should be registered");
        AppEntrypoint.AppRecord memory rec = entrypoint.getApp(alice, "stax-swap", "1.0.0");
        eqAddr(rec.creator, alice, "creator mismatch");
        eqStr(rec.appName, "stax-swap", "appName mismatch");
        eqStr(rec.appVersion, "1.0.0", "appVersion mismatch");
        eqStr(rec.integrity, VALID_SRI_384, "integrity mismatch");
        eqStr(rec.manifestIntegrity, VALID_SRI_256, "manifestIntegrity mismatch");
        eqBytes(rec.immutableData, bytes("immutable-meta"), "immutableData mismatch");
        eqBytes(rec.mutableData, bytes("mutable-initial"), "mutableData mismatch");
        eq(rec.registeredAt, 1_765_000_000, "timestamp mismatch");
        eq(rec.sources.length, 2, "source count mismatch");
    }

    function testRegisterWithCanonicalSha512AndGetSourceAt() public {
        string[] memory sources = new string[](2);
        sources[0] = "https://stack.tevm.sh/apps/sha512/v1/";
        sources[1] = "ipfs://bafybeisha512mirror";

        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            "sha512-app",
            "1.0.0",
            VALID_SRI_512,
            VALID_SRI_512,
            sources,
            bytes("imm"),
            bytes("mut")
        );

        AppEntrypoint.AppRecord memory rec = entrypoint.getAppByKey(key);
        eqStr(rec.integrity, VALID_SRI_512, "sha512 integrity stored");
        eqStr(rec.manifestIntegrity, VALID_SRI_512, "sha512 manifestIntegrity stored");

        // getSourceAt returns exact source by index and reverts cleanly on out-of-bounds or missing app
        eqStr(entrypoint.getSourceAt(key, 0), sources[0], "getSourceAt(0)");
        eqStr(entrypoint.getSourceAt(key, 1), sources[1], "getSourceAt(1)");

        vm.expectRevert(AppEntrypoint.SourceIndexOutOfBounds.selector);
        entrypoint.getSourceAt(key, 2);

        bytes32 missingKey = entrypoint.computeAppKey(alice, "no-such-app", "0.0.1");
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.AppNotFound.selector, missingKey));
        entrypoint.getSourceAt(missingKey, 0);
    }

    function testCannotOverwriteExistingVersion() public {
        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            "wallet",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://stack.tevm.sh/wallet/1.0.0"),
            bytes("v1"),
            bytes("")
        );

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.AppAlreadyRegistered.selector, key));
        entrypoint.registerApp(
            "wallet",
            "1.0.0",
            ALT_SRI_384,
            VALID_SRI_256,
            _singleSource("https://attacker.invalid/wallet"),
            bytes("v1-evil"),
            bytes("")
        );
    }

    function testAppendSourcesAndMutableDataCreatorOnly() public {
        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            "explorer",
            "0.1.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://stack.tevm.sh/explorer/0.1.0"),
            bytes("pinned"),
            bytes("ok")
        );

        // Unauthorized caller cannot append sources
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.UnauthorizedCreator.selector, bob, alice));
        entrypoint.appendSources(key, _singleSource("ipfs://mirror"));

        // Unauthorized caller cannot update mutableData
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.UnauthorizedCreator.selector, bob, alice));
        entrypoint.updateMutableData(key, bytes("pwned"));

        // Creator can append mirror sources and update mutableData without mutating integrity
        vm.prank(alice);
        entrypoint.appendSources(key, _singleSource("ar://tx-mirror-1"));
        vm.prank(alice);
        entrypoint.updateMutableData(key, bytes("upgrade-available:0.2.0"));

        AppEntrypoint.AppRecord memory rec = entrypoint.getAppByKey(key);
        eq(rec.sources.length, 2, "sources should be append-only");
        eqStr(rec.sources[0], "https://stack.tevm.sh/explorer/0.1.0", "first source preserved");
        eqStr(rec.sources[1], "ar://tx-mirror-1", "second source appended");
        eqStr(entrypoint.getSourceAt(key, 1), "ar://tx-mirror-1", "getSourceAt sees appended source");
        eqStr(rec.integrity, VALID_SRI_384, "integrity remains immutable");
        eqBytes(rec.immutableData, bytes("pinned"), "immutableData remains immutable");
        eqBytes(rec.mutableData, bytes("upgrade-available:0.2.0"), "mutableData updated");
    }

    function testRejectsInvalidSriMisplacedPaddingAndDuplicateSources() public {
        // Unsupported prefix
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad",
            "1.0.0",
            "md5-notallowed",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha256 missing trailing '=' (51 chars, char 43 != '=')
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad256-nopad",
            "1.0.0",
            "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFUA",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha256 misplaced '=' inside payload chars 0..42
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad256-midpad",
            "1.0.0",
            "sha256-47DEQpj8HBSa+/TImW=5JCeuQeRkm5NMpJWZG3hSuFU=",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha256 wrong length (50 chars)
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad256-len",
            "1.0.0",
            "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuF=",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha384 with '=' padding (must have ZERO '=')
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad384-pad",
            "1.0.0",
            "sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8w=",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha384 with misplaced '=' in middle
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad384-midpad",
            "1.0.0",
            "sha384-oqVuAfXRKap7fdgcCY5uykM6=R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha512 with only single trailing '=' instead of '=='
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad512-singlepad",
            "1.0.0",
            "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPgA=",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha512 with misplaced '=' inside chars 0..85
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
        entrypoint.registerApp(
            "bad512-midpad",
            "1.0.0",
            "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg=SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==",
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // sha512 invalid manifestIntegrity checked too
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.InvalidManifestIntegrity.selector);
        entrypoint.registerApp(
            "bad-manifest-sri",
            "1.0.0",
            VALID_SRI_512,
            "sha512-short==",
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // Duplicate source rejected
        string[] memory dup = new string[](2);
        dup[0] = "https://mirror.example/a";
        dup[1] = "https://mirror.example/a";
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.DuplicateSource.selector, keccak256(bytes(dup[0]))));
        entrypoint.registerApp("dup", "1.0.0", VALID_SRI_384, VALID_SRI_256, dup, bytes(""), bytes(""));
    }

    /// @dev Only 16 final characters are canonical for SHA-256, and only 4 for SHA-512.
    function testRejectsNonCanonicalSriTrailingBits() public {
        _checkFinalSriCharacters(VALID_SRI_256, 49, 4, "sha256-final");
        _checkFinalSriCharacters(VALID_SRI_512, 92, 16, "sha512-final");
    }

    function _checkFinalSriCharacters(string memory base, uint256 pos, uint256 step, string memory appName) internal {
        bytes memory alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for (uint256 i = 0; i < 64; ++i) {
            bytes memory raw = bytes(string.concat(base));
            raw[pos] = alphabet[i];
            vm.prank(alice);
            if (i % step != 0) vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
            entrypoint.registerApp(
                appName,
                string(abi.encodePacked(alphabet[i])),
                string(raw),
                VALID_SRI_384,
                _singleSource("https://example.com"),
                bytes(""),
                bytes("")
            );
        }
        eq(entrypoint.releaseCount(alice, appName), 64 / step, "only canonical final characters accepted");
    }

    function testFieldTooLargeCapsEnforced() public {
        string memory maxName = _repeatChar("a", entrypoint.MAX_NAME_BYTES());
        string memory overName = _repeatChar("a", entrypoint.MAX_NAME_BYTES() + 1);
        string memory maxVersion = _repeatChar("1", entrypoint.MAX_VERSION_BYTES());
        string memory overVersion = _repeatChar("1", entrypoint.MAX_VERSION_BYTES() + 1);
        string memory maxSource = _repeatChar("s", entrypoint.MAX_SOURCE_BYTES());
        string memory overSource = _repeatChar("s", entrypoint.MAX_SOURCE_BYTES() + 1);
        bytes memory maxData = new bytes(entrypoint.MAX_DATA_BYTES());
        bytes memory overData = new bytes(entrypoint.MAX_DATA_BYTES() + 1);

        // appName > MAX_NAME_BYTES reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.registerApp(
            overName,
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // appVersion > MAX_VERSION_BYTES reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.registerApp(
            "ok-name",
            overVersion,
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            bytes("")
        );

        // source > MAX_SOURCE_BYTES reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.registerApp(
            "ok-name",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource(overSource),
            bytes(""),
            bytes("")
        );

        // immutableData > MAX_DATA_BYTES reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.registerApp(
            "ok-name",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://example.com"),
            overData,
            bytes("")
        );

        // mutableData > MAX_DATA_BYTES reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.registerApp(
            "ok-name",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://example.com"),
            bytes(""),
            overData
        );

        // Exact boundary sizes all succeed cleanly
        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            maxName,
            maxVersion,
            VALID_SRI_512,
            VALID_SRI_384,
            _singleSource(maxSource),
            maxData,
            maxData
        );
        ok(entrypoint.isRegistered(key), "exact boundary field sizes accepted");

        // appendSources with oversized URI reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.appendSources(key, _singleSource(overSource));

        // updateMutableData with oversized payload reverts FieldTooLarge()
        vm.prank(alice);
        vm.expectRevert(AppEntrypoint.FieldTooLarge.selector);
        entrypoint.updateMutableData(key, overData);
    }

    function testFuzz_ImmutabilityAndCreatorIsolation(
        address creator,
        address outsider,
        string memory appName,
        string memory appVersion,
        bytes memory immutableData,
        bytes memory mutableInitial,
        bytes memory mutableNext
    ) public {
        vm.assume(creator != address(0));
        vm.assume(outsider != creator);
        vm.assume(bytes(appName).length > 0 && bytes(appName).length <= 64);
        vm.assume(bytes(appVersion).length > 0 && bytes(appVersion).length <= 32);
        vm.assume(immutableData.length <= entrypoint.MAX_DATA_BYTES());
        vm.assume(mutableInitial.length <= entrypoint.MAX_DATA_BYTES());
        vm.assume(mutableNext.length <= entrypoint.MAX_DATA_BYTES());

        vm.prank(creator);
        bytes32 key = entrypoint.registerApp(
            appName,
            appVersion,
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://stack.tevm.sh/mirror"),
            immutableData,
            mutableInitial
        );

        // Outsider can never update mutableData or append sources
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.UnauthorizedCreator.selector, outsider, creator));
        entrypoint.updateMutableData(key, mutableNext);

        // Creator updating mutableData never mutates integrity, manifestIntegrity, or immutableData
        vm.prank(creator);
        entrypoint.updateMutableData(key, mutableNext);

        AppEntrypoint.AppRecord memory rec = entrypoint.getAppByKey(key);
        eqStr(rec.integrity, VALID_SRI_384, "fuzz: integrity mutated");
        eqStr(rec.manifestIntegrity, VALID_SRI_256, "fuzz: manifestIntegrity mutated");
        eqBytes(rec.immutableData, immutableData, "fuzz: immutableData mutated");
        eqBytes(rec.mutableData, mutableNext, "fuzz: mutableData not updated");

        // Re-registering same (creator, appName, appVersion) always reverts
        vm.prank(creator);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.AppAlreadyRegistered.selector, key));
        entrypoint.registerApp(
            appName,
            appVersion,
            ALT_SRI_384,
            VALID_SRI_256,
            _singleSource("ipfs://other"),
            bytes("override"),
            bytes("")
        );
    }

    function testEnumerableReleaseHistoryAndMissingVersionRevert() public {
        eq(entrypoint.releaseCount(alice, "stax-dex"), 0, "initial releaseCount is zero");

        // updateMutableData on non-existent version MUST revert with AppNotFound
        bytes32 missingKey = entrypoint.computeAppKey(alice, "stax-dex", "9.9.9");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.AppNotFound.selector, missingKey));
        entrypoint.updateMutableData(missingKey, bytes("advisory"));

        // Register 2 monotonic releases for (alice, "stax-dex") and check indexed events + enumeration
        bytes32 nameKey = entrypoint.computeAppNameKey(alice, "stax-dex");
        bytes32 k0Expected = entrypoint.computeAppKey(alice, "stax-dex", "1.0.0");

        vm.expectEmit(true, true, true, true);
        emit AppEntrypoint.AppRegistered(
            k0Expected,
            alice,
            nameKey,
            0,
            "stax-dex",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            1
        );
        vm.prank(alice);
        bytes32 k0 = entrypoint.registerApp(
            "stax-dex",
            "1.0.0",
            VALID_SRI_384,
            VALID_SRI_256,
            _singleSource("https://stack.tevm.sh/dex/1.0.0"),
            bytes("v1"),
            bytes("ok")
        );

        vm.prank(alice);
        bytes32 k1 = entrypoint.registerApp(
            "stax-dex",
            "1.1.0",
            ALT_SRI_384,
            VALID_SRI_512,
            _singleSource("https://stack.tevm.sh/dex/1.1.0"),
            bytes("v1.1"),
            bytes("ok")
        );

        eq(entrypoint.releaseCount(alice, "stax-dex"), 2, "releaseCount monotonically increments");
        eq(uint256(entrypoint.getReleaseKeyAt(alice, "stax-dex", 0)), uint256(k0), "release key 0");
        eq(uint256(entrypoint.getReleaseKeyAt(alice, "stax-dex", 1)), uint256(k1), "release key 1");

        AppEntrypoint.AppRecord memory r0 = entrypoint.getReleaseAt(alice, "stax-dex", 0);
        AppEntrypoint.AppRecord memory r1 = entrypoint.getReleaseAt(alice, "stax-dex", 1);
        eqStr(r0.appVersion, "1.0.0", "release 0 version");
        eqStr(r0.integrity, VALID_SRI_384, "release 0 integrity");
        eqStr(r1.appVersion, "1.1.0", "release 1 version");
        eqStr(r1.integrity, ALT_SRI_384, "release 1 integrity");

        // Out-of-bounds index reverts
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.ReleaseIndexOutOfBounds.selector, nameKey, 2, 2));
        entrypoint.getReleaseAt(alice, "stax-dex", 2);

        // MutableDataUpdated indexed event emitted
        bytes memory advisory = bytes("upgrade:1.1.0");
        vm.expectEmit(true, true, true, true);
        emit AppEntrypoint.MutableDataUpdated(k0, alice, keccak256(advisory));
        vm.prank(alice);
        entrypoint.updateMutableData(k0, advisory);
    }

    function _isValidBase64Byte(bytes1 c) internal pure returns (bool) {
        return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "+" || c == "/";
    }

    function testFuzz_RejectsMalformedSriFormats(
        uint8 algoSelector,
        uint8 mutateKind,
        uint16 posSeed,
        uint8 badByteRaw
    ) public {
        string memory baseSri;
        uint256 dataEnd;
        uint256 modAlgo = uint256(algoSelector) % 3;
        if (modAlgo == 0) {
            baseSri = VALID_SRI_256;
            dataEnd = 50;
        } else if (modAlgo == 1) {
            baseSri = VALID_SRI_384;
            dataEnd = 71;
        } else {
            baseSri = VALID_SRI_512;
            dataEnd = 93;
        }

        bytes memory raw = bytes(baseSri);
        bytes memory mutated;
        uint256 kind = uint256(mutateKind) % 4;

        if (kind == 0 || kind == 3) {
            // Copy into an independent buffer before mutating so baseSri stays intact for kind == 3
            mutated = new bytes(raw.length);
            for (uint256 i = 0; i < raw.length; ++i) {
                mutated[i] = raw[i];
            }
            uint256 pos = 7 + (uint256(posSeed) % (dataEnd - 7));
            bytes1 candidate = bytes1(badByteRaw);
            if (_isValidBase64Byte(candidate)) {
                candidate = bytes1("=");
            }
            mutated[pos] = candidate;
        } else if (kind == 1) {
            // Wrong length: either truncate by 1..10 bytes or extend by 1 byte
            if (badByteRaw % 2 == 0) {
                uint256 drop = 1 + (uint256(posSeed) % 10);
                mutated = new bytes(raw.length - drop);
                for (uint256 i = 0; i < mutated.length; ++i) {
                    mutated[i] = raw[i];
                }
            } else {
                mutated = new bytes(raw.length + 1);
                for (uint256 i = 0; i < raw.length; ++i) {
                    mutated[i] = raw[i];
                }
                mutated[raw.length] = bytes1("A");
            }
        } else {
            // Corrupt required trailing padding or inject illegal padding for sha384
            mutated = new bytes(raw.length);
            for (uint256 i = 0; i < raw.length; ++i) {
                mutated[i] = raw[i];
            }
            if (modAlgo == 0) {
                mutated[50] = bytes1("A");
            } else if (modAlgo == 1) {
                mutated[70] = bytes1("=");
            } else {
                uint256 padPos = (badByteRaw % 2 == 0) ? 93 : 94;
                mutated[padPos] = bytes1("A");
            }
        }

        vm.prank(alice);
        if (kind == 3) {
            vm.expectRevert(AppEntrypoint.InvalidManifestIntegrity.selector);
            entrypoint.registerApp(
                "fuzz-sri",
                "1.0.0",
                baseSri,
                string(mutated),
                _singleSource("https://stack.tevm.sh/fuzz-sri"),
                bytes(""),
                bytes("")
            );
        } else {
            vm.expectRevert(AppEntrypoint.InvalidIntegrity.selector);
            entrypoint.registerApp(
                "fuzz-sri",
                "1.0.0",
                string(mutated),
                baseSri,
                _singleSource("https://stack.tevm.sh/fuzz-sri"),
                bytes(""),
                bytes("")
            );
        }
    }

    function testGetSourcesReturnsMirrorsInOrderAndRevertsForUnknownKey() public {
        string[] memory sources = new string[](2);
        sources[0] = "https://stack.tevm.sh/apps/swap/v1/";
        sources[1] = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

        vm.prank(alice);
        bytes32 key = entrypoint.registerApp(
            "stax-swap", "1.0.0", VALID_SRI_384, VALID_SRI_256, sources, bytes("immutable-meta"), bytes("")
        );

        string[] memory got = entrypoint.getSources(key);
        eq(got.length, 2, "getSources length");
        eqStr(got[0], sources[0], "getSources[0]");
        eqStr(got[1], sources[1], "getSources[1]");
        eqStr(entrypoint.getSourceAt(key, 1), got[1], "getSources agrees with getSourceAt");

        vm.prank(alice);
        entrypoint.appendSources(key, _singleSource("https://mirror.example/swap/"));
        got = entrypoint.getSources(key);
        eq(got.length, 3, "getSources length after append");
        eqStr(got[2], "https://mirror.example/swap/", "appended source is last");

        // An unregistered key must hard-fail. An empty list would read as "nothing to fetch".
        bytes32 unknownKey = keccak256("no-such-app");
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.AppNotFound.selector, unknownKey));
        entrypoint.getSources(unknownKey);
    }
}
