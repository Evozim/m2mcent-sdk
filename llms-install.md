# M2MCent MCP Server — One-Click Cline Installation Guide (`llms-install.md`)

Install **M2MCent** (`m2mcent-mcp`) in Cline with zero configuration required. Every user gets **5 free live calls/day** (`?freeTrial=true`) out of the box with no API key, no credit card, and no monthly subscription.

## Option A: Local `npx` Stdio Server (Recommended for Cline)

Add the `"m2mcent"` entry to Cline's `cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "m2mcent": {
      "command": "npx",
      "args": ["-y", "m2mcent-mcp"],
      "env": {
        "M2MCENT_GATEWAY_URL": "https://api.m2mcent.com"
      },
      "disabled": false,
      "autoApprove": [
        "crawl_to_markdown",
        "enrich_company_osint",
        "audit_wallet_kyt",
        "get_base_gas_oracle"
      ]
    }
  }
}
```

## Option B: Remote Streamable HTTP MCP Endpoint (Zero Local Install)

Connect Cline directly to the hosted Streamable HTTP MCP endpoint:

- **Remote URL:** `https://api.m2mcent.com/mcp`
- **Transport:** `streamable-http`

## Included Live Deterministic Tools

1. **`crawl_to_markdown`** (`serp-markdown-crawler-mcp` — `$0.008 USDC`/page after 5 free/day): Fetch any live public URL and extract clean LLM-ready Markdown, links, and JSON-LD in `<500ms` (`$0/mo` Firecrawl alternative).
2. **`enrich_company_osint`** (`b2b-company-enrich-mcp` — `$0.025 USDC`/call after 5 free/day): Inspect live corporate DNS (`A`, `MX`, `SPF`, `DMARC`), TLS X.509 certificates, mail provider, and CDN/cloud tech stack.
3. **`audit_wallet_kyt`** (`web3-wallet-kyt-mcp` — `$0.025 USDC`/call after 5 free/day): Screen any EVM `0x` wallet or contract on Base Mainnet against OFAC SDN sanctions lists and live Circle USDC blacklist.
4. **`get_base_gas_oracle`** (`gas-pulse-mcp` — `$0.005 USDC`/call after 5 free/day): Read live Base Mainnet (Chain ID `8453`) EIP-1559 base fee and P25/P50/P75/P99 priority fee percentiles.

## Optional Scaling Beyond 5 Free Calls/Day

When scaling past the daily free sandbox, set either optional environment variable in `env`:
- `M2MCENT_PASS`: Prepaid `m2m-pass-...` Bearer token funded from `$0.50 USDC` on Base Mainnet (`0x8aaBAB75bE8825d0f5D514a9a5cBa04B7bF84920`) at `https://m2mcent.com/deposito`.
- `EVM_PRIVATE_KEY`: EVM `0x` key for automatic gasless EIP-3009 Base USDC per-call settlement.

## Verification Step for Cline

After adding `"m2mcent"` to `cline_mcp_settings.json`, call `get_base_gas_oracle` with `{"chainId": 8453}` or `crawl_to_markdown` with `{"url": "https://example.com"}` to confirm a live `200 OK` JSON response.
