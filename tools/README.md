# tools/

Developer tooling for maintaining the registry. Not shipped to end users and not
part of the read-only checker.

## triage.py

Turns a candidate sweeper contract (Solidity source + its real on-chain address)
into an evidence-tiered, schema-valid `sweepcheck-registry-2` delegate entry.

It scans the compiled runtime bytecode for the fingerprint selectors
`c4d66de8` (`initialize(address)`) + `b269681d` (`destination()`), runs Slither,
classifies `kind` with the same logic as `api.js`, and emits an entry at a
**conservative** tier — `pattern-match` for a bytecode fingerprint match,
`reverify-pending` for a static-only drainer pattern. It never emits
`checked-live`/`known`; those require your live on-chain read (see
`docs/TRIAGE_INTEGRATION.md` and `registry/PROCESS.md`).

```bash
pip install slither-analyzer solc-select     # one-time
solc-select install 0.8.26 && solc-select use 0.8.26
python3 tools/triage.py --sol path/to/candidate.sol \
    --address 0x<real-on-chain-delegate> --chain bsc \
    [--forwards-to 0x<collector-from-live-slot0-read>]
```

The full harness (fixtures, Slither+Mythril runner, Dockerfile) that this tool
was factored out of is a separate project; this repo carries only `triage.py`
and the docs.
