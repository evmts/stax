#!/usr/bin/env python3
"""Enforce complete, zero-drift security boundary audit coverage in SAFETY.md.

Run from the repository root:

    python3 scripts/check-safety-audit.py              # exit 0 or 1
    python3 scripts/check-safety-audit.py --stats      # coverage and proof-tier summary
    python3 scripts/check-safety-audit.py --dump-json  # machine-readable scan output
    python3 scripts/check-safety-audit.py --skeleton   # registry rows for unaudited scopes
    python3 scripts/check-safety-audit.py --self-test  # embedded regression tests

What this linter enforces
-------------------------
1. Every production source file under the scan roots is lexically scanned.
   Comments and quoted string literals are blanked first. Test files are
   excluded. Template literals stay visible, because the Code-Mode sandbox
   bootstrap in `packages/mcp/src/server.ts` is security-critical code that
   lives inside one.
2. Every security boundary operation is extracted: hashing, HMAC signing, key
   import, CSPRNG use, outbound fetch, dynamic code execution, SQL, filesystem
   and process access, network listeners, environment reads, mutation of
   grant/token/approval stores, every typed refusal (`new XxxError(`), every
   `throw`, every call to an authorization primitive, every comparison of the
   invocation trigger, and in Solidity every `revert`, external call, event,
   access modifier, state-changing entrypoint and storage write.
3. Operations are grouped by `(file, qualified scope)` with an exact sorted
   operation-count signature such as `digest:1, refuse.PersonOnlyViolationError:1`.
4. Every scanned `(file, scope)` must appear in `SAFETY.md` between
   `<!-- SAFETY_AUDIT_REGISTRY_START -->` and `<!-- SAFETY_AUDIT_REGISTRY_END -->`
   with:
     - the exact operation signature, so adding or REMOVING one refusal, one
       signing call or one external call fails CI,
     - no stale and no duplicate entries,
     - at least one `[FV]`, `[FUZZ]` or `[TEST]` proof artifact, each a path
       that exists on disk,
     - a mandatory `[ARG]` safety argument of at least 40 characters that is
       not a placeholder.
5. The summary counts quoted in `SAFETY.md` between
   `<!-- SAFETY_AUDIT_STATS_START -->` and `<!-- SAFETY_AUDIT_STATS_END -->`
   must equal the scanned counts.
"""

from __future__ import annotations

import argparse
import collections
import json
import pathlib
import re
import sys
import tempfile
import unittest
from typing import Dict, List, Optional, Tuple

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SAFETY_MD = "SAFETY.md"

REGISTRY_START = "<!-- SAFETY_AUDIT_REGISTRY_START -->"
REGISTRY_END = "<!-- SAFETY_AUDIT_REGISTRY_END -->"
STATS_START = "<!-- SAFETY_AUDIT_STATS_START -->"
STATS_END = "<!-- SAFETY_AUDIT_STATS_END -->"

# Production scan roots (repo-relative). Every .ts / .sol file below them is scanned.
SCAN_DIRS = (
    "packages/core/src",
    "packages/integrity/src",
    "packages/mcp/src",
    "packages/node/src",
    "packages/services/src",
    "apps/desktop/src",
    "apps/host/src",
    "infra/src",
    "contracts/src",
)
EXCLUDED_SUFFIXES = (".test.ts", ".d.ts", ".t.sol")

# TypeScript boundary operations: (op name, regex over blanked source).
TS_OPS: Tuple[Tuple[str, "re.Pattern[str]"], ...] = (
    ("digest", re.compile(r"crypto\.subtle\.digest\(|\bcreateHash\(")),
    ("hmac-sign", re.compile(r"crypto\.subtle\.sign\(|\bcreateHmac\(")),
    ("sig-verify", re.compile(r"crypto\.subtle\.verify\(|\btimingSafeEqual\(")),
    ("import-key", re.compile(r"crypto\.subtle\.importKey\(")),
    ("csprng", re.compile(r"crypto\.getRandomValues\(|crypto\.randomUUID\(|\brandomBytes\(")),
    ("fetch", re.compile(r"(?<![\w.$])fetch\(")),
    ("code-exec", re.compile(r"\bnew Worker\(|\bvm\.\w+\(|\bnew Function\(|(?<![\w.$])eval\(|(?<![\w.$])import\(")),
    ("sql", re.compile(r"\bdb\.(?:exec|prepare|run|query|transaction|close)\(")),
    ("fs", re.compile(r"\b(?:writeFileSync|readFileSync|mkdirSync|rmSync|unlinkSync|renameSync|readdirSync|createWriteStream)\(|\bBun\.(?:file|write)\(|\bfs\.\w+\(")),
    ("listen", re.compile(r"\bBun\.serve\(|\bcreateServer\(")),
    ("spawn", re.compile(r"\bBun\.spawn(?:Sync)?\(|(?<![\w.$])(?:spawn|spawnSync|execSync|execFileSync)\(")),
    ("env", re.compile(r"\bprocess\.env\b|\bBun\.env\b")),
    ("throw", re.compile(r"(?<![\w.$])throw\b")),
    # Calls to (and declarations of) the authorization and verification primitives.
    ("authz", re.compile(
        r"(?<![\w.$])(?:requireCapability|intersectCapabilities|sanitizeMcpScopes|verifyManifest|verifyResourceBytes"
        r"|verifySimulationAttestation|checkSimulationAttestation|validateSimulation|assertSafeOutboundUrl|assertSafeResolvedIp|assertSafeIp"
        r"|assertNotRedirectResponse|assertNoExecutableSink|isRevokedInChain|constantTimeHexEqual|applyFencedEvent"
        r"|routeNodeRead|verifyInstanceToken|timingSafeTokenEquals)\(|\.verifyBearer\(")),
    # personOnly enforcement sites: comparisons of the invocation trigger against a literal.
    ("trigger-check", re.compile(r"\btrigger\s*[!=]==\s*\"\s*\"")),
)
TS_REFUSAL_RE = re.compile(r"\bnew ([A-Z]\w*Error)\(")
PLAIN_ERRORS = {"Error", "TypeError", "RangeError", "SyntaxError"}
# Mutation of security state: grant, token, approval, cache and journal stores.
TS_STATE_RE = re.compile(
    r"\b(?P<store>\w*(?:[Gg]rant|[Tt]oken|[Oo]tc|[Bb]earer|[Aa]pprov|[Rr]evok|[Nn]once|[Ss]ession|[Ee]ntries|[Rr]elease|[Bb]ucket|[Rr]ate)\w*)"
    r"\.(?:set|delete|clear|add|push)\("
)

# Solidity boundary operations.
SOL_OPS: Tuple[Tuple[str, "re.Pattern[str]"], ...] = (
    ("revert", re.compile(r"\brevert\b")),
    ("ext-call", re.compile(r"\.call[({]|\bIERC20\(\w+\)\.\w+\(")),
    ("emit", re.compile(r"\bemit\b")),
)
# Contract-level state variable declarations and `storage` pointers. An
# assignment or compound assignment whose left-hand root is one of these names
# is counted as `sstore`.
SOL_STATE_DECL_RE = re.compile(
    r"^    (?:mapping\(.*\)|[A-Za-z_][\w.]*(?:\[\])?)\s+(?:(?:public|private|internal)\s+)?(?P<name>\w+)\s*(?:=[^=].*)?;\s*$",
    re.M,
)
SOL_STORAGE_PTR_RE = re.compile(r"\bstorage\s+(?P<name>\w+)\s*=")
SOL_GUARD_RE = re.compile(r"\b(onlyOwner|onlyMeterOperator|nonReentrant|onlyCreator|payable)\b")

TS_HEADER_RES = (
    re.compile(r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(?P<name>[A-Za-z_$][\w$]*)"),
    re.compile(r"^(?:export\s+)?(?:abstract\s+)?class\s+(?P<name>[A-Za-z_$][\w$]*)"),
    re.compile(r"^(?:export\s+)?(?:const|let|var)\s+(?P<name>[A-Za-z_$][\w$]*)\b(?P<decl>.*)$"),
    re.compile(r"^(?:export\s+)?(?:interface|type|enum)\s+(?P<name>[A-Za-z_$][\w$]*)"),
    re.compile(r"^(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+)*(?P<name>[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)?[^;]*\{\s*$"),
    re.compile(r"^(?P<name>[A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:<[^>]*>\s*)?\("),
    re.compile(r"^(?P<name>[A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?function\b"),
)
TS_NOT_SCOPE = {
    "if", "for", "while", "switch", "catch", "try", "else", "return", "do", "with", "function",
    "await", "yield", "new", "typeof", "case", "default", "throw", "super", "constructor_",
}
SOL_HEADER_RES = (
    re.compile(r"^(?:abstract\s+)?(?:contract|interface|library)\s+(?P<name>\w+)"),
    re.compile(r"^function\s+(?P<name>\w+)"),
    re.compile(r"^modifier\s+(?P<name>\w+)"),
    re.compile(r"^(?P<name>constructor|receive|fallback)\s*\("),
)

BACKTICK_PATH_RE = re.compile(
    r"`((?:packages|apps|infra|contracts|formal|verify|fuzz|scripts|benchmarks|tests)/[^`\s#]+)`"
)
TIER_RE = re.compile(r"\[(FV|FUZZ|TEST|ARG)\]")
WEAK_ARG_PATTERNS = (
    re.compile(r"\b(?:TODO|TBD|FIXME|XXX)\b"),
    re.compile(r"^(?:n/?a|none|safe|ok|checked|fine|\.+|-+)$", re.I),
)
MIN_ARG_CHARS = 40


# --------------------------------------------------------------------------
# Lexing
# --------------------------------------------------------------------------

_REGEX_PRECEDERS = set("(,=:[!&|?{};\n")


def blank_noncode(text: str) -> Tuple[str, List[Tuple[int, int]]]:
    """Blank comments and quoted strings, keeping offsets and newlines.

    Returns the blanked text and the list of (start, end) offsets of multi-line
    template literals, whose content is kept because it can hold real code.
    """
    out = list(text)
    n = len(text)
    templates: List[Tuple[int, int]] = []

    def blank(a: int, b: int) -> None:
        for k in range(a, b):
            if out[k] != "\n":
                out[k] = " "

    def prev_significant(i: int) -> str:
        k = i - 1
        while k >= 0 and text[k] in " \t":
            k -= 1
        return text[k] if k >= 0 else "\n"

    def scan_template(i: int) -> int:
        """`i` is at the opening backtick. Return the index after the closing one."""
        j = i + 1
        while j < n:
            c = text[j]
            if c == "\\":
                j += 2
                continue
            if c == "`":
                if "\n" in text[i:j]:
                    templates.append((i, j))
                return j + 1
            j += 1
        return n

    i = 0
    while i < n:
        c = text[i]
        two = text[i : i + 2]
        if two == "//":
            end = text.find("\n", i)
            end = n if end == -1 else end
            blank(i, end)
            i = end
        elif two == "/*":
            end = text.find("*/", i + 2)
            end = n if end == -1 else end + 2
            blank(i, end)
            i = end
        elif c in "\"'":
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            blank(i + 1, min(j, n))
            i = min(j + 1, n)
        elif c == "`":
            i = scan_template(i)
        elif c == "/" and prev_significant(i) in _REGEX_PRECEDERS:
            j = i + 1
            in_class = False
            while j < n and text[j] != "\n":
                if text[j] == "\\":
                    j += 2
                    continue
                if text[j] == "[":
                    in_class = True
                elif text[j] == "]":
                    in_class = False
                elif text[j] == "/" and not in_class:
                    break
                j += 1
            if j < n and text[j] == "/":
                blank(i + 1, j)
                i = j + 1
            else:
                i += 1
        else:
            i += 1
    return "".join(out), templates


# --------------------------------------------------------------------------
# Scope resolution (indentation based; the tree is uniformly formatted)
# --------------------------------------------------------------------------


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" \t"))


TS_MULTILINE_METHOD_RE = re.compile(
    r"^(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*(?P<name>[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\($"
)


def _header_name(stripped: str, is_sol: bool, top_level: bool = True, opens_block: bool = False) -> Optional[str]:
    if opens_block and not is_sol:
        # `name(` whose parameter list spans lines and whose closer line ends with `{`.
        m = TS_MULTILINE_METHOD_RE.match(stripped)
        if m and m.group("name") not in TS_NOT_SCOPE:
            return m.group("name")
    for rx in SOL_HEADER_RES if is_sol else TS_HEADER_RES:
        m = rx.match(stripped)
        if m:
            name = m.group("name")
            if not is_sol and name in TS_NOT_SCOPE:
                return None
            if "decl" in m.groupdict() and not top_level:
                # A nested variable is a scope only when it binds a function.
                rest = m.group("decl")
                if "=>" not in rest and "function" not in rest:
                    return None
            return name
    return None


def resolve_scope(lines: List[str], line_idx: int, is_sol: bool) -> str:
    """Qualified scope of `lines[line_idx]`: `<top-level decl>[.<outermost nested named scope>]`."""
    cur_indent = _indent(lines[line_idx])
    chain: List[Tuple[int, str]] = []
    own = _header_name(lines[line_idx].strip(), is_sol, cur_indent == 0)
    if own is not None:
        chain.append((cur_indent, own))
    limit = cur_indent
    closer_opens_block = False
    if lines[line_idx].strip()[:1] in ")}]>":
        limit = cur_indent + 1
        closer_opens_block = lines[line_idx].rstrip().endswith("{")
    for k in range(line_idx - 1, -1, -1):
        raw = lines[k]
        stripped = raw.strip()
        if not stripped:
            continue
        ind = _indent(raw)
        if ind >= limit:
            continue
        if stripped[0] in ")}]>":
            # A closer at a lower indent continues a multi-line opener such as
            # `}): Shape {` or `} else {`. Its opener is the next line above
            # at the same indent.
            limit = ind + 1
            closer_opens_block = stripped.endswith("{")
            continue
        name = _header_name(stripped, is_sol, ind == 0, closer_opens_block)
        closer_opens_block = False
        limit = ind
        if name is not None:
            chain.append((ind, name))
        if ind == 0:
            break
    if not chain:
        return "<module>"
    chain.sort(key=lambda t: t[0])
    top_indent, top = chain[0]
    if top_indent != 0:
        return "<module>." + top
    if len(chain) == 1:
        return top
    return f"{top}.{chain[1][1]}"


# --------------------------------------------------------------------------
# Scanning
# --------------------------------------------------------------------------


def scan_source(rel: str, text: str) -> Dict[str, collections.Counter]:
    """Return {scope: Counter(op -> count)} for one file."""
    is_sol = rel.endswith(".sol")
    blanked, templates = blank_noncode(text)
    lines = blanked.split("\n")
    line_starts = [0]
    for ln in lines[:-1]:
        line_starts.append(line_starts[-1] + len(ln) + 1)

    def line_of(offset: int) -> int:
        lo, hi = 0, len(line_starts) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if line_starts[mid] <= offset:
                lo = mid
            else:
                hi = mid - 1
        return lo

    def scope_at(offset: int) -> str:
        for a, b in templates:
            if a < offset <= b and line_of(a) != line_of(offset):
                return resolve_scope(lines, line_of(a), is_sol) + "[embedded]"
        return resolve_scope(lines, line_of(offset), is_sol)

    found: Dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    if is_sol:
        for op, rx in SOL_OPS:
            for m in rx.finditer(blanked):
                scope = scope_at(m.start())
                if "." not in scope:
                    continue  # contract-level declarations (state variables, events, errors)
                found[scope][op] += 1
        state_names = {m.group("name") for m in SOL_STATE_DECL_RE.finditer(blanked)}
        state_names |= {m.group("name") for m in SOL_STORAGE_PTR_RE.finditer(blanked)}
        if state_names:
            sstore_re = re.compile(
                r"^[ \t]+(?:" + "|".join(sorted(map(re.escape, state_names))) + r")\b(?:\[[^\]=]+\])*(?:\.\w+)?\s*(?:=(?!=)|\+=|-=)",
                re.M,
            )
            for m in sstore_re.finditer(blanked):
                scope = scope_at(m.end() - 1)
                if "." in scope:
                    found[scope]["sstore"] += 1
        for idx, raw in enumerate(lines):
            stripped = raw.strip()
            if _header_name(stripped, True) is None or _indent(raw) == 0:
                continue
            header = stripped
            k = idx
            while "{" not in header and ";" not in header and k + 1 < len(lines):
                k += 1
                header += " " + lines[k].strip()
            if "{" not in header or (";" in header and header.index(";") < header.index("{")):
                continue  # a bodiless interface declaration
            header = header.split("{")[0]
            scope = resolve_scope(lines, idx, True)
            for g in SOL_GUARD_RE.findall(header):
                if g != scope.split(".")[-1]:
                    found[scope][f"guard.{g}"] += 1
            if re.search(r"\b(?:external|public)\b", header) and not re.search(r"\b(?:view|pure)\b", header):
                found[scope]["entrypoint"] += 1
    else:
        for op, rx in TS_OPS:
            for m in rx.finditer(blanked):
                found[scope_at(m.start())][op] += 1
        for m in TS_REFUSAL_RE.finditer(blanked):
            if m.group(1) not in PLAIN_ERRORS:
                found[scope_at(m.start())][f"refuse.{m.group(1)}"] += 1
        for m in TS_STATE_RE.finditer(blanked):
            found[scope_at(m.start())]["state-write"] += 1
    return found


def signature(counter: collections.Counter) -> str:
    return ", ".join(f"{op}:{counter[op]}" for op in sorted(counter))


def production_files(root: pathlib.Path) -> List[str]:
    out: List[str] = []
    for d in SCAN_DIRS:
        base = root / d
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*")):
            if not p.is_file() or p.suffix not in (".ts", ".sol"):
                continue
            if p.name.endswith(EXCLUDED_SUFFIXES) or "node_modules" in p.parts:
                continue
            out.append(p.relative_to(root).as_posix())
    return out


def scan_repo(root: pathlib.Path) -> Tuple[Dict[Tuple[str, str], str], int, int]:
    """Return ({(file, scope): signature}, files scanned, total operations)."""
    entries: Dict[Tuple[str, str], str] = {}
    total_ops = 0
    files = production_files(root)
    for rel in files:
        for scope, counter in scan_source(rel, (root / rel).read_text(encoding="utf-8")).items():
            entries[(rel, scope)] = signature(counter)
            total_ops += sum(counter.values())
    return entries, len(files), total_ops


# --------------------------------------------------------------------------
# SAFETY.md parsing and validation
# --------------------------------------------------------------------------


def _between(text: str, start: str, end: str, what: str, problems: List[str]) -> Optional[str]:
    if text.count(start) != 1 or text.count(end) != 1:
        problems.append(f"SAFETY.md must contain exactly one {what} block ({start} ... {end})")
        return None
    a = text.index(start) + len(start)
    b = text.index(end)
    if b < a:
        problems.append(f"SAFETY.md {what} markers are out of order")
        return None
    return text[a:b]


def parse_registry(block: str, problems: List[str]) -> Dict[Tuple[str, str], Dict[str, str]]:
    rows: Dict[Tuple[str, str], Dict[str, str]] = {}
    for raw in block.splitlines():
        line = raw.strip()
        if not line.startswith("|"):
            continue
        cells = [c.strip() for c in re.split(r"(?<!\\)\|", line.strip("|"))]
        if len(cells) != 5:
            problems.append(f"registry row must have 5 cells, found {len(cells)}: {line[:90]}")
            continue
        if cells[0] in ("File", "") or set(cells[0]) <= set("-: "):
            continue
        key = (cells[0].strip("`"), cells[1].strip("`").replace("\\|", "|"))
        if key in rows:
            problems.append(f"duplicate registry entry: {key[0]} :: {key[1]}")
            continue
        rows[key] = {"signature": cells[2].strip("`"), "proofs": cells[3], "argument": cells[4]}
    return rows


def validate(root: pathlib.Path) -> Tuple[List[str], Dict[str, int]]:
    problems: List[str] = []
    scanned, n_files, total_ops = scan_repo(root)
    stats: Dict[str, int] = {
        "files_scanned": n_files,
        "files_with_boundaries": len({f for f, _ in scanned}),
        "entries": len(scanned),
        "operations": total_ops,
        "fv": 0,
        "fuzz": 0,
        "test": 0,
        "arg": 0,
    }
    md_path = root / SAFETY_MD
    if not md_path.is_file():
        return [f"{SAFETY_MD} is missing"], stats
    md = md_path.read_text(encoding="utf-8")
    block = _between(md, REGISTRY_START, REGISTRY_END, "registry", problems)
    if block is None:
        return problems, stats
    rows = parse_registry(block, problems)

    for key in sorted(scanned):
        if key not in rows:
            problems.append(f"UNAUDITED {key[0]} :: {key[1]} [{scanned[key]}]")
    for key in sorted(rows):
        if key not in scanned:
            problems.append(f"STALE {key[0]} :: {key[1]} (no such boundary scope in source)")

    for key in sorted(set(rows) & set(scanned)):
        row = rows[key]
        where = f"{key[0]} :: {key[1]}"
        if row["signature"] != scanned[key]:
            problems.append(f"DRIFT {where}: audited [{row['signature']}] but source has [{scanned[key]}]")
        tiers = set(TIER_RE.findall(row["proofs"]))
        if not tiers & {"FV", "FUZZ", "TEST"}:
            problems.append(f"NO-PROOF {where}: needs at least one [FV], [FUZZ] or [TEST] artifact")
        paths = BACKTICK_PATH_RE.findall(row["proofs"])
        if not paths:
            problems.append(f"NO-PROOF {where}: proof cell names no artifact path")
        for p in paths:
            if not (root / p).exists():
                problems.append(f"MISSING-ARTIFACT {where}: `{p}` does not exist")
        arg = row["argument"]
        if not arg.startswith("[ARG]"):
            problems.append(f"NO-ARG {where}: argument cell must start with [ARG]")
        body = arg[len("[ARG]") :].strip() if arg.startswith("[ARG]") else arg
        if len(body) < MIN_ARG_CHARS or any(p.search(body) for p in WEAK_ARG_PATTERNS):
            problems.append(f"WEAK-ARG {where}: safety argument is missing, too short or a placeholder")
        else:
            stats["arg"] += 1
        for tier, field in (("FV", "fv"), ("FUZZ", "fuzz"), ("TEST", "test")):
            if tier in tiers:
                stats[field] += 1

    stats_block = _between(md, STATS_START, STATS_END, "stats", problems)
    if stats_block is not None:
        quoted = {m.group(1): int(m.group(2)) for m in re.finditer(r"`(\w+)`\s*\|\s*\*\*(\d+)\*\*", stats_block)}
        for field in ("files_scanned", "files_with_boundaries", "entries", "operations", "fv", "fuzz", "test", "arg"):
            if field not in quoted:
                problems.append(f"STATS SAFETY.md stats block does not quote `{field}`")
            elif quoted[field] != stats[field]:
                problems.append(f"STATS `{field}` is quoted as {quoted[field]} but the scan measures {stats[field]}")
    return problems, stats


def skeleton(root: pathlib.Path) -> str:
    scanned, _, _ = scan_repo(root)
    known: Dict[Tuple[str, str], Dict[str, str]] = {}
    md_path = root / SAFETY_MD
    if md_path.is_file():
        md = md_path.read_text(encoding="utf-8")
        if REGISTRY_START in md and REGISTRY_END in md:
            known = parse_registry(md.split(REGISTRY_START)[1].split(REGISTRY_END)[0], [])
    out = []
    for (rel, scope), sig in sorted(scanned.items()):
        if (rel, scope) in known:
            continue
        out.append(f"| `{rel}` | `{scope.replace('|', chr(92) + '|')}` | `{sig}` | [TEST] `` | [ARG]  |")
    return "\n".join(out)


# --------------------------------------------------------------------------
# Self-test
# --------------------------------------------------------------------------


class SelfTest(unittest.TestCase):
    TS = (
        "import { x } from 'y'\n"
        "// crypto.subtle.sign( in a comment is ignored\n"
        "const note = \"fetch( in a string is ignored\"\n"
        "export function alpha(a: string): void {\n"
        "  if (!a) throw new Error('bad')\n"
        "  const re = /[\"'{]/\n"
        "  void crypto.subtle.digest('SHA-256', a)\n"
        "}\n"
        "export function makeSvc() {\n"
        "  const tokenStore = new Map()\n"
        "  return {\n"
        "    sign: (m) =>\n"
        "      Effect.gen(function* () {\n"
        "        if (m === 1) {\n"
        "          return yield* Effect.fail(new PersonOnlyViolationError({}))\n"
        "        }\n"
        "        tokenStore.set(m, 1)\n"
        "        return crypto.subtle.sign('HMAC', k, m)\n"
        "      }),\n"
        "  }\n"
        "}\n"
        "const SRC = `\n"
        "const sandbox = vm.createContext({})\n"
        "`\n"
    )
    SOL = (
        "contract Vault {\n"
        "    uint256 public total;\n"
        "    function withdraw(uint256 amount) external nonReentrant {\n"
        "        if (amount == 0) revert ZeroAmount();\n"
        "        total -= amount;\n"
        "        (bool ok,) = payable(msg.sender).call{value: amount}(\"\");\n"
        "        if (!ok) revert TransferFailed();\n"
        "    }\n"
        "    function peek() external view returns (uint256) {\n"
        "        return total;\n"
        "    }\n"
        "}\n"
    )

    def test_ts_scan(self) -> None:
        got = {k: signature(v) for k, v in scan_source("a.ts", self.TS).items()}
        self.assertEqual(
            got,
            {
                "alpha": "digest:1, throw:1",
                "makeSvc.sign": "hmac-sign:1, refuse.PersonOnlyViolationError:1, state-write:1",
                "SRC[embedded]": "code-exec:1",
            },
        )

    def test_sol_scan(self) -> None:
        got = {k: signature(v) for k, v in scan_source("a.sol", self.SOL).items()}
        self.assertEqual(
            got,
            {"Vault.withdraw": "entrypoint:1, ext-call:1, guard.nonReentrant:1, revert:2, sstore:1"},
        )

    def _repo(self, registry_rows: str, stats: Optional[Dict[str, int]] = None) -> pathlib.Path:
        root = pathlib.Path(tempfile.mkdtemp(prefix="safety-audit-selftest-"))
        (root / "packages/core/src").mkdir(parents=True)
        (root / "packages/core/src/a.ts").write_text(self.TS, encoding="utf-8")
        (root / "packages/core/src/a.test.ts").write_text("test('x', () => { throw new Error('x') })\n", encoding="utf-8")
        s = stats or {
            "files_scanned": 1, "files_with_boundaries": 1, "entries": 3, "operations": 6,
            "fv": 0, "fuzz": 0, "test": 3, "arg": 3,
        }
        stats_rows = "\n".join(f"| x | `{k}` | **{v}** |" for k, v in s.items())
        (root / SAFETY_MD).write_text(
            f"{STATS_START}\n{stats_rows}\n{STATS_END}\n{REGISTRY_START}\n{registry_rows}\n{REGISTRY_END}\n",
            encoding="utf-8",
        )
        return root

    ARG = "[ARG] The digest input is canonical JSON and the empty input throws before hashing."
    GOOD = (
        "| File | Scope | Signature | Proofs | Argument |\n| --- | --- | --- | --- | --- |\n"
        "| `packages/core/src/a.ts` | `alpha` | `digest:1, throw:1` | [TEST] `packages/core/src/a.test.ts` | {arg} |\n"
        "| `packages/core/src/a.ts` | `makeSvc.sign` | `hmac-sign:1, refuse.PersonOnlyViolationError:1, state-write:1` | [TEST] `packages/core/src/a.test.ts` | {arg} |\n"
        "| `packages/core/src/a.ts` | `SRC[embedded]` | `code-exec:1` | [TEST] `packages/core/src/a.test.ts` | {arg} |\n"
    )

    def test_clean_registry_passes(self) -> None:
        problems, stats = validate(self._repo(self.GOOD.format(arg=self.ARG)))
        self.assertEqual(problems, [])
        self.assertEqual(stats["entries"], 3)

    def _kinds(self, rows: str, stats: Optional[Dict[str, int]] = None) -> List[str]:
        return sorted({p.split(" ")[0] for p in validate(self._repo(rows, stats))[0]})

    def test_removed_refusal_is_drift(self) -> None:
        rows = self.GOOD.format(arg=self.ARG).replace("refuse.PersonOnlyViolationError:1, ", "")
        self.assertEqual(self._kinds(rows), ["DRIFT"])

    def test_unaudited_scope_fails(self) -> None:
        rows = "\n".join(l for l in self.GOOD.format(arg=self.ARG).splitlines() if "`alpha`" not in l)
        self.assertIn("UNAUDITED", self._kinds(rows))

    def test_stale_entry_fails(self) -> None:
        rows = self.GOOD.format(arg=self.ARG) + f"| `packages/core/src/a.ts` | `ghost` | `throw:1` | [TEST] `packages/core/src/a.test.ts` | {self.ARG} |\n"
        self.assertIn("STALE", self._kinds(rows))

    def test_duplicate_entry_fails(self) -> None:
        rows = self.GOOD.format(arg=self.ARG)
        self.assertIn("duplicate", self._kinds(rows + rows.splitlines()[2] + "\n"))

    def test_weak_argument_fails(self) -> None:
        self.assertIn("WEAK-ARG", self._kinds(self.GOOD.format(arg="[ARG] safe")))
        self.assertIn("WEAK-ARG", self._kinds(self.GOOD.format(arg="[ARG] TODO write the real argument for this scope later")))
        self.assertIn("NO-ARG", self._kinds(self.GOOD.format(arg=self.ARG[6:])))

    def test_missing_artifact_fails(self) -> None:
        rows = self.GOOD.format(arg=self.ARG).replace("a.test.ts` | [ARG] The", "gone.test.ts` | [ARG] The", 1)
        self.assertIn("MISSING-ARTIFACT", self._kinds(rows))

    def test_missing_proof_tier_fails(self) -> None:
        self.assertIn("NO-PROOF", self._kinds(self.GOOD.format(arg=self.ARG).replace("[TEST] ", "", 1)))

    def test_wrong_stats_fail(self) -> None:
        bad = {"files_scanned": 1, "files_with_boundaries": 1, "entries": 99, "operations": 6, "fv": 0, "fuzz": 0, "test": 3, "arg": 3}
        self.assertEqual(self._kinds(self.GOOD.format(arg=self.ARG), bad), ["STATS"])

    def test_new_operation_in_source_is_drift(self) -> None:
        root = self._repo(self.GOOD.format(arg=self.ARG))
        src = root / "packages/core/src/a.ts"
        src.write_text(src.read_text().replace("  void crypto", "  void fetch('https://x')\n  void crypto"), encoding="utf-8")
        kinds = sorted({p.split(" ")[0] for p in validate(root)[0]})
        self.assertEqual(kinds, ["DRIFT", "STATS"])


def main() -> int:
    parser = argparse.ArgumentParser(description="Zero-drift SAFETY.md security boundary audit linter")
    parser.add_argument("--stats", action="store_true")
    parser.add_argument("--dump-json", action="store_true")
    parser.add_argument("--skeleton", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()

    if args.self_test:
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(SelfTest)
        result = unittest.TextTestRunner(verbosity=1).run(suite)
        return 0 if result.wasSuccessful() else 1
    if args.dump_json:
        scanned, n_files, total_ops = scan_repo(REPO_ROOT)
        print(json.dumps(
            {"files": n_files, "operations": total_ops,
             "entries": [{"file": f, "scope": s, "signature": sig} for (f, s), sig in sorted(scanned.items())]},
            indent=2))
        return 0
    if args.skeleton:
        print(skeleton(REPO_ROOT))
        return 0

    problems, stats = validate(REPO_ROOT)
    if args.stats or not problems:
        e = max(stats["entries"], 1)
        print(
            f"safety audit: {stats['entries']} audited (file, scope) entries, {stats['operations']} boundary operations, "
            f"{stats['files_with_boundaries']}/{stats['files_scanned']} production files with boundaries"
        )
        print(
            f"proof tiers: [FV] {stats['fv']}/{e}, [FUZZ] {stats['fuzz']}/{e}, [TEST] {stats['test']}/{e}, [ARG] {stats['arg']}/{e}"
        )
    if problems:
        for p in problems:
            print(p, file=sys.stderr)
        print(f"safety audit: FAIL ({len(problems)} problem(s))", file=sys.stderr)
        return 1
    print("safety audit ok: 0 drift, 0 unaudited, 0 stale")
    return 0


if __name__ == "__main__":
    sys.exit(main())
