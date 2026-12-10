# The EIP-7702 sweeper threat (what SweepCheck detects)

A plain-language model of the attack this harness and SweepCheck target. Written
for the project; keep victim/case detail out of here and in private evidence files.

## What EIP-7702 changed

Before EIP-7702 (shipped in Ethereum's Pectra upgrade), an externally-owned
account — a normal wallet — had no code. 7702 lets an EOA *delegate* to a
contract: the account temporarily behaves as if it runs that contract's code.
On-chain this shows up as the account's code being set to the marker
`0xef0100` followed by the delegate contract's address.

Legitimate uses exist (batching, gas sponsorship, session keys). The abuse: an
attacker who can get a victim to sign a 7702 authorization points the victim's
own account at a **sweeper** contract. From then on, anything of value that
lands in the account is forwarded straight back out to the attacker's collector.

## The sweeper contract

The sweeper class SweepCheck fingerprints has two defining functions:

| function | selector | role |
|---|---|---|
| `initialize(address)` | `0xc4d66de8` | attacker sets the collector once (into slot 0) |
| `destination()` | `0xb269681d` | getter returning the collector (slot 0) |

On any entry to the delegated account, the sweeper reads the destination and
forwards the balance to it. The victim pays nothing — the attacker's relayer
funds gas — so there is no "pending transaction" for the victim to cancel.

Two real variants:
- **Full fingerprint** — both selectors present → classified `sweeper`.
- **`destination()`-only variant** — only `b269681d` present. Treated as
  `suspicious` unless slot 0 holds a non-zero forwarding address, in which case
  it is a `sweeper`. (SweepCheck's `api.js` encodes exactly this rule.)

`src/SampleSweeper7702.sol` in this repo is a faithful full-fingerprint fixture:
compiled, both selectors verified present in its runtime bytecode.

## Why a shared list works

The sweeper *code* is reused across victims far more than it is rewritten. If
you fingerprint one deployment, you catch the copies that share its bytecode.
That is the whole premise of SweepCheck's registry: a small fingerprint plus a
list of confirmed delegates and the collectors they feed. (See the
Elliptic/Wintermute public write-ups referenced in SweepCheck's own docs for the
scale of reuse after Pectra — cite those, don't restate numbers from memory.)

## What detection can and cannot promise

- It **can** flag that a malicious delegation is attached to an account, and
  where it forwards, the moment the delegation lands on-chain.
- It **cannot** stop the upstream compromise (phishing, a fake "support" wallet,
  a drained device) that produced the signature, and the window between the
  delegation landing and the sweep firing can be minutes. Detection is a warning
  layer, not a guarantee. SweepCheck is read-only forensics — never signing,
  transfers, or recovery.

## How this maps to the fixtures

| Fixture | Models | Caught by |
|---|---|---|
| `SampleSweeper7702.sol` | full-fingerprint 7702 sweeper (`initialize`+`destination`) | SweepCheck bytecode fingerprint; Slither `arbitrary-send-eth`; Mythril SWC-105/107/104 |
| `SampleDelegate7702.sol` | hardcoded-destination sweeper variant | Slither `low-level-calls`; Mythril SWC-104 |
| `SampleDrainer.sol` | approval-sweep ERC-20 drainer (phishing `approve` → `transferFrom`) | Slither `arbitrary-send-erc20` |

The finding-by-finding reading lives with the fixtures in the review-harness
project; `tools/triage.py` here applies the same classification.
