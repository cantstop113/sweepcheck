// SweepCheck API — the same read-only wallet/token checks the page runs,
// available as plain JS so any script (or another program, after a quick
// port) can get the result as a plain JSON object instead of a rendered page.
//
// No backend, no build step: this file is loaded with a plain
// <script src="api.js"></script> tag (or `require`d under Node for testing)
// and attaches everything to `window.SweepCheckAPI` in the browser.
//
// See API.md at the repo root for the documented shape of check() results
// and a usage example.
//
// Nothing here ever asks for, stores, or transmits a private key or recovery
// phrase. Every lookup is a read-only JSON-RPC call to a public node.

(function (root) {
  "use strict";

  const CHAINS = {
    bsc:      { name: "BNB Chain", native: "BNB", explorer: "https://bscscan.com",
                rpcs: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com"] },
    base:     { name: "Base", native: "ETH", explorer: "https://basescan.org",
                logsApi: "https://base.blockscout.com",
                rpcs: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"] },
    optimism: { name: "Optimism", native: "ETH", explorer: "https://optimistic.etherscan.io",
                logsApi: "https://optimism.blockscout.com",
                rpcs: ["https://optimism-rpc.publicnode.com"] },
    ethereum: { name: "Ethereum", native: "ETH", explorer: "https://etherscan.io",
                logsApi: "https://eth.blockscout.com",
                rpcs: ["https://ethereum-rpc.publicnode.com"] },
    arbitrum: { name: "Arbitrum", native: "ETH", explorer: "https://arbiscan.io",
                logsApi: "https://arbitrum.blockscout.com",
                rpcs: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-rpc.publicnode.com"] },
    polygon:  { name: "Polygon", native: "POL", explorer: "https://polygonscan.com",
                logsApi: "https://polygon.blockscout.com",
                rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"] },
    linea:    { name: "Linea", native: "ETH", explorer: "https://lineascan.io",
                rpcs: ["https://rpc.linea.build", "https://linea-rpc.publicnode.com"] },
    scroll:   { name: "Scroll", native: "ETH", explorer: "https://scrollscan.com",
                logsApi: "https://scroll.blockscout.com",
                rpcs: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"] },
  };

  // Delegate contracts seen in the wild. "sweeper" entries were verified on-chain
  // during a real incident investigation (Oct 2026). Labels are evidence, not accusations
  // against anyone but the code's observed behavior.
  const KNOWN_DELEGATES = {
    "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b": { kind: "safe",    label: "MetaMask Smart Account (official EIP-7702 Delegator)" },
    "0x9db96924a0b0b9a83fe2368b29539561a9c696d8": { kind: "sweeper", label: "\"Forwarder\" sweeper (BNB Chain)" },
    "0x86e415756170ef48e0e9052b8a8a7bd4783a77ca": { kind: "sweeper", label: "Forwarder-pattern sweeper (BNB Chain)" },
    "0x7c802f062c67058d0dd40b041204b960e8bde26a": { kind: "sweeper", label: "Forwarder-pattern sweeper (Base)" },
    "0xcefd060da801a3f004d6b307f4cab943d1c9b45b": { kind: "sweeper", label: "Forwarder-pattern sweeper (Optimism)" },
    "0xe25db171b622ce6f9e262a0ac84d73790bb54365": { kind: "sweeper", label: "Forwarder-pattern sweeper (BNB Chain)" },
    "0x57678b37823e47b13c17cab41b1e9c264c9d93a3": { kind: "suspicious", label: "Generic executor used by key-testing bots (Base)" },
    // Found 2026-11-28 scanning all 222 blacklisted wallets on one BNB Chain token.
    // Neither exposes initialize(address), so the two-selector fingerprint missed both.
    "0xa19160b1b01396da5fb72927c033fd71c62d79df": { kind: "sweeper", label: "Forwarder sweeper, destination()-only variant (BNB Chain)" },
    "0xb038def033abf8bccfc16f917f037dfd1a014217": { kind: "sweeper", label: "Forwarder sweeper, destination()-only variant, large build (BNB Chain)" },
  };

  // Permit2: one canonical address, deployed to the same address on every chain
  // that has it. Confirmed deployed and source-verified on BNB Chain 2026-11-11.
  //
  // Why this matters: an approval routed through Permit2 is TWO layers deep.
  // The token-level approval points at Permit2 itself, which looks entirely
  // routine because most major routers use it. The address that can actually
  // move the funds sits one layer down, in Permit2's own allowance mapping. A
  // checker that only reads token-level allowances reports nothing at all.
  const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";

  const KNOWN_SPENDERS = {
    "0x1111111254eeb25477b68fb85ed929f73a960582": "1inch router v5 (legitimate swap router)",
    "0xac4c6e212a361c968f1725b4d055b47e63f80b75": "SushiSwap RedSnwapper router (legitimate swap router)",
    "0x8157a9d65807521fbb8db8f37eeecefdd247e9b1": "Contract pre-approved by an attacker in a real incident",
    "0x000000000022d473030f116ddee9f6b43ac78ba3": "Permit2 (shared approval contract used by most major routers — routine by itself, but it means the real spender is one layer down; see the permit2 section)",
  };

  // ---- Single source: registry/sweepers.json -----------------------------
  // The published registry feed is the PRIMARY source for the two lists
  // above: the first check() merges it in, and the hardcoded entries only
  // survive where the feed is silent (or unreachable). Loading is lazy and
  // cached once, so page load never blocks on it.
  //
  // Two URLs are tried in order, then the hardcoded lists simply stay in
  // force: the relative path works on GitHub Pages / any same-origin host,
  // the absolute URL covers the browser extension (whose own copy of this
  // file has no registry/ directory next to it). If fetch is missing
  // entirely (bare Node require, very old browsers) or the page is opened
  // over file://, both fetches fail fast and the offline fallback holds —
  // which is why this file still works with no network at all.
  const REGISTRY_URLS = [
    "registry/sweepers.json",
    "https://cantstop113.github.io/sweepcheck/registry/sweepers.json",
  ];
  const REGISTRY_SCHEMA = "sweepcheck-registry-2";
  // address -> "attacker" | "router" | "safe", from the feed's spenders list.
  // Used alongside the label text when deciding how scary an approval is.
  const SPENDER_KINDS = {};
  let registryLoad = null;

  function applyRegistry(reg) {
    if (!reg || reg.schema !== REGISTRY_SCHEMA) return false;
    // Single-source the fingerprint: the feed's selector list is what the tool
    // matches against, so updating it there updates every consumer. Only
    // well-formed hex selectors are taken; anything else leaves the current
    // list untouched.
    if (Array.isArray(reg.fingerprint) && reg.fingerprint.length) {
      const sel = reg.fingerprint
        .filter((s) => typeof s === "string" && /^[0-9a-fA-F]{1,8}$/.test(s))
        .map((s) => s.toLowerCase());
      if (sel.length) {
        SWEEPER_FINGERPRINT.length = 0;
        sel.forEach((s) => SWEEPER_FINGERPRINT.push(s));
      }
    }
    // Feed entries win on conflict; hardcoded entries fill any gap the feed
    // doesn't cover. Both maps are mutated in place so anything already
    // holding a reference (window.SweepCheckAPI.KNOWN_DELEGATES) sees the
    // merge. Addresses are deduped by lowercase key.
    (reg.delegates || []).forEach((e) => {
      if (!e || !isAddr(e.address)) return;
      KNOWN_DELEGATES[e.address.toLowerCase()] = { kind: e.kind || "unknown", label: e.label || e.address };
    });
    (reg.spenders || []).forEach((e) => {
      if (!e || !isAddr(e.address)) return;
      const a = e.address.toLowerCase();
      KNOWN_SPENDERS[a] = e.label || a;
      SPENDER_KINDS[a] = e.kind || "unknown";
    });
    return true;
  }

  // Resolves once the feed has been applied (or definitively skipped).
  // Never rejects: a failed feed load is not an error, it's the fallback.
  function loadRegistry() {
    if (registryLoad) return registryLoad;
    registryLoad = (async () => {
      if (typeof fetch !== "function") return null;
      for (const url of REGISTRY_URLS) {
        try {
          const opts = { cache: "no-cache" };
          if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) opts.signal = AbortSignal.timeout(5000);
          const r = await fetch(url, opts);
          if (!r || !r.ok) continue;
          const reg = await r.json();
          if (applyRegistry(reg)) return reg;
        } catch (e) { /* try the next URL, then fall back to the hardcoded lists */ }
      }
      return null;
    })();
    return registryLoad;
  }

  const SEL = { balanceOf: "0x70a08231", isBlacklisted: "0xfe575a87", allowance: "0xdd62ed3e",
                decimals: "0x313ce567", symbol: "0x95d89b41",
                // Permit2.allowance(owner, token, spender) -> (uint160 amount, uint48 expiration, uint48 nonce)
                permit2Allowance: "0x927da105" };
  // Permit2.lockdown(TokenSpenderPair[]) — one call that batch-revokes Permit2 approvals.
  const PERMIT2_LOCKDOWN_SEL = "0xcc53287f";
  const UINT160_MAX = (2n ** 160n) - 1n;
  const UINT48_MAX = (2n ** 48n) - 1n;
  // Forwarder sweeper fingerprint: initialize(address) + destination() selectors in bytecode.
  const SWEEPER_FINGERPRINT = ["c4d66de8", "b269681d"];
  // Weaker signal, and the reason this exists: not every sweeper family exposes
  // initialize(address). In the NLC incident (scanned 2026-11-28), 65 of 116 compromised
  // wallets delegated to 0xa19160b1…, and one more to 0xb038def0… — both expose
  // destination() with no initialize(address), so the two-selector fingerprint missed
  // them entirely and their victims were told only "unrecognized contract".
  //
  // What actually matters is destination() plus a non-zero forwarding address sitting in
  // the delegated account's own storage slot 0. That pair is treated as a sweeper.
  // destination() with an empty slot 0 is reported as suspicious, not confirmed.
  const SWEEPER_DESTINATION_SEL = "b269681d";

  const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test((a || "").trim());
  const pad = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const hexToBig = (h) => (h && h !== "0x" ? BigInt(h) : 0n);

  // Per-request time limits. Without them a public endpoint that accepts the
  // connection and then never answers holds the whole check until the
  // caller's wall-clock cap (CLI 120s, hosted 50s) — and the next RPC in the
  // list never gets tried. With them, a hung endpoint fails over like a dead
  // one. Mutable so tests and embedders can tune them; 0 turns a limit off.
  const TIMEOUTS = { rpcMs: 10000, explorerMs: 15000 };

  // fetch + body read under one time limit (the body can stall too). `read`
  // turns the Response into whatever the caller needs. Where AbortController
  // is missing, it degrades to a plain fetch with no limit.
  async function timedFetch(url, opts, ms, read) {
    if (!ms || typeof AbortController === "undefined") return read(await fetch(url, opts));
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      return await read(await fetch(url, Object.assign({}, opts, { signal: ctrl.signal })));
    } catch (e) {
      if (ctrl.signal.aborted) throw new Error("timed out after " + ms + "ms");
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  async function rpc(chainKey, method, params) {
    const errs = [];
    for (const url of CHAINS[chainKey].rpcs) {
      try {
        const j = await timedFetch(url, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, TIMEOUTS.rpcMs, (r) => r.json());
        if (j.error) { errs.push(j.error.message || "rpc error"); continue; }
        return j.result;
      } catch (e) { errs.push(String(e && e.message || e)); }
    }
    const err = new Error("All RPC endpoints failed: " + errs.join(" | "));
    err.rpcFailure = true; throw err;
  }

  async function ethCall(chainKey, to, data) {
    try { return await rpc(chainKey, "eth_call", [{ to, data }, "latest"]); }
    catch (e) { if (e.rpcFailure && /revert|execution/i.test(e.message)) return null; if (e.rpcFailure) return null; throw e; }
  }

  function formatUnits(v, d) {
    const neg = v < 0n; if (neg) v = -v;
    const base = 10n ** BigInt(d); const whole = v / base; let frac = (v % base).toString().padStart(d, "0").replace(/0+$/, "");
    if (frac.length > 6) frac = frac.slice(0, 6);
    return (neg ? "-" : "") + whole.toLocaleString("en-US") + (frac ? "." + frac : "");
  }

  function decodeString(hex) {
    if (!hex || hex === "0x") return null;
    const h = hex.slice(2);
    try {
      if (h.length >= 128) {
        const len = parseInt(h.slice(64, 128), 16);
        const bytes = h.slice(128, 128 + len * 2);
        return decodeURIComponent(bytes.replace(/(..)/g, "%$1"));
      }
      return decodeURIComponent(h.replace(/00+$/, "").replace(/(..)/g, "%$1"));
    } catch { return null; }
  }

  // Checks one wallet address on one chain: delegation (EIP-7702 sweeper),
  // native balance, tx count. Returns a plain, JSON-serializable object.
  async function checkWallet(chainKey, address) {
    if (!isAddr(address)) throw new Error("That doesn't look like a wallet address (0x followed by 40 characters).");
    await loadRegistry();
    const addr = address.trim();
    const [code, bal, nonce] = await Promise.all([
      rpc(chainKey, "eth_getCode", [addr, "latest"]),
      rpc(chainKey, "eth_getBalance", [addr, "latest"]),
      rpc(chainKey, "eth_getTransactionCount", [addr, "latest"]),
    ]);
    const out = { chain: chainKey, address: addr, nativeBalance: formatUnits(hexToBig(bal), 18),
      txCount: Number(hexToBig(nonce)), type: "wallet", delegate: null, findings: [] };
    const c = (code || "0x").toLowerCase();
    if (c === "0x") {
      out.type = "wallet";
      out.findings.push({ level: "ok", evidence: "checked live",
        text: "No delegation or code is attached. This looks like a normal wallet. (This can't prove the key is safe, only that no sweeper code is attached.)" });
    } else if (c.startsWith("0xef0100") && c.length === 48) {
      out.type = "delegated";
      const d = "0x" + c.slice(8);
      const known = KNOWN_DELEGATES[d];
      const dcode = ((await rpc(chainKey, "eth_getCode", [d, "latest"])) || "0x").toLowerCase();
      const fingerprint = SWEEPER_FINGERPRINT.every((s) => dcode.includes(s));
      const partialFingerprint = !fingerprint && dcode.includes(SWEEPER_DESTINATION_SEL);
      let dest = null;
      if (fingerprint || partialFingerprint) {
        const slot0 = (await rpc(chainKey, "eth_getStorageAt", [addr, "0x0", "latest"])) || "0x";
        const s = slot0.replace(/^0x/, "").padStart(64, "0");
        const a = "0x" + s.slice(-40);
        if (!/^0x0{40}$/.test(a)) dest = a;
      }
      // A full fingerprint is a sweeper. destination() on its own is a sweeper only when
      // this wallet's slot 0 actually holds a forwarding address; otherwise it is flagged
      // suspicious rather than confirmed.
      const inferredKind = fingerprint ? "sweeper" : partialFingerprint ? (dest ? "sweeper" : "suspicious") : "unknown";
      out.delegate = { address: d, label: known ? known.label : null, kind: known ? known.kind : inferredKind,
        fingerprint, partialFingerprint, forwardsTo: dest };
      if (out.delegate.kind === "sweeper") {
        const ev = known ? "checked live + known sweeper"
          : fingerprint ? "checked live + bytecode fingerprint"
          : "checked live + forwarding address read from this wallet";
        out.findings.push({ level: "danger", evidence: ev,
          text: "A SWEEPER is attached to this wallet. Any coins sent to it get forwarded to someone else within seconds. Assume the private key is stolen." + (dest ? " Coins are being forwarded to " + dest + "." : "") });
      } else if (out.delegate.kind === "safe") {
        out.findings.push({ level: "info", evidence: "checked live",
          text: "Upgraded to " + (known ? known.label : d) + ". This is normal if YOU turned on MetaMask's smart account. If you didn't, treat it as suspicious." });
      } else if (out.delegate.kind === "suspicious") {
        out.findings.push({ level: "danger", evidence: known ? "checked live + known address" : "checked live + sweeper-shaped code",
          text: known
            ? "Delegated to " + known.label + ". Assume the private key is stolen."
            : "This wallet runs code from an unrecognized contract (" + d + ") that exposes a forwarding function used by sweepers. No forwarding address is set yet, so nothing is being taken right now, but if you didn't set this up yourself, assume the private key is stolen." });
      } else {
        out.findings.push({ level: "warn", evidence: "checked live",
          text: "This wallet runs code from an unrecognized contract (" + d + "). If you didn't set this up yourself, assume the private key is stolen." });
      }
    } else {
      out.type = "contract";
      out.findings.push({ level: "info", evidence: "checked live", text: "This address is a smart contract, not a personal wallet." });
    }
    return out;
  }

  // Reads Permit2's own allowance for one (owner, token, spender) triple.
  // Returns null if the call fails or returns nothing, otherwise the three
  // unpacked values as BigInts.
  async function readPermit2Allowance(chainKey, owner, token, spender) {
    const h = await ethCall(chainKey, PERMIT2, SEL.permit2Allowance + pad(owner) + pad(token) + pad(spender));
    if (!h || h.length < 2 + 192) return null;
    const word = (i) => BigInt("0x" + h.slice(2 + i * 64, 2 + (i + 1) * 64));
    return { amount: word(0), expiration: word(1), nonce: word(2) };
  }

  // The chain's own clock. Permit2 treats an allowance as dead once
  // block.timestamp > expiration, so "is this still live?" is answered against
  // the chain, not against the viewer's computer clock.
  async function chainNow(chainKey) {
    try {
      const b = await rpc(chainKey, "eth_getBlockByNumber", ["latest", false]);
      if (b && b.timestamp) return BigInt(b.timestamp);
    } catch (e) { /* fall through to local clock */ }
    return BigInt(Math.floor(Date.now() / 1000));
  }

  // Checks one token for one owner on one chain: blacklist status and
  // approvals (allowances) to a fixed set of known spenders plus any extra
  // spender addresses passed in. Returns a plain, JSON-serializable object.
  async function checkToken(chainKey, owner, token, extraSpenders) {
    if (!isAddr(token)) throw new Error("Token address isn't valid.");
    await loadRegistry();
    const [sym, dec, bal, bl] = await Promise.all([
      ethCall(chainKey, token, SEL.symbol),
      ethCall(chainKey, token, SEL.decimals),
      ethCall(chainKey, token, SEL.balanceOf + pad(owner)),
      ethCall(chainKey, token, SEL.isBlacklisted + pad(owner)),
    ]);
    const decimals = dec ? Number(hexToBig(dec)) : 18;
    const res = { token, symbol: decodeString(sym) || "token", balance: bal ? formatUnits(hexToBig(bal), decimals) : "unknown",
      blacklisted: bl == null ? null : hexToBig(bl) === 1n, allowances: [], findings: [] };
    if (res.blacklisted === true) res.findings.push({ level: "warn", evidence: "checked live",
      text: "This wallet is BLACKLISTED on the " + res.symbol + " token. Its " + res.symbol + " can't move until the token's team lifts it. Only that team can do so." });
    const spenders = [...new Set([owner.toLowerCase(), ...Object.keys(KNOWN_SPENDERS), ...(extraSpenders || []).filter(isAddr).map((s) => s.toLowerCase())])];
    for (const s of spenders) {
      const a = await ethCall(chainKey, token, SEL.allowance + pad(owner) + pad(s));
      const v = hexToBig(a);
      if (v > 0n) {
        const unlimited = v > (2n ** 255n);
        const label = s === owner.toLowerCase() ? "the wallet itself (unusual: often set by attackers)" : (KNOWN_SPENDERS[s] || "unrecognized address");
        res.allowances.push({ spender: s, label, amount: unlimited ? "UNLIMITED" : formatUnits(v, decimals) });
        const risky = s === owner.toLowerCase() || !KNOWN_SPENDERS[s] || SPENDER_KINDS[s] === "attacker" || /attacker/.test(KNOWN_SPENDERS[s] || "");
        res.findings.push({ level: risky ? "warn" : "info", evidence: "checked live",
          text: (unlimited ? "Unlimited" : formatUnits(v, decimals)) + " " + res.symbol + " approved to " + label + " (" + s + ")." });
      }
    }

    // Second layer: Permit2. The token-level loop above can only ever see an
    // approval pointing AT Permit2, which looks routine. The address that can
    // actually move the tokens lives in Permit2's own allowance mapping, so it
    // has to be read separately, one spender at a time.
    //
    // Honest limitation: Permit2 allowances cannot be enumerated from a
    // contract read. This covers the addresses SweepCheck knows to ask about.
    // Finding nothing here is NOT proof that no Permit2 approval exists — that
    // needs an event-log scan of Permit2 filtered by this wallet.
    const tokenToPermit2 = res.allowances.find((a) => a.spender === PERMIT2);
    const candidates = [...new Set([
      owner.toLowerCase(),
      ...Object.keys(KNOWN_SPENDERS),
      ...Object.keys(KNOWN_DELEGATES),
      ...(extraSpenders || []).filter(isAddr).map((s) => s.toLowerCase()),
    ])].filter((s) => s !== PERMIT2);
    res.permit2 = {
      contract: PERMIT2,
      approvedToPermit2: !!tokenToPermit2,
      spendersChecked: candidates,
      allowances: [],
      complete: false,
      note: "Permit2 allowances can only be read one spender at a time, so this covers known addresses only. A complete answer needs an event-log scan of Permit2 for this wallet.",
    };
    const now = await chainNow(chainKey);
    const probes = await Promise.all(candidates.map(async (s) => {
      try { return { s, p: await readPermit2Allowance(chainKey, owner, token, s) }; }
      catch (e) { return { s, p: null }; }
    }));
    for (const { s, p } of probes) {
      if (!p || p.amount === 0n) continue;
      const unlimited = p.amount >= UINT160_MAX;
      const neverExpires = p.expiration >= UINT48_MAX;
      const unexpired = p.expiration >= now;
      // An inner Permit2 approval can only actually move tokens while the
      // token-level approval to Permit2 is also in place. Without it the
      // approval is dormant, not harmless: re-approving Permit2 reactivates it.
      const usableNow = unexpired && !!tokenToPermit2;
      const amountText = unlimited ? "unlimited" : formatUnits(p.amount, decimals);
      const expiryText = neverExpires ? "never" : new Date(Number(p.expiration) * 1000).toISOString();
      const label = s === owner.toLowerCase() ? "the wallet itself (unusual: often set by attackers)"
        : (KNOWN_SPENDERS[s] || (KNOWN_DELEGATES[s] && KNOWN_DELEGATES[s].label) || "unrecognized address");
      res.permit2.allowances.push({ spender: s, label, amount: unlimited ? "UNLIMITED" : formatUnits(p.amount, decimals),
        expiration: expiryText, expired: !unexpired, usableNow, nonce: p.nonce.toString() });
      let text;
      if (!unexpired) {
        text = "Expired Permit2 approval (no longer usable): " + amountText + " " + res.symbol + " to " + label + " (" + s + "), expired " + expiryText + ".";
      } else if (usableNow) {
        text = "LIVE Permit2 approval: " + amountText + " " + res.symbol + " to " + label + " (" + s + "), expiry " + expiryText
          + ". This does NOT appear as a token approval to that address — it sits inside Permit2. Revoke it with Permit2's lockdown() call (selector " + PERMIT2_LOCKDOWN_SEL + ").";
      } else {
        text = "Dormant Permit2 approval: " + amountText + " " + res.symbol + " to " + label + " (" + s + "), expiry " + expiryText
          + ". It cannot move tokens right now because this wallet has no token-level approval to Permit2 — but approving Permit2 again would reactivate it. Revoke it with Permit2's lockdown() call (selector " + PERMIT2_LOCKDOWN_SEL + ").";
      }
      res.findings.push({ level: unexpired ? "warn" : "info", evidence: "checked live", text });
    }
    if (tokenToPermit2 && !res.permit2.allowances.length) {
      res.findings.push({ level: "info", evidence: "checked live",
        text: "This wallet has approved Permit2, which is normal on its own. No Permit2 approval was found for any address SweepCheck knows to ask about — but Permit2 can only be read one spender at a time, so that is not proof there is none." });
    }
    return res;
  }

  // ---- Permit2 event-log scan (discovery layer) ------------------------
  // The contract-read layer above can only ask about spenders it already
  // knows. This layer closes that gap: Permit2's own Approval/Permit events
  // filtered by this wallet enumerate EVERY standing approval it has set
  // through Permit2 — including spenders SweepCheck has never heard of.
  // Events give discovery; a live allowance() read then confirms current
  // state, so a lockdown or expiry never reports as live.
  //
  // topic0 values are precomputed from the canonical event signatures
  // (same pattern as SEL above — public constants, no keccak dependency).
  // Both were cross-checked: keccak256 locally reproduces the4byte.directory
  // registry records for these exact signatures, and the signature text was
  // confirmed against Uniswap's permit2 IAllowanceTransfer.sol. Note
  // Approval carries NO nonce (amount, expiration only); Permit carries it.
  const PERMIT2_EVENT_TOPICS = [
    "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b", // Approval(address,address,address,uint160,uint48)
    "0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec", // Permit(address,address,address,uint160,uint48,uint48)
  ];
  const blockHex = (n) => "0x" + n.toString(16);

  async function getPermit2Logs(chainKey, wallet, from, to) {
    return rpc(chainKey, "eth_getLogs", [{
      address: PERMIT2,
      topics: [PERMIT2_EVENT_TOPICS, "0x" + wallet.slice(2).toLowerCase().padStart(64, "0")],
      fromBlock: blockHex(from),
      toBlock: blockHex(to),
    }]);
  }

  // First block where Permit2 has code, by binary search over eth_getCode.
  // Only reached when an RPC refuses a full-history eth_getLogs.
  async function permit2DeployBlock(chainKey, latest) {
    let lo = 0, hi = latest;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const c = (await rpc(chainKey, "eth_getCode", [PERMIT2, blockHex(mid)])) || "0x";
      if (hexToBig(c) > 0n) hi = mid; else lo = mid + 1;
    }
    const c = (await rpc(chainKey, "eth_getCode", [PERMIT2, blockHex(lo)])) || "0x";
    return hexToBig(c) > 0n ? lo : null;
  }

  // Explorer request headers: a browser UA in Node (some Blockscout hosts
  // bot-check anything else — Node 24+ ships a global navigator, so detect
  // process instead). Browsers send their own UA and fetch drops forbidden
  // headers silently, so this is skipped there on purpose.
  function explorerHeaders() {
    const headers = { accept: "application/json" };
    if (typeof process !== "undefined" && process.versions && process.versions.node) {
      headers["user-agent"] = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";
    }
    return headers;
  }

  // One request to the explorer logs API, with the burst-quota retry.
  // Returns the result array, or null on any failure (challenge page, error
  // payload, still-429 after retry) — null means "fall through to RPC".
  // One timed explorer request. A 429's body is not read (it's often an HTML
  // page); every other body is parsed as JSON. Throws on timeout/bad JSON.
  function explorerFetch(url, headers) {
    return timedFetch(url, { headers }, TIMEOUTS.explorerMs, async (r) =>
      r.status === 429 ? { status: 429, ok: false, j: null } : { status: r.status, ok: r.ok, j: await r.json() });
  }

  async function explorerGet(url, headers) {
    try {
      let res = await explorerFetch(url, headers);
      if (res.status === 429) {
        // Burst quota, not a dead endpoint — breathe once and retry.
        // Still limited after that → null → the RPC path below decides.
        await new Promise((r) => setTimeout(r, 1500));
        res = await explorerFetch(url, headers);
      }
      const j = res.j;
      if (!res.ok || !j || !Array.isArray(j.result)) return null;
      return j.result;
    } catch (e) {
      return null;
    }
  }

  // One request to the explorer's account-history API (txlist / tokentx),
  // same burst-quota retry. Returns the array, or null on failure. An empty
  // history is authoritative, not a failure: Blockscout answers result: []
  // with message "No transactions found"; etherscan-style hosts sometimes
  // put that phrase in result itself — both read as [].
  async function explorerAccountGet(url, headers) {
    try {
      let res = await explorerFetch(url, headers);
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 1500));
        res = await explorerFetch(url, headers);
      }
      const j = res.j;
      if (!res.ok || !j) return null;
      if (Array.isArray(j.result)) return j.result;
      if (j.status === "0" && typeof j.result === "string" && /no transactions|not found|no records/i.test(j.result)) return [];
      return null;
    } catch (e) {
      return null;
    }
  }

  // Full-history logs for one topic. The logs API caps responses at 1000
  // entries and ignores page/offset (verified against Blockscout's legacy
  // endpoint), so a full page triggers automatic block-range splitting:
  // halves are re-queried until each response fits. Returns { logs,
  // truncated } or null if any request failed. `truncated` means even a
  // single block held a full page — stated honestly upstream.
  async function explorerLogsRange(origin, topic, wtopic, from, to, headers) {
    const url = origin + "/api?module=logs&action=getLogs&address=" + PERMIT2
      + "&topic0=" + topic + "&topic1=" + wtopic + "&topic0_1_opr=and"
      + "&fromBlock=" + from + "&toBlock=" + to;
    const got = await explorerGet(url, headers);
    if (got === null) return null;
    if (got.length < 1000 || from >= to) return { logs: got, truncated: got.length >= 1000 };
    const mid = Math.floor((from + to) / 2);
    const left = await explorerLogsRange(origin, topic, wtopic, from, mid, headers);
    if (left === null) return null;
    const right = await explorerLogsRange(origin, topic, wtopic, mid + 1, to, headers);
    if (right === null) return null;
    return { logs: left.logs.concat(right.logs), truncated: left.truncated || right.truncated };
  }

  async function explorerPermit2Logs(chainKey, wallet, latestBlock) {
    const origin = CHAINS[chainKey] && CHAINS[chainKey].logsApi;
    if (!origin) return null;
    const wtopic = "0x" + wallet.slice(2).toLowerCase().padStart(64, "0");
    const headers = explorerHeaders();
    let truncated = false;
    const all = [];
    for (const topic of PERMIT2_EVENT_TOPICS) {
      const r = await explorerLogsRange(origin, topic, wtopic, 0, latestBlock, headers);
      if (r === null) return null;
      if (r.truncated) truncated = true;
      for (const lg of r.logs) all.push(lg);
    }
    return { logs: all, truncated };
  }

  // Scan Permit2's allowance events for one wallet on one chain. Plain JSON
  // result: every approval ever set (with live-confirmed current state),
  // unrecognized live ones called out in findings, and honest coverage data
  // (blocks scanned, log count) — including "Permit2 not on this chain".
  async function scanPermit2(chainKey, wallet) {
    if (!isAddr(wallet)) throw new Error("That doesn't look like a wallet address (0x followed by 40 characters).");
    const addr = wallet.trim().toLowerCase();
    const out = { chain: chainKey, address: addr, permit2: PERMIT2, permit2Present: false,
      fromBlock: null, toBlock: null, logCount: 0, approvals: [], unknownLive: [],
      findings: [], error: null, source: "permit2-event-log" };
    await loadRegistry();
    const latestBlock = await rpc(chainKey, "eth_getBlockByNumber", ["latest", false]);
    const latest = Number(hexToBig(latestBlock.number));
    const now = hexToBig(latestBlock.timestamp);
    const p2code = (await rpc(chainKey, "eth_getCode", [PERMIT2, "latest"])) || "0x";
    if (hexToBig(p2code) === 0n) {
      out.note = "Permit2 is not deployed on " + chainKey + ".";
      out.findings.push({ level: "info", evidence: "checked live",
        text: "Permit2 is not deployed on " + chainKey + ", so it cannot hold approvals for this wallet there." });
      return out;
    }
    out.permit2Present = true;
    out.toBlock = latest;

    // Logs come from the chain's logs API when it has one configured (one
    // full-history request — this is the usual path, since free public RPCs
    // commonly cap or gate eth_getLogs), otherwise from chain RPCs: full
    // history in one call where allowed, else deploy-block binary search +
    // a chunk walk that halves until the endpoint accepts it.
    let logs = null;
    const viaExplorer = await explorerPermit2Logs(chainKey, addr, latest);
    if (viaExplorer !== null) {
      logs = viaExplorer.logs;
      out.logsVia = "explorer-api";
      out.fromBlock = 0;
      if (viaExplorer.truncated) out.truncatedNote = "Even a single block held a full 1000-entry page after range-splitting — some approvals for this wallet may be missing.";
    } else {
      out.logsVia = "rpc";
      logs = [];
      try {
        logs = await getPermit2Logs(chainKey, addr, 0, latest);
        out.fromBlock = 0;
      } catch (e) {
        const deploy = await permit2DeployBlock(chainKey, latest);
        if (deploy == null) throw new Error("Permit2 deploy block not found on " + chainKey + ": " + ((e && e.message) || e));
        out.fromBlock = deploy;
        let size = Math.max(100000, Math.ceil((latest - deploy) / 8));
        let cursor = deploy;
        while (cursor <= latest) {
          const to = Math.min(cursor + size - 1, latest);
          try {
            logs = logs.concat(await getPermit2Logs(chainKey, addr, cursor, to));
            cursor = to + 1;
          } catch (e2) {
            if (size <= 100000) throw new Error("eth_getLogs refused even100k-block chunks on " + chainKey + ": " + ((e2 && e2.message) || e2));
            size = Math.floor(size / 2);
          }
        }
      }
    }
    out.logCount = logs.length;

    // Latest event per (token, spender) pair. Only topics matter for
    // discovery — the current numbers always come from the live read below.
    const latestByKey = new Map();
    for (const lg of logs) {
      if (!lg || !lg.topics || lg.topics.length < 4) continue;
      const token = "0x" + lg.topics[2].slice(-40);
      const spender = "0x" + lg.topics[3].slice(-40);
      const bn = Number(hexToBig(lg.blockNumber)), li = Number(hexToBig(lg.logIndex || "0x0"));
      const prev = latestByKey.get(token + "|" + spender);
      if (!prev || bn > prev.bn || (bn === prev.bn && li > prev.li)) {
        latestByKey.set(token + "|" + spender, { token, spender, bn, tx: lg.transactionHash,
          event: lg.topics[0] === PERMIT2_EVENT_TOPICS[1] ? "Permit" : "Approval" });
      }
    }

    // Confirm each discovered triple with a live Permit2 allowance read —
    // events say what existed, the read says what is true right now.
    const discovered = [...latestByKey.values()];
    const confirmed = await Promise.all(discovered.map(async (d) => {
      try { return { d, a: await readPermit2Allowance(chainKey, addr, d.token, d.spender) }; }
      catch (e) { return { d, a: null }; }
    }));

    // Token metadata + token-level Permit2 approval, for live tokens only.
    const liveTokens = [...new Set(confirmed.filter((x) => x.a && x.a.amount > 0n).map((x) => x.d.token))];
    const meta = {}, approvedToPermit2 = {};
    await Promise.all(liveTokens.map(async (tk) => {
      const [sym, dec, alw] = await Promise.all([
        ethCall(chainKey, tk, SEL.symbol).catch(() => null),
        ethCall(chainKey, tk, SEL.decimals).catch(() => null),
        ethCall(chainKey, tk, SEL.allowance + pad(addr) + pad(PERMIT2)).catch(() => null),
      ]);
      meta[tk] = { symbol: decodeString(sym) || "token", decimals: dec ? Number(hexToBig(dec)) : 18 };
      approvedToPermit2[tk] = hexToBig(alw) > 0n;
    }));

    for (const { d, a } of confirmed) {
      const m = meta[d.token] || { symbol: "token", decimals: 18 };
      const knownLabel = KNOWN_SPENDERS[d.spender] || (KNOWN_DELEGATES[d.spender] && KNOWN_DELEGATES[d.spender].label) || null;
      const kind = SPENDER_KINDS[d.spender] || (KNOWN_DELEGATES[d.spender] ? KNOWN_DELEGATES[d.spender].kind : "unknown");
      const lastSeen = { block: d.bn, txHash: d.tx, event: d.event };
      if (a == null) {
        // Live read failed — the event proves this approval was set, but its
        // current state is unknown. Never claim "revoked" without a read that
        // actually confirmed zero; an unverified approval is not a safe one.
        out.approvals.push({ token: d.token, symbol: m.symbol, spender: d.spender,
          spenderLabel: knownLabel || "unrecognized address", spenderKind: kind,
          amount: null, unlimited: null, expired: null, usableNow: null, state: "unverified",
          nonce: null, lastSeen, source: out.source });
        out.findings.push({ level: "warn", evidence: "permit2 event log (live read failed)",
          text: "Permit2 approval state UNVERIFIED: " + (knownLabel || "unrecognized address") + " (" + d.spender + ") for "
            + m.symbol + " — set in block " + d.bn + " (tx " + d.tx + "), but the live allowance read failed, "
            + "so SweepCheck cannot say whether it can still move value. Re-run the check to confirm." });
        continue;
      }
      if (a.amount === 0n) {
        // A successful read that confirms zero — genuinely revoked or reset.
        out.approvals.push({ token: d.token, symbol: m.symbol, spender: d.spender,
          spenderLabel: knownLabel || "unrecognized address", spenderKind: kind,
          amount: "0", unlimited: false, expired: null, usableNow: false, state: "revoked-or-reset",
          nonce: a.nonce.toString(), lastSeen, source: out.source });
        continue;
      }
      const unlimited = a.amount >= UINT160_MAX;
      const expired = a.expiration < now;
      const usableNow = !expired && approvedToPermit2[d.token] === true;
      const amountText = unlimited ? "UNLIMITED" : formatUnits(a.amount, m.decimals);
      const expText = a.expiration >= UINT48_MAX ? "never" : new Date(Number(a.expiration) * 1000).toISOString();
      out.approvals.push({ token: d.token, symbol: m.symbol, spender: d.spender,
        spenderLabel: knownLabel || "unrecognized address", spenderKind: kind,
        amount: amountText, unlimited, expired, usableNow, state: expired ? "expired" : usableNow ? "live" : "dormant",
        expiration: expText, nonce: a.nonce.toString(), lastSeen, source: out.source });
      if (expired) continue; // listed for completeness; expired approvals cannot move anything
      const where = "last set in block " + d.bn + " (tx " + d.tx + ")";
      const revoke = " Revoke with Permit2's lockdown() call (selector " + PERMIT2_LOCKDOWN_SEL + ").";
      const danger = usableNow && (kind === "attacker" || kind === "sweeper" || kind === "suspicious");
      if (!knownLabel) {
        out.unknownLive.push(d.spender);
        out.findings.push({ level: danger ? "danger" : "warn", evidence: "permit2 event log + live read",
          text: (danger ? "LIVE Permit2 approval to a KNOWN ATTACKER: " : "LIVE Permit2 approval to an address SweepCheck does not recognize: ")
            + d.spender + " — " + amountText + " " + m.symbol + ", " + (usableNow ? "usable now" : "dormant until Permit2 is approved again")
            + ", expires " + expText + ". Discovered from Permit2 event logs, " + where + "." + revoke });
      } else {
        out.findings.push({ level: danger ? "danger" : "warn", evidence: "permit2 event log + live read",
          text: "LIVE Permit2 approval: " + amountText + " " + m.symbol + " to " + knownLabel + " (" + d.spender + "), "
            + (usableNow ? "usable now" : "dormant until Permit2 is approved again") + ", expires " + expText + ". " + where + "." + revoke });
      }
    }
    out.unknownLive = [...new Set(out.unknownLive)];
    if (!out.logCount) {
      out.findings.push({ level: "ok", evidence: "permit2 event log",
        text: "No Permit2 approvals have ever been set by this wallet on " + chainKey + " (event logs scanned from block "
          + (out.fromBlock == null ? "0" : out.fromBlock) + " to " + out.toBlock + ")." });
    }
    return out;
  }

  // ---- Forensics engine (the "investigate" layer) -----------------------
  // Read-only: every row comes from the explorer's public account-history
  // API (txlist + tokentx). No keys, no signing, no recovery advice, no
  // attribution beyond what the registry feed and the chain actually show.
  // The wallet's recent activity is classified into an ordered timeline,
  // then correlated into findings that each name their transaction hashes so
  // every claim can be checked on the explorer.
  const APPROVE_SEL = "095ea7b3";
  function isApproveInput(input) {
    // approve(address,uint256): selector + two padded words = 138 chars.
    return typeof input === "string" && input.toLowerCase().startsWith("0x" + APPROVE_SEL) && input.length >= 138;
  }
  function labelFor(a) {
    return KNOWN_SPENDERS[a] || (KNOWN_DELEGATES[a] && KNOWN_DELEGATES[a].label) || null;
  }
  function attackerLike(a) {
    if (!a) return false;
    if (SPENDER_KINDS[a] === "attacker") return true;
    if (/attacker|sweeper|drainer|hack/i.test(KNOWN_SPENDERS[a] || "")) return true;
    const d = KNOWN_DELEGATES[a];
    return !!d && (d.kind === "sweeper" || d.kind === "suspicious");
  }

  async function scanForensics(chainKey, wallet) {
    if (!isAddr(wallet)) throw new Error("That doesn't look like a wallet address (0x followed by 40 characters).");
    const addr = wallet.trim().toLowerCase();
    const native = (CHAINS[chainKey] && CHAINS[chainKey].native) || "native";
    const out = { chain: chainKey, address: addr, available: false, via: null,
      window: { txCount: 0, transferCount: 0, earliestBlock: null, latestBlock: null, earliestTime: null, latestTime: null },
      timeline: [], findings: [], truncated: false, note: null, error: null, source: "explorer-account-api" };
    await loadRegistry();
    const origin = CHAINS[chainKey] && CHAINS[chainKey].logsApi;
    if (!origin) {
      // Permanent, not transient: this chain has no keyless account-history
      // API, so no timeline can be rebuilt here. Say so honestly instead of
      // reporting a failed scan — the detection checks still ran.
      out.note = "no keyless transaction-history API configured for " + chainKey;
      out.findings.push({ level: "info", evidence: "chain config",
        text: "Forensics unavailable on " + chainKey + ": no keyless transaction-history API for this chain, so no timeline can be rebuilt here. Detection checks still ran." });
      return out;
    }
    out.via = "explorer-api";
    const headers = explorerHeaders();
    // Recent window by design: the most recent 200 transactions + 200 token
    // transfers, fetched newest-first, re-sorted oldest-first below.
    const q = "&address=" + addr + "&startblock=0&endblock=99999999&page=1&offset=200&sort=desc";
    const txs = await explorerAccountGet(origin + "/api?module=account&action=txlist" + q, headers);
    const transfers = await explorerAccountGet(origin + "/api?module=account&action=tokentx" + q, headers);
    if (txs === null && transfers === null) {
      out.error = "transaction-history API request failed (rate-limited or blocked — try again shortly)";
      return out;
    }
    out.available = true;
    if (txs === null || transfers === null) {
      out.note = (txs === null ? "native transaction history" : "token transfer history") + " unavailable — partial window";
    }
    out.truncated = (txs !== null && txs.length >= 200) || (transfers !== null && transfers.length >= 200);

    // Classify everything involving this wallet into one ordered timeline.
    const items = [];
    for (const t of (txs || [])) {
      const from = String(t.from || "").toLowerCase();
      const to = String(t.to || "").toLowerCase();
      if (from !== addr && to !== addr) continue;
      const failed = t.isError === "1" || t.txreceipt_status === "0";
      const input = String(t.input || "0x");
      const direction = from === addr && to === addr ? "self" : from === addr ? "out" : "in";
      const item = { kind: "transfer", block: parseInt(t.blockNumber, 10) || 0,
        time: t.timeStamp ? new Date(Number(t.timeStamp) * 1000).toISOString() : null,
        txHash: String(t.hash), direction, failed, counterparty: null, spender: null, label: null,
        amount: null, symbol: null };
      if (!to) item.kind = "contract-creation";
      else if (isApproveInput(input)) {
        item.kind = "approval";
        item.spender = "0x" + input.slice(34, 74).toLowerCase();
        item.counterparty = to; // the token contract that was approved
      } else if (input.length > 2) {
        item.kind = "contract-call";
        item.counterparty = direction === "out" ? to : from;
      } else if (direction === "self") item.kind = "self";
      else {
        item.kind = "transfer";
        item.counterparty = direction === "out" ? to : from;
      }
      const value = hexToBig(t.value || "0x0");
      if (value > 0n) { item.amount = formatUnits(value, 18); item.symbol = native; }
      const cp = item.spender || item.counterparty;
      if (cp) item.label = labelFor(cp);
      items.push(item);
    }
    for (const tr of (transfers || [])) {
      const from = String(tr.from || "").toLowerCase();
      const to = String(tr.to || "").toLowerCase();
      if (from !== addr && to !== addr) continue;
      const direction = from === addr && to === addr ? "self" : from === addr ? "out" : "in";
      const counterparty = direction === "out" ? to : direction === "in" ? from : null;
      const decimals = Number(tr.tokenDecimal) || 18;
      const raw = String(tr.value || "0");
      items.push({ kind: "token-transfer", block: parseInt(tr.blockNumber, 10) || 0,
        time: tr.timeStamp ? new Date(Number(tr.timeStamp) * 1000).toISOString() : null,
        txHash: String(tr.hash), direction, failed: false, counterparty, spender: null,
        label: counterparty ? labelFor(counterparty) : null,
        token: String(tr.tokenAddress || "").toLowerCase(), symbol: tr.tokenSymbol || "token",
        amount: formatUnits(BigInt(raw || "0"), decimals), amountRaw: raw, decimals });
    }
    items.sort((a, b) => a.block - b.block
      || String(a.time || "").localeCompare(String(b.time || ""))
      || String(a.txHash).localeCompare(String(b.txHash)));
    out.timeline = items;
    if (items.length) {
      const blocks = items.map((i) => i.block);
      const times = items.map((i) => i.time).filter(Boolean).sort();
      out.window = {
        txCount: items.filter((i) => i.kind !== "token-transfer").length,
        transferCount: items.filter((i) => i.kind === "token-transfer").length,
        earliestBlock: Math.min.apply(null, blocks), latestBlock: Math.max.apply(null, blocks),
        earliestTime: times[0] || null, latestTime: times[times.length - 1] || null,
      };
    }

    // Correlation A — an approval that was actually USED: tokens later moved
    // to the very spender that was approved. Attacker-kind spender → danger;
    // known router → routine info; unrecognized → warn (verify it was you).
    const covered = new Set(); // tx hashes already explained by a finding
    const seenPairs = new Set();
    for (const a of items) {
      if (a.kind !== "approval" || a.failed) continue;
      const pair = a.counterparty + "|" + a.spender;
      if (seenPairs.has(pair)) continue;
      const used = items.filter((i) => i.kind === "token-transfer" && i.direction === "out"
        && i.token === a.counterparty && i.counterparty === a.spender && i.block >= a.block);
      if (!used.length) continue;
      seenPairs.add(pair);
      used.forEach((u) => covered.add(u.txHash));
      const total = used.reduce((s, u) => s + BigInt(u.amountRaw || "0"), 0n);
      const totalText = formatUnits(total, used[0].decimals) + " " + used[0].symbol;
      const label = labelFor(a.spender);
      const bad = attackerLike(a.spender);
      const moved = used.length === 1
        ? "moved in tx " + used[0].txHash
        : used.length + " transfers (first: tx " + used[0].txHash + ")";
      out.findings.push({ level: bad ? "danger" : label ? "info" : "warn",
        evidence: "txlist + tokentx; approved in tx " + a.txHash + ", moved in " + used[0].txHash,
        text: bad
          ? "Approval was used to move " + totalText + " to a KNOWN-BAD address (" + (label || "known attacker") + ", " + a.spender + ") — approved in tx " + a.txHash + " (block " + a.block + "), " + moved + ". If you did not make these transfers yourself, assume the key is compromised."
          : label
            ? "Approved then used: " + totalText + " → " + label + " (" + a.spender + "), approved in tx " + a.txHash + ", " + moved + "."
            : "Approval was used to move " + totalText + " to an address SweepCheck does not recognize (" + a.spender + ") — approved in tx " + a.txHash + " (block " + a.block + "), " + moved + ". Verify you made these transfers yourself." });
    }

    // Correlation B — value leaving for a known-bad address. Actual movement
    // is danger; a zero-value call to one is only an interaction (warn).
    for (const i of items) {
      if (i.direction !== "out" || i.failed || !i.counterparty) continue;
      if (i.kind === "approval" || i.kind === "self" || i.kind === "contract-creation") continue;
      if (!attackerLike(i.counterparty) || covered.has(i.txHash)) continue;
      const moved = i.kind === "token-transfer" ? BigInt(i.amountRaw || "0") > 0n : !!i.amount;
      out.findings.push({ level: moved ? "danger" : "warn",
        evidence: "tx " + i.txHash + " @ block " + i.block,
        text: moved
          ? "Funds left this wallet for a known-bad address (" + (i.label || i.counterparty) + "): " + i.amount + " " + (i.symbol || native) + " in tx " + i.txHash + (i.time ? " on " + i.time.slice(0, 10) : "") + ". If you did not send these funds yourself, assume the key is compromised."
          : "This wallet interacted with a known-bad address (" + (i.label || i.counterparty) + ") in tx " + i.txHash + (i.time ? " on " + i.time.slice(0, 10) : "") + "." });
    }

    // Correlation C — approvals attempted and reverted: evidence of an
    // attempt that did NOT take effect.
    for (const a of items) {
      if (a.kind !== "approval" || !a.failed) continue;
      out.findings.push({ level: "info", evidence: "tx " + a.txHash + " @ block " + a.block,
        text: "An approval transaction reverted and did not take effect: tx " + a.txHash + " (block " + a.block
          + (a.time ? ", " + a.time.slice(0, 10) : "") + ") → " + (a.label || a.spender) + "." });
    }

    // Empty window — the API answered, there is simply nothing here.
    if (!items.length) {
      out.findings.push({ level: "ok", evidence: "txlist + tokentx (explorer-api)",
        text: "No transaction history for this wallet on " + chainKey + " in the fetched window (the explorer account API answered; the window covers the most recent 200 transactions and 200 token transfers)." });
    }
    return out;
  }

  // The documented, stable entry point: runs checkWallet across the requested
  // chains (and checkToken, if a token address was given) for one address,
  // and returns a single plain JSON-serializable object. See API.md.
  //
  //   window.SweepCheckAPI.check(address, { chains, token, spenders })
  //
  // options.chains   — array of chain keys from CHAINS (default: all of them)
  // options.token    — optional ERC-20 token contract address to also check
  //                    (blacklist status + approvals), run on options.chains[0]
  // options.spenders — optional array of extra addresses to check token
  //                    approvals for, alongside the built-in known spenders
  // options.permit2Logs — set true to also scan Permit2's Approval/Permit
  //                    event logs on every checked chain, discovering
  //                    approvals to spenders this tool has never heard of
  //                    (lands in result.permit2Logs; a few extra RPC calls
  //                    per chain, hence opt-in)
  // options.forensics  — set true to also rebuild a read-only forensic
  //                    timeline per chain from the explorer's account
  //                    history (txlist + tokentx): classified recent
  //                    transactions, approval-then-used correlations,
  //                    outflows to known-bad addresses (lands in
  //                    result.forensics; two extra explorer requests
  //                    per chain, hence opt-in)
  async function check(address, options) {
    const opts = options || {};
    const chainKeys = (opts.chains && opts.chains.length ? opts.chains : Object.keys(CHAINS))
      .filter((k) => Object.prototype.hasOwnProperty.call(CHAINS, k));
    if (!chainKeys.length) throw new Error("No valid chain names given. Valid chains: " + Object.keys(CHAINS).join(", "));
    if (!isAddr(address)) throw new Error("That doesn't look like a wallet address (0x followed by 40 characters).");
    const addr = address.trim();

    const result = { address: addr, checkedAt: new Date().toISOString(), chains: {}, token: null };

    for (const chainKey of chainKeys) {
      const chainMeta = CHAINS[chainKey];
      try {
        const w = await checkWallet(chainKey, addr);
        const sweeperFinding = w.findings.find((f) => f.level === "danger" && w.delegate);
        result.chains[chainKey] = {
          chain: chainKey,
          chainName: chainMeta.name,
          explorerUrl: chainMeta.explorer + "/address/" + addr,
          nativeBalance: w.nativeBalance,
          nativeSymbol: chainMeta.native,
          txCount: w.txCount,
          addressType: w.type,
          sweeperFound: !!(w.delegate && (w.delegate.kind === "sweeper" || w.delegate.kind === "suspicious")),
          sweeperAddress: w.delegate ? w.delegate.address : null,
          forwardsTo: w.delegate ? w.delegate.forwardsTo : null,
          delegate: w.delegate,
          findings: w.findings,
          error: null,
        };
      } catch (e) {
        result.chains[chainKey] = {
          chain: chainKey,
          chainName: chainMeta.name,
          explorerUrl: chainMeta.explorer + "/address/" + addr,
          nativeBalance: null,
          nativeSymbol: chainMeta.native,
          txCount: null,
          addressType: null,
          sweeperFound: null,
          sweeperAddress: null,
          forwardsTo: null,
          delegate: null,
          findings: [],
          error: String((e && e.message) || e),
        };
      }
    }

    if (opts.token) {
      const tokenChainKey = chainKeys[0];
      try {
        const t = await checkToken(tokenChainKey, addr, opts.token, opts.spenders || []);
        result.token = {
          chain: tokenChainKey,
          token: t.token,
          symbol: t.symbol,
          balance: t.balance,
          blacklisted: t.blacklisted,
          allowances: t.allowances,
          permit2: t.permit2,
          findings: t.findings,
          error: null,
        };
      } catch (e) {
        result.token = {
          chain: tokenChainKey,
          token: opts.token,
          symbol: null,
          balance: null,
          blacklisted: null,
          allowances: [],
          permit2: null,
          findings: [],
          error: String((e && e.message) || e),
        };
      }
    }

    // Opt-in discovery layer: scan Permit2's own event logs per chain so
    // approvals to spenders this tool has never heard of are found without
    // anyone having to name them first.
    if (opts.permit2Logs) {
      result.permit2Logs = {};
      for (const chainKey of chainKeys) {
        try {
          result.permit2Logs[chainKey] = await scanPermit2(chainKey, addr);
        } catch (e) {
          result.permit2Logs[chainKey] = { chain: chainKey, address: addr, permit2Present: null,
            approvals: [], unknownLive: [], findings: [], error: String((e && e.message) || e),
            source: "permit2-event-log" };
        }
      }
    }

    // Opt-in investigation layer: rebuild a read-only forensic timeline per
    // chain (recent transactions + token transfers, correlated into findings
    // that each carry their transaction-hash evidence).
    if (opts.forensics) {
      result.forensics = {};
      for (const chainKey of chainKeys) {
        try {
          result.forensics[chainKey] = await scanForensics(chainKey, addr);
        } catch (e) {
          result.forensics[chainKey] = { chain: chainKey, address: addr, available: false, via: null,
            window: { txCount: 0, transferCount: 0, earliestBlock: null, latestBlock: null, earliestTime: null, latestTime: null },
            timeline: [], findings: [], truncated: false, note: null,
            error: String((e && e.message) || e), source: "explorer-account-api" };
        }
      }
    }

    return result;
  }

  const SweepCheckAPI = { check, checkWallet, checkToken, scanPermit2, scanForensics, CHAINS, TIMEOUTS, KNOWN_DELEGATES, KNOWN_SPENDERS, isAddr, formatUnits, loadRegistry, applyRegistry, SWEEPER_FINGERPRINT };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = SweepCheckAPI;
  }
  if (root) {
    root.SweepCheckAPI = SweepCheckAPI;
  }
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : null));
