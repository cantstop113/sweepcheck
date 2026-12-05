# Publishing SweepCheck to npm and the MCP Registry

Directories like LightNow, PulseMCP and Glama list MCP servers by copying them from the official **MCP Registry** (`registry.modelcontextprotocol.io`). Once SweepCheck is on the registry, those sites pick it up on their own.

The registry needs two things: a published npm package it can point at, and a `server.json` describing it. Both are in this repo. Publishing needs your own sign-ins, so these steps are yours to run.

## 0. Check the hosted endpoint is live

Merging to `main` deploys `api/mcp.js` to Vercel. Then:

```bash
curl -s -X POST https://sweepcheck-lime.vercel.app/api/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

You should get back `check_wallet` and `get_registry`. If you get a 404, the deploy hasn't picked up the new file yet.

## 1. Publish to npm

```bash
npm login            # opens a browser sign-in; needs an npmjs.com account
npm test             # smoke + MCP tests must pass
npm publish
```

The npm name `sweepcheck` was unclaimed on 2026-12-04. The `mcpName` field in `package.json` (`io.github.cantstop113/sweepcheck`) is how the registry confirms the package belongs to you, so don't remove it.

Check it works: `npx -y sweepcheck --version` should print the version.

## 2. Publish to the MCP Registry

Install the publisher (macOS/Linux):

```bash
brew install mcp-publisher
# or download a binary: https://github.com/modelcontextprotocol/registry/releases
```

Then, from the repo root:

```bash
mcp-publisher login github   # prints a code; enter it at github.com/login/device as cantstop113
mcp-publisher publish        # reads server.json
```

GitHub sign-in is what lets you publish under `io.github.cantstop113/...`.

## 3. Confirm

```bash
curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=cantstop113"
```

Directories refresh on their own schedules, so give them a day or two.

## Releasing a new version later

1. Bump `version` in **both** `package.json` and `server.json` (two places in `server.json`: top level and `packages[0].version`). CI fails if they disagree.
2. `npm publish`, then `mcp-publisher publish`.

The registry doesn't accept the same version twice.
