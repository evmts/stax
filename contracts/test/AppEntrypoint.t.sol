// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AppEntrypoint} from "../src/AppEntrypoint.sol";
import {Harness} from "./Harness.sol";

contract AppEntrypointTest is Harness {
    AppEntrypoint internal entrypoint;
    address internal alice;
    address internal bob;

    string internal constant VALID_SRI_384 =
        "sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC";
    string internal constant VALID_SRI_256 =
        "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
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
        eqStr(rec.integrity, VALID_SRI_384, "integrity remains immutable");
        eqBytes(rec.immutableData, bytes("pinned"), "immutableData remains immutable");
        eqBytes(rec.mutableData, bytes("upgrade-available:0.2.0"), "mutableData updated");
    }

    function testRejectsInvalidSriAndDuplicateSources() public {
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

        string[] memory dup = new string[](2);
        dup[0] = "https://mirror.example/a";
        dup[1] = "https://mirror.example/a";
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AppEntrypoint.DuplicateSource.selector, keccak256(bytes(dup[0]))));
        entrypoint.registerApp("dup", "1.0.0", VALID_SRI_384, VALID_SRI_256, dup, bytes(""), bytes(""));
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
}
