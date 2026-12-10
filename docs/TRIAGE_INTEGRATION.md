# Harness → SweepCheck integration

> `tools/triage.py` lives in this repo. The fixtures and the Slither+Mythril
> runner it was factored out of are in the separate review-harness project; the
> "verified in this build" results below were produced there.

How this harness feeds SweepCheck without over-claiming. SweepCheck is a
**read-only on-chain checker** (JS/Node): it reads an address's 7702 delegation
and matches it against a fingerprint + registry. It does **not** analyze Solidity
source. This harness does the source/bytecode side and hands SweepCheck a
registry-ready, evidence-tiered draft.

## The pipeline

```
candidate contract (source + real on-chain address)
        │
        ▼
  triage.py
    ├── solc --bin-runtime  → scan for fingerprint selectors
    │                          c4d66de8 (initialize) + b269681d (destination)
    ├── slither             → which drainer detectors fire
    └── classify (mirrors api.js) → schema-valid sweepcheck-registry-2 entry
        │
        ▼
  triage-out/<address>.json   →  review  →  SweepCheck registry/sweepers.json
```

```bash
python3 tools/triage.py \
  --sol path/to/candidate.sol \
  --address 0x<real-on-chain-delegate> \
  --chain bsc \
  [--forwards-to 0x<collector-from-a-live-slot0-read>]
```

## Evidence-tier mapping (never over-claims)

This is the core discipline — it mirrors `registry/PROCESS.md`:

| what triage found | tier it emits | integrators may |
|---|---|---|
| full or partial **bytecode fingerprint** match | `pattern-match` | treat as advisory — never block on it alone |
| **static** drainer pattern only (Slither `arbitrary-send-*`), no fingerprint | `reverify-pending` | advisory only |
| nothing | `reverify-pending` (`kind: unknown`) | advisory only |

Triage **never** emits `checked-live` or `known`. Those require an on-chain
`eth_getCode` + slot-0 read on the stated date — work only you can do and
confirm. The emitted `note` records the method and date and says explicitly that
a live check is needed to upgrade. This is why triage output is a *proposed*
entry, not a merged one.

`forwardsTo` is only ever written from a value **you** pass via `--forwards-to`,
which per PROCESS.md rule 5 must come from a live slot-0 read — triage never
guesses a collector.

## Verified in this build (evidence state: VERIFIED)

Run on 2026-12-09/10, solc 0.8.26, Slither 0.11.6, Mythril 0.24.8, Node 22:

- `SampleSweeper7702.sol` → both fingerprint selectors confirmed present in
  runtime bytecode → triage emits `kind: sweeper`, `evidence: pattern-match`.
- `SampleDrainer.sol` → no fingerprint, Slither `arbitrary-send-erc20` →
  triage emits `kind: suspicious`, `evidence: reverify-pending`.
- Both emitted entries pass SweepCheck's own `test/smoke.js` field rules.
  Injecting the `pattern-match` entry into a copy of `registry/sweepers.json`
  and running the repo's real `node test/smoke.js` added **zero** new failures
  (its registry checks for the entry all passed).

## Note on current SweepCheck `main`

At the time of this build, `node test/smoke.js` on `main` fails two
**pre-existing** checks, unrelated to this harness:
1. `collectors 0x4687239e…: fedBy` — the known missing-`fedBy` item.
2. `api.js` and `extension/api.js` not byte-identical — the two have drifted.

Neither is caused by triage output. The extension drift is a one-line re-sync if
you want it fixed.

## What is NOT done here (honest)

- No real registry entries were added to SweepCheck. Real entries need real
  on-chain addresses confirmed live — triage will not fabricate those, and this
  build added none.
- The Foundry behavior tests still require Foundry (blocked in this sandbox;
  runs under the Dockerfile).
