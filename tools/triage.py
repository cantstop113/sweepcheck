#!/usr/bin/env python3
"""
triage.py — turn a candidate sweeper contract into a SweepCheck registry entry.

This is the bridge between the harness and SweepCheck. SweepCheck is a read-only
on-chain checker; it does not analyze Solidity source. So this tool does the
source/bytecode side: given a suspected sweeper contract (source + its real
on-chain address), it

  1. compiles the runtime bytecode and scans it for SweepCheck's fingerprint
     selectors  c4d66de8 (initialize(address)) + b269681d (destination());
  2. runs Slither and records which drainer-relevant detectors fired;
  3. classifies `kind` using the SAME logic as SweepCheck's api.js; and
  4. emits a schema-valid `sweepcheck-registry-2` delegate entry at a
     CONSERVATIVE evidence tier.

Evidence discipline (matches registry/PROCESS.md — it never over-claims):
  * bytecode fingerprint match  -> "pattern-match"   (advisory; never a block)
  * static drainer pattern only -> "reverify-pending"(advisory; no on-chain proof)
  * it NEVER emits "checked-live" or "known" — those require an on-chain
    eth_getCode / slot-0 read that only you can do and confirm.

So the output is a PROPOSED entry for review, not a confirmed one. You upgrade
it per PROCESS.md after a live check.

Usage:
  python3 tools/triage.py --sol path/to/candidate.sol \
      --address 0xdeadbeef... --chain bsc [--forwards-to 0x...] [--solc 0.8.26]
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, datetime

# --- vocab mirrored from test/smoke.js, kept in lockstep with the registry ---
CHAINS = ["ethereum", "bsc", "base", "optimism", "arbitrum", "polygon", "linea", "scroll"]
DELEGATE_KINDS = ["sweeper", "suspicious", "safe"]
EVIDENCE = ["known", "checked-live", "pattern-match", "reverify-pending"]
ADDR_RE = re.compile(r"^0x[0-9a-f]{40}$")

# SweepCheck's bytecode fingerprint (api.js SWEEPER_FINGERPRINT).
FP_INIT = "c4d66de8"          # initialize(address)
FP_DEST = "b269681d"          # destination()

CHAIN_DISPLAY = {
    "ethereum": "Ethereum", "bsc": "BNB Chain", "base": "Base",
    "optimism": "Optimism", "arbitrum": "Arbitrum", "polygon": "Polygon",
    "linea": "Linea", "scroll": "Scroll",
}
# Detectors that indicate drain/sweep behaviour when no fingerprint is present.
DRAINER_DETECTORS = {"arbitrary-send-eth", "arbitrary-send-erc20"}


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def runtime_bytecode(sol_path, solc_ver):
    out = run(["solc", "--bin-runtime", sol_path])
    # solc prints "Binary of the runtime part:" then the hex on the next line(s)
    hexes = re.findall(r"\b([0-9a-fA-F]{40,})\b", out.stdout)
    return (max(hexes, key=len).lower() if hexes else ""), out.stderr.strip()


def slither_detectors(sol_path):
    """Run slither in an isolated temp dir (no foundry.toml) and return the set
    of detector names that fired."""
    tmp = tempfile.mkdtemp(prefix="triage_sl_")
    try:
        dst = os.path.join(tmp, os.path.basename(sol_path))
        shutil.copyfile(sol_path, dst)
        out = run(["slither", dst, "--compile-force-framework", "solc"], cwd=tmp)
        return set(re.findall(r"Detector:\s*([a-z0-9-]+)", out.stderr))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def classify(fp_full, fp_partial, has_forward, drainer_hit):
    """Mirror api.js: full fingerprint => sweeper; destination()-only => sweeper
    iff a non-zero forwarding address exists, else suspicious; otherwise fall
    back to static evidence."""
    if fp_full:
        return "sweeper", "pattern-match", "EIP-7702 forwarder sweeper"
    if fp_partial:
        if has_forward:
            return "sweeper", "pattern-match", "Forwarder sweeper, destination()-only variant"
        return "suspicious", "pattern-match", "Possible forwarder sweeper, destination()-only, unconfirmed"
    if drainer_hit:
        return "suspicious", "reverify-pending", "Static-flagged drainer pattern, unconfirmed on-chain"
    return "unknown", "reverify-pending", "No sweeper fingerprint or drainer pattern found"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sol", required=True)
    ap.add_argument("--address", required=True, help="the real on-chain delegate address")
    ap.add_argument("--chain", required=True, choices=CHAINS)
    ap.add_argument("--forwards-to", default=None,
                    help="collector from a LIVE slot-0 read only (PROCESS.md rule 5)")
    ap.add_argument("--solc", default="0.8.26")
    ap.add_argument("--out-dir", default="triage-out")
    args = ap.parse_args()

    addr = args.address.lower()
    if not ADDR_RE.match(addr):
        sys.exit(f"ERROR: --address must match ^0x[0-9a-f]{{40}}$ (got {args.address})")
    fwd = args.forwards_to.lower() if args.forwards_to else None
    if fwd and not ADDR_RE.match(fwd):
        sys.exit(f"ERROR: --forwards-to must be a lowercase address (got {args.forwards_to})")

    date = datetime.date.today().isoformat()
    rt, solc_err = runtime_bytecode(args.sol, args.solc)
    if not rt:
        sys.exit(f"ERROR: could not compile runtime bytecode.\n{solc_err}")

    has_init = FP_INIT in rt
    has_dest = FP_DEST in rt
    fp_full = has_init and has_dest
    fp_partial = has_dest and not has_init

    dets = slither_detectors(args.sol)
    drainer_hit = bool(dets & DRAINER_DETECTORS)

    kind, evidence, label_base = classify(fp_full, fp_partial, bool(fwd), drainer_hit)
    label = f"{label_base} ({CHAIN_DISPLAY[args.chain]})"

    fp_state = "full [c4d66de8 + b269681d]" if fp_full else \
               "partial [b269681d only]" if fp_partial else "none"
    note = (
        f"Static triage {date}: solc {args.solc} bytecode selector scan + "
        f"slither drainer detectors. Fingerprint {fp_state}. "
        f"Slither fired: {', '.join(sorted(dets)) or 'none'}. "
        f"PROPOSED entry at '{evidence}' (advisory) — needs a live on-chain "
        f"eth_getCode + slot-0 read to upgrade to checked-live per PROCESS.md; "
        f"do not block integrators on it until confirmed."
    )

    entry = {
        "address": addr,
        "chain": args.chain,
        "kind": kind if kind in DELEGATE_KINDS else "suspicious",
        "label": label,
        "evidence": evidence,
        "verified": None,
        "note": note,
    }
    if fwd:
        entry["forwardsTo"] = fwd  # supplied from a live slot-0 read by the analyst

    # Self-validate against smoke.js field rules (does NOT run full CI).
    checks = {
        "address format": bool(ADDR_RE.match(entry["address"])),
        "chain in vocab": entry["chain"] in CHAINS,
        "kind valid": entry["kind"] in DELEGATE_KINDS,
        "evidence valid": entry["evidence"] in EVIDENCE,
        "label present": isinstance(entry["label"], str) and len(entry["label"]) > 0,
        "forwardsTo format": (fwd is None) or bool(ADDR_RE.match(fwd)),
    }

    os.makedirs(args.out_dir, exist_ok=True)
    out_path = os.path.join(args.out_dir, f"{addr}.json")
    with open(out_path, "w") as f:
        json.dump(entry, f, indent=2)

    print("=" * 64)
    print("SweepCheck registry triage — PROPOSED entry (review before merge)")
    print("=" * 64)
    print(f"fingerprint selectors: init(c4d66de8)={has_init}  dest(b269681d)={has_dest}  -> {fp_state}")
    print(f"slither detectors    : {', '.join(sorted(dets)) or 'none'}")
    print(f"classification       : kind={entry['kind']}  evidence={entry['evidence']}")
    print("-" * 64)
    print(json.dumps(entry, indent=2))
    print("-" * 64)
    print("smoke.js field checks:")
    for k, v in checks.items():
        print(f"  [{'PASS' if v else 'FAIL'}] {k}")
    print(f"written: {out_path}")
    if not all(checks.values()):
        sys.exit(1)


if __name__ == "__main__":
    main()
