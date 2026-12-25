#!/usr/bin/env python3
"""Stax fail-closed SMT-LIB2 verification suite.

Every theorem lives in a hand-written, human-readable file under
`verify/smt/proofs/`. A theorem file asserts its hypotheses, then the marker
line `; --- negated claim ---`, then the NEGATION of its claim, so the
expected Z3 answer is `unsat`: no counterexample exists.

For every theorem the suite also solves the text BEFORE the marker (the
hypotheses alone). That vacuity query must answer `sat`. Contradictory
hypotheses would make any claim vacuously `unsat`, so a non-`sat` vacuity
answer fails the suite.

Replay any proof by hand:

    z3 verify/smt/proofs/vault_open_reservation_conservation.smt2

Model drift guard: each theorem models specific production functions. The
exact source text of every modeled function (declaration through its closing
brace) is hashed and compared with `verify/smt/model_pins.json`. The SHA-256
of every proof file is pinned in the same file. A changed function or a
changed proof fails the suite until a human re-reviews the model and runs
`--update-pins`. A missing pin file also fails. Only `--update-pins` writes it.

Fail-closed rules: a missing `z3`, a solver timeout, an `unknown` answer, an
unregistered `.smt2` file, a registered proof missing on disk, a missing
marker, or more than one `(check-sat)` all fail the run.

Usage:

    python3 verify/smt/run_smt_suite.py              # pins + solve everything
    python3 verify/smt/run_smt_suite.py --check      # pin and proof drift only
    python3 verify/smt/run_smt_suite.py --update-pins
    python3 verify/smt/run_smt_suite.py --self-test  # prove the gate fails closed
    python3 verify/smt/run_smt_suite.py --json

Dependencies: Python 3 standard library and `z3` on PATH.
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
PROOFS = HERE / "proofs"
PINS_FILE = HERE / "model_pins.json"
MARKER = "; --- negated claim ---"
SOLVER_TIMEOUT_S = 120

VAULT = "contracts/src/StaxBillingVault.sol"
REGISTRY = "packages/services/src/registry.ts"
AUTH = "packages/mcp/src/auth.ts"
ROUTER = "packages/node/src/router.ts"
SYNC = "packages/services/src/sync.ts"
WALLET = "packages/services/src/wallet.ts"

# pin id -> (repo-relative file, function name). The pinned span is the full
# function text from its declaration line through its closing brace.
PINS: Dict[str, Tuple[str, str]] = {
    "vault.openReservation": (VAULT, "openReservation"),
    "vault.settleCumulative": (VAULT, "settleCumulative"),
    "vault._closeReservation": (VAULT, "_closeReservation"),
    "vault.closeReservation": (VAULT, "closeReservation"),
    "vault.reclaimExpired": (VAULT, "reclaimExpired"),
    "vault.withdraw": (VAULT, "withdraw"),
    "vault.claimFees": (VAULT, "claimFees"),
    "vault.claimFeesAmount": (VAULT, "claimFeesAmount"),
    "vault._transferOut": (VAULT, "_transferOut"),
    "registry.intersectCapabilities": (REGISTRY, "intersectCapabilities"),
    "registry.requireCapability": (REGISTRY, "requireCapability"),
    "auth.sanitizeMcpScopes": (AUTH, "sanitizeMcpScopes"),
    "auth.makeMcpAuthService": (AUTH, "makeMcpAuthService"),
    "router.routeNodeRead": (ROUTER, "routeNodeRead"),
    "sync.applyFencedEvent": (SYNC, "applyFencedEvent"),
    "wallet.makeMemoryWalletService": (WALLET, "makeMemoryWalletService"),
    "wallet.signingRefusalReason": (WALLET, "signingRefusalReason"),
    "wallet.trustTierFor": (WALLET, "trustTierFor"),
}


@dataclasses.dataclass(frozen=True)
class Theorem:
    name: str
    pins: Tuple[str, ...]
    summary: str


THEOREMS: Tuple[Theorem, ...] = (
    Theorem(
        "vault_open_reservation_conservation",
        ("vault.openReservation",),
        "openReservation moves maxAmount free -> reserved with no checked-arithmetic revert and conserves every bucket sum",
    ),
    Theorem(
        "vault_settle_cumulative_conservation",
        ("vault.settleCumulative",),
        "settleCumulative moves exactly newCumulative - settled reserved -> fees, never exceeds maxAmount, keeps the reservation backed",
    ),
    Theorem(
        "vault_settle_replay_path_independence",
        ("vault.settleCumulative",),
        "replaying a cumulative voucher is a no-op, a stale voucher reverts, and settle(a) then settle(b) equals settle(b)",
    ),
    Theorem(
        "vault_close_reservation_refund_conservation",
        ("vault._closeReservation",),
        "closing refunds exactly maxAmount - settled reserved -> free and conserves every bucket sum",
    ),
    Theorem(
        "vault_close_authorization_window",
        (
            "vault._closeReservation",
            "vault.closeReservation",
            "vault.reclaimExpired",
            "vault.openReservation",
            "vault.settleCumulative",
        ),
        "a non-operator can close only after the claim window, the payer can always reclaim after it, and the operator gets >= 600 s",
    ),
    Theorem(
        "vault_withdraw_and_fee_claim_solvency",
        ("vault.withdraw", "vault.claimFees", "vault.claimFeesAmount", "vault._transferOut"),
        "withdraw and fee claims keep accounted <= held and can never spend another bucket",
    ),
    Theorem(
        "capabilities_intersection_least_privilege",
        ("registry.intersectCapabilities", "registry.requireCapability"),
        "manifest ∩ userGrant is a subset of both, revocation removes the capability, and grants are monotone",
    ),
    Theorem(
        "mcp_auth_scope_sanitization",
        ("auth.sanitizeMcpScopes",),
        "sanitizeMcpScopes strips person:only for every tier and write scopes for contributors, is idempotent and never adds scopes",
    ),
    Theorem(
        "mcp_auth_delegation_narrowing",
        ("auth.sanitizeMcpScopes", "auth.makeMcpAuthService"),
        "an accepted delegation never widens scopes, never outlives its parent, and never exceeds the depth bound",
    ),
    Theorem(
        "mcp_auth_verify_bearer_gate",
        ("auth.makeMcpAuthService",),
        "verifyBearer never accepts a revoked or expired token, an absent scope, or person:only",
    ),
    Theorem(
        "node_router_fork_isolation",
        ("router.routeNodeRead",),
        "trusted_fork never leaks post-fork or mutable reads upstream, trusted_local stays local, light_client stays verified",
    ),
    Theorem(
        "node_router_cache_soundness",
        ("router.routeNodeRead",),
        "an lru_cache answer always comes from the cache tier that is valid for that read kind",
    ),
    Theorem(
        "sync_fencing_monotonic_progress",
        ("sync.applyFencedEvent",),
        "every accepted event strictly advances the cursor and never lowers the generation",
    ),
    Theorem(
        "sync_fencing_replay_idempotency",
        ("sync.applyFencedEvent",),
        "an accepted event is rejected on redelivery, and stale-generation or reused-cursor events are rejected",
    ),
    Theorem(
        "wallet_signature_bounded_by_simulation_expiry",
        ("wallet.makeMemoryWalletService",),
        "signApprovedEnvelope never signs after the envelope or simulation receipt expires, whatever expiry the caller claims",
    ),
    Theorem(
        "wallet_signing_scope_admissibility",
        ("wallet.makeMemoryWalletService", "wallet.signingRefusalReason", "wallet.trustTierFor"),
        "an admitted receipt is never overridden, has the tier its kind earns, and a canonical wallet never admits local_evm or T0",
    ),
)


class SuiteError(Exception):
    """A fail-closed suite violation."""


# --------------------------------------------------------------------------
# Source span extraction
# --------------------------------------------------------------------------


def _skip_noncode(text: str, i: int) -> Optional[int]:
    """If a comment or string literal starts at `i`, return the index just past it."""
    two = text[i : i + 2]
    if two == "//":
        end = text.find("\n", i)
        return len(text) if end == -1 else end
    if two == "/*":
        end = text.find("*/", i + 2)
        if end == -1:
            raise SuiteError("unterminated block comment")
        return end + 2
    c = text[i]
    if c in "\"'":
        j = i + 1
        while j < len(text):
            if text[j] == "\\":
                j += 2
                continue
            if text[j] == c:
                return j + 1
            if text[j] == "\n":
                raise SuiteError("unterminated string literal")
            j += 1
        raise SuiteError("unterminated string literal")
    if c == "`":
        j = i + 1
        while j < len(text):
            if text[j] == "\\":
                j += 2
                continue
            if text[j] == "`":
                return j + 1
            if text[j : j + 2] == "${":
                j = _match(text, j + 1, "{", "}") + 1
                continue
            j += 1
        raise SuiteError("unterminated template literal")
    return None


def _match(text: str, open_idx: int, open_ch: str, close_ch: str) -> int:
    """Return the index of the bracket closing the one at `open_idx`."""
    assert text[open_idx] == open_ch
    depth = 0
    i = open_idx
    while i < len(text):
        skipped = _skip_noncode(text, i)
        if skipped is not None:
            i = skipped
            continue
        c = text[i]
        if c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise SuiteError(f"unbalanced {open_ch}{close_ch}")


def extract_function(text: str, name: str, where: str) -> str:
    """Return the exact text of function `name`, declaration line through closing brace."""
    decl = re.compile(r"^([ \t]*)(?:export[ \t]+)?(?:async[ \t]+)?function[ \t]+" + re.escape(name) + r"\b", re.M)
    hits = list(decl.finditer(text))
    if len(hits) != 1:
        raise SuiteError(f"{where}: expected exactly one declaration of `{name}`, found {len(hits)}")
    hit = hits[0]
    indent = hit.group(1)
    paren = text.find("(", hit.end())
    if paren == -1:
        raise SuiteError(f"{where}: no parameter list for `{name}`")
    after_params = _match(text, paren, "(", ")") + 1
    brace = text.find("{", after_params)
    if brace == -1:
        raise SuiteError(f"{where}: no body for `{name}`")
    close = _match(text, brace, "{", "}")
    line_start = text.rfind("\n", 0, close) + 1
    if text[line_start:close] != indent:
        raise SuiteError(
            f"{where}: closing brace of `{name}` is not at the declaration indent; span extraction is unsound"
        )
    return text[hit.start() : close + 1]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_pins(repo: Path = REPO) -> Dict[str, Dict[str, str]]:
    out: Dict[str, Dict[str, str]] = {}
    cache: Dict[str, str] = {}
    for pin_id in sorted(PINS):
        rel, symbol = PINS[pin_id]
        if rel not in cache:
            path = repo / rel
            if not path.is_file():
                raise SuiteError(f"pinned source file is missing: {rel}")
            cache[rel] = path.read_text(encoding="utf-8")
        span = extract_function(cache[rel], symbol, f"{rel}")
        out[pin_id] = {
            "file": rel,
            "symbol": symbol,
            "lines": str(span.count("\n") + 1),
            "sha256": sha256_text(span),
        }
    return out


def compute_proof_hashes(proofs: Path = PROOFS) -> Dict[str, str]:
    registered = {f"{t.name}.smt2" for t in THEOREMS}
    on_disk = {p.name for p in proofs.glob("*.smt2")}
    missing = sorted(registered - on_disk)
    extra = sorted(on_disk - registered)
    if missing:
        raise SuiteError(f"registered proofs missing on disk: {', '.join(missing)}")
    if extra:
        raise SuiteError(f"unregistered proof files (register them in THEOREMS): {', '.join(extra)}")
    return {name: sha256_text((proofs / name).read_text(encoding="utf-8")) for name in sorted(registered)}


def check_registry() -> None:
    names = [t.name for t in THEOREMS]
    if len(set(names)) != len(names):
        raise SuiteError("duplicate theorem names")
    used = set()
    for t in THEOREMS:
        if not t.pins:
            raise SuiteError(f"{t.name}: every theorem must pin at least one production source span")
        for pin in t.pins:
            if pin not in PINS:
                raise SuiteError(f"{t.name}: unknown pin `{pin}`")
            used.add(pin)
    unused = sorted(set(PINS) - used)
    if unused:
        raise SuiteError(f"pins not referenced by any theorem: {', '.join(unused)}")


def expected_document(pins: Dict[str, Dict[str, str]], proofs: Dict[str, str]) -> Dict[str, object]:
    return {
        "schema": 1,
        "note": "Regenerate ONLY after re-reviewing every affected SMT model: python3 verify/smt/run_smt_suite.py --update-pins",
        "pins": pins,
        "proofs": proofs,
        "theorems": {t.name: list(t.pins) for t in THEOREMS},
    }


def diff_pins(recorded: Dict[str, object], current: Dict[str, object]) -> List[str]:
    problems: List[str] = []
    for section in ("pins", "proofs", "theorems"):
        rec = recorded.get(section)
        cur = current[section]
        if not isinstance(rec, dict):
            problems.append(f"model_pins.json: section `{section}` is missing")
            continue
        assert isinstance(cur, dict)
        for key in sorted(set(rec) | set(cur)):
            if key not in rec:
                problems.append(f"{section}: `{key}` is not pinned")
            elif key not in cur:
                problems.append(f"{section}: stale pin `{key}`")
            elif rec[key] != cur[key]:
                if section == "pins":
                    problems.append(
                        f"pins: source drift in `{key}` ({cur[key]['file']}): the modeled function changed; "
                        "re-review the SMT model, then --update-pins"
                    )
                else:
                    problems.append(f"{section}: `{key}` changed since it was pinned")
    if recorded.get("schema") != current["schema"]:
        problems.append("model_pins.json: schema mismatch")
    return problems


def check_drift() -> Tuple[Dict[str, object], List[str]]:
    check_registry()
    current = expected_document(compute_pins(), compute_proof_hashes())
    if not PINS_FILE.is_file():
        return current, ["verify/smt/model_pins.json is missing; only --update-pins may create it"]
    try:
        recorded = json.loads(PINS_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return current, [f"model_pins.json is not valid JSON: {exc}"]
    return current, diff_pins(recorded, current)


# --------------------------------------------------------------------------
# Solving
# --------------------------------------------------------------------------


def split_theorem(name: str, text: str) -> Tuple[str, str]:
    """Return (theorem query, vacuity query) for one proof file."""
    if text.count("(check-sat)") != 1:
        raise SuiteError(f"{name}: must contain exactly one (check-sat)")
    if text.count(MARKER) != 1:
        raise SuiteError(f"{name}: must contain exactly one `{MARKER}` marker line")
    for banned in ("(set-option :timeout", "(check-sat-assuming", "(push", "(pop", "(reset"):
        if banned in text:
            raise SuiteError(f"{name}: `{banned}` is not allowed in a proof file")
    head, tail = text.split(MARKER)
    if "(assert" not in tail or tail.index("(assert") > tail.index("(check-sat)"):
        raise SuiteError(f"{name}: no negated claim is asserted after the marker")
    if "(assert" not in head:
        raise SuiteError(f"{name}: no hypotheses are asserted before the marker")
    return text, head + "(check-sat)\n"


def solve(z3: str, query: str) -> str:
    try:
        proc = subprocess.run(
            [z3, "-in", "-smt2", f"-T:{SOLVER_TIMEOUT_S}"],
            input=query,
            capture_output=True,
            text=True,
            timeout=SOLVER_TIMEOUT_S + 30,
        )
    except subprocess.TimeoutExpired:
        return "timeout"
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    if proc.returncode != 0 or len(lines) != 1:
        return "error: " + " | ".join(lines + [proc.stderr.strip()])[:300]
    return lines[0]


def run_proofs(z3: str) -> Tuple[List[Dict[str, object]], List[str]]:
    results: List[Dict[str, object]] = []
    failures: List[str] = []
    for t in THEOREMS:
        text = (PROOFS / f"{t.name}.smt2").read_text(encoding="utf-8")
        theorem_q, vacuity_q = split_theorem(t.name, text)
        t0 = time.monotonic()
        answer = solve(z3, theorem_q)
        vacuity = solve(z3, vacuity_q)
        ms = round((time.monotonic() - t0) * 1000)
        ok = answer == "unsat" and vacuity == "sat"
        if answer != "unsat":
            failures.append(f"{t.name}: expected unsat, got {answer}")
        if vacuity != "sat":
            failures.append(f"{t.name}: hypotheses must be satisfiable (vacuity), got {vacuity}")
        results.append(
            {"theorem": t.name, "answer": answer, "vacuity": vacuity, "ms": ms, "ok": ok, "pins": list(t.pins)}
        )
    return results, failures


# --------------------------------------------------------------------------
# Self-test: prove the gate fails closed
# --------------------------------------------------------------------------


def self_test(z3: str) -> List[str]:
    """Return failures. Each case mutates one input and requires the gate to reject it."""
    failures: List[str] = []

    def expect(label: str, cond: bool) -> None:
        print(f"  {'ok  ' if cond else 'FAIL'} {label}")
        if not cond:
            failures.append(label)

    current = expected_document(compute_pins(), compute_proof_hashes())
    expect("unmodified tree reports zero drift against itself", diff_pins(json.loads(json.dumps(current)), current) == [])

    for pin_id in sorted(PINS):
        mutated = json.loads(json.dumps(current))
        mutated["pins"][pin_id]["sha256"] = "0" * 64
        expect(f"mutated pin `{pin_id}` is detected", any(pin_id in p for p in diff_pins(mutated, current)))

    # A one-character production edit inside a pinned function must change its hash.
    for pin_id in sorted(PINS):
        rel, symbol = PINS[pin_id]
        text = (REPO / rel).read_text(encoding="utf-8")
        span = extract_function(text, symbol, rel)
        body_start = span.index("{", span.index(")")) + 1
        edited = span[:body_start] + " " + span[body_start:]
        expect(
            f"one-character source edit in `{pin_id}` changes the pinned hash",
            sha256_text(edited) != current["pins"][pin_id]["sha256"],  # type: ignore[index]
        )

    mutated = json.loads(json.dumps(current))
    first = f"{THEOREMS[0].name}.smt2"
    mutated["proofs"][first] = "f" * 64
    expect("mutated proof hash is detected", any(first in p for p in diff_pins(mutated, current)))

    mutated = json.loads(json.dumps(current))
    del mutated["pins"][sorted(PINS)[0]]
    expect("deleted pin is detected", len(diff_pins(mutated, current)) > 0)

    mutated = json.loads(json.dumps(current))
    mutated["pins"]["ghost.fn"] = {"file": "x", "symbol": "y", "lines": "1", "sha256": "0" * 64}
    expect("stale pin is detected", any("stale" in p for p in diff_pins(mutated, current)))

    expect("missing section is detected", len(diff_pins({"schema": 1}, current)) >= 3)

    # Solver gate: a false claim must not pass, contradictory hypotheses must not pass.
    false_claim = (
        "(set-logic QF_LIA)\n(declare-const x Int)\n(assert (> x 0))\n"
        f"{MARKER}\n(assert (not (> x 1)))\n(check-sat)\n"
    )
    theorem_q, vacuity_q = split_theorem("false_claim", false_claim)
    expect("a false claim answers sat, so the gate rejects it", solve(z3, theorem_q) == "sat")
    expect("its hypotheses alone are satisfiable", solve(z3, vacuity_q) == "sat")

    vacuous = (
        "(set-logic QF_LIA)\n(declare-const x Int)\n(assert (> x 0))\n(assert (< x 0))\n"
        f"{MARKER}\n(assert (not (= x 7)))\n(check-sat)\n"
    )
    theorem_q, vacuity_q = split_theorem("vacuous", vacuous)
    expect("contradictory hypotheses prove anything (unsat)", solve(z3, theorem_q) == "unsat")
    expect("the vacuity query catches them (unsat, not sat)", solve(z3, vacuity_q) == "unsat")

    for label, text in (
        ("a proof without the marker is rejected", "(set-logic QF_LIA)\n(assert true)\n(check-sat)\n"),
        ("a proof with two check-sat calls is rejected", f"(assert true)\n{MARKER}\n(assert false)\n(check-sat)\n(check-sat)\n"),
        ("a proof with no negated claim is rejected", f"(assert true)\n{MARKER}\n(check-sat)\n"),
        ("a proof with no hypotheses is rejected", f"{MARKER}\n(assert false)\n(check-sat)\n"),
        ("a proof that sets its own timeout is rejected", f"(set-option :timeout 1)\n(assert true)\n{MARKER}\n(assert false)\n(check-sat)\n"),
    ):
        try:
            split_theorem("bad", text)
            expect(label, False)
        except SuiteError:
            expect(label, True)

    expect("a malformed query is an error, not a pass", solve(z3, "(assert (") not in ("unsat", "sat"))

    try:
        extract_function("function f() {\n  return 1\n  }\n", "f", "synthetic")
        expect("a misindented closing brace is rejected by span extraction", False)
    except SuiteError:
        expect("a misindented closing brace is rejected by span extraction", True)
    try:
        extract_function("function g() {}\n", "f", "synthetic")
        expect("a missing function is rejected by span extraction", False)
    except SuiteError:
        expect("a missing function is rejected by span extraction", True)
    sample = "function f(a: { x: string }): void {\n  const s = `}${a.x}{`\n  // }\n  return\n}\nconst tail = 1\n"
    expect(
        "span extraction skips braces in templates, comments and parameter types",
        extract_function(sample, "f", "synthetic").endswith("return\n}"),
    )
    return failures


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--check", action="store_true", help="check pin and proof drift only; do not run the solver")
    parser.add_argument("--update-pins", action="store_true", help="rewrite model_pins.json after re-reviewing the models")
    parser.add_argument("--self-test", action="store_true", help="prove that the gate fails closed")
    parser.add_argument("--json", action="store_true", help="print a machine-readable summary")
    args = parser.parse_args()

    try:
        if args.update_pins:
            check_registry()
            doc = expected_document(compute_pins(), compute_proof_hashes())
            PINS_FILE.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            print(f"wrote {PINS_FILE.relative_to(REPO)}: {len(doc['pins'])} source pins, {len(doc['proofs'])} proof hashes")
            return 0

        current, drift = check_drift()
        if drift:
            for problem in drift:
                print(f"DRIFT {problem}", file=sys.stderr)
            print(f"smt suite: FAIL ({len(drift)} drift problem(s))", file=sys.stderr)
            return 1
        n_pins = len(current["pins"])  # type: ignore[arg-type]
        if args.check:
            print(f"smt pins ok: {n_pins} source pins and {len(THEOREMS)} proof hashes match model_pins.json")
            return 0

        z3 = shutil.which("z3")
        if z3 is None:
            print("smt suite: FAIL (z3 is not on PATH; the suite never passes without a solver)", file=sys.stderr)
            return 1

        if args.self_test:
            failures = self_test(z3)
            if failures:
                print(f"smt self-test: FAIL ({len(failures)} case(s))", file=sys.stderr)
                return 1
            print("smt self-test: ok")
            return 0

        results, failures = run_proofs(z3)
        version = subprocess.run([z3, "--version"], capture_output=True, text=True).stdout.strip()
        if args.json:
            print(json.dumps({"solver": version, "sourcePins": n_pins, "results": results, "failures": failures}, indent=2))
        else:
            for r in results:
                print(f"{'ok  ' if r['ok'] else 'FAIL'} {r['theorem']}: {r['answer']} (vacuity {r['vacuity']}, {r['ms']} ms)")
        if failures:
            for f in failures:
                print(f"FAIL {f}", file=sys.stderr)
            print(f"smt suite: FAIL ({len(failures)} failure(s))", file=sys.stderr)
            return 1
        if not args.json:
            print(
                f"smt suite ok: {len(results)} theorems unsat, {len(results)} vacuity checks sat, "
                f"{n_pins} source pins match ({version})"
            )
        return 0
    except SuiteError as exc:
        print(f"smt suite: FAIL ({exc})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
