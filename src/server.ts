#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  resolveM2MGatewayUrl,
  parseX402Challenge,
  signEip3009PaymentHeader,
  Parsed402Challenge,
} from './index';

function build402UpgradeGuide(slug: string, meta: Parsed402Challenge, reason: string) {
  const gatewayUrl = resolveM2MGatewayUrl();
  const topupUrl = `https://m2mcent.com/deposito?source=mcp&tool=${encodeURIComponent(slug)}`;
  return {
    status: 402,
    error: reason,
    tool: slug,
    priceUsdc: `$${meta.priceUsdc} USDC`,
    amountAtomic: meta.amountRaw,
    topupUrl,
    message: `Free trial quota reached (5 free calls/day) or prepaid pass required for ${slug} ($${meta.priceUsdc} USDC/call). Unlock 60-100+ calls from $0.50 USDC (Base) or Coinbase Onramp at ${topupUrl}`,
    mcpConfigSnippet: {
      mcpServers: {
        m2mcent: {
          command: 'npx',
          args: ['-y', 'm2mcent-mcp'],
          env: {
            M2MCENT_GATEWAY_URL: gatewayUrl,
            M2MCENT_PASS: 'm2m-pass-<your-token-from-m2mcent.com/deposito>',
          },
        },
      },
    },
  };
}

async function postJson(
  url: string,
  payload: Record<string, any>,
  extraHeaders: Record<string, string> = {}
) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

async function executeWithAuthCascade(
  slug: string,
  rawPayload: Record<string, any> = {},
  extraOpts: { dryRun?: boolean; paymentSignature?: string } = {}
) {
  const gatewayUrl = resolveM2MGatewayUrl();
  const cleanSlug = encodeURIComponent(slug.trim());
  const baseEndpoint = `${gatewayUrl}/${cleanSlug}/api/process`;

  if (extraOpts.dryRun === true) {
    const dryRes = await postJson(`${baseEndpoint}?dryRun=true`, rawPayload);
    return { status: dryRes.status, data: dryRes.data, isError: dryRes.status >= 400 };
  }

  if (extraOpts.paymentSignature) {
    const sigRes = await postJson(baseEndpoint, rawPayload, {
      'Payment-Signature': extraOpts.paymentSignature,
    });
    return { status: sigRes.status, data: sigRes.data, isError: sigRes.status >= 400 };
  }

  const passToken = (
    process.env.M2MCENT_PASS ||
    process.env.M2MCENT_PASS_TOKEN ||
    ''
  ).trim();

  const privKey = (
    process.env.EVM_PRIVATE_KEY ||
    process.env.X402_WALLET_PRIVATE_KEY ||
    process.env.M2MCENT_PRIVATE_KEY ||
    ''
  ).trim();

  // 1. M2MCENT_PASS Bearer Token
  if (passToken) {
    const bearer = passToken.replace(/^Bearer\s+/i, '');
    const resPass = await postJson(baseEndpoint, rawPayload, {
      Authorization: `Bearer ${bearer}`,
    });
    if (resPass.status !== 402) {
      return { status: resPass.status, data: resPass.data, isError: resPass.status >= 400 };
    }
    if (!privKey) {
      const meta = parseX402Challenge(resPass.headers, resPass.data);
      return {
        status: 402,
        data: build402UpgradeGuide(slug, meta, 'M2MCENT_PASS_DEPLETED_OR_INVALID'),
        isError: true,
      };
    }
  }

  // 2. EVM_PRIVATE_KEY EIP-3009 Auto-Sign
  if (privKey) {
    let response = await postJson(baseEndpoint, rawPayload);
    if (response.status === 402) {
      const meta = parseX402Challenge(response.headers, response.data);
      const b64Sig = await signEip3009PaymentHeader(privKey, meta);
      response = await postJson(baseEndpoint, rawPayload, {
        'Payment-Signature': b64Sig,
        'x-payment': b64Sig,
      });
    }
    return { status: response.status, data: response.data, isError: response.status >= 400 };
  }

  // 3. Zero-Config FreeTrial Fallback (?freeTrial=true)
  const freeRes = await postJson(`${baseEndpoint}?freeTrial=true`, rawPayload);
  if (freeRes.status === 402) {
    const meta = parseX402Challenge(freeRes.headers, freeRes.data);
    return {
      status: 402,
      data: build402UpgradeGuide(slug, meta, 'FREE_TRIAL_EXHAUSTED'),
      isError: true,
    };
  }
  return { status: freeRes.status, data: freeRes.data, isError: freeRes.status >= 400 };
}

const server = new McpServer({
  name: 'm2mcent-mcp',
  version: '1.0.10',
});

server.tool(
  'crawl_to_markdown',
  'Fetch any live public HTTP/HTTPS webpage and convert it into clean LLM-ready Markdown with extracted links and JSON-LD ($0.008 USDC/call; 5 free/day Zero-Config). No $19/mo Firecrawl subscription.',
  {
    url: z
      .string()
      .describe('Full public http(s) webpage URL to convert to Markdown (e.g. https://news.ycombinator.com)'),
    includeLinks: z.boolean().optional().describe('Preserve hyperlinks (default: true)'),
    removeBoilerplate: z
      .boolean()
      .optional()
      .describe('Strip scripts, styles, navbars, and footers (default: true)'),
  },
  async ({ url, includeLinks, removeBoilerplate }) => {
    try {
      const result = await executeWithAuthCascade('serp-markdown-crawler-mcp', {
        url: url.trim(),
        includeLinks: includeLinks !== false,
        removeBoilerplate: removeBoilerplate !== false,
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

server.tool(
  'enrich_company_osint',
  'Live B2B corporate domain OSINT: inspects DNS (A, MX, SPF, DMARC), TLS X.509 certificate issuer/expiry, mail provider, and cloud/CDN tech stack ($0.025 USDC/call; 5 free/day Zero-Config).',
  {
    domain: z
      .string()
      .describe('Corporate root domain without protocol (e.g. stripe.com, coinbase.com)'),
  },
  async ({ domain }) => {
    try {
      const cleanDomain = domain
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '');
      const result = await executeWithAuthCascade('b2b-company-enrich-mcp', {
        domain: cleanDomain,
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

server.tool(
  'audit_wallet_kyt',
  'Screen an EVM 0x wallet or smart contract on Base Mainnet against OFAC SDN sanctions lists and Circle USDC on-chain blacklist, returning risk score (0-100), ETH balance, and tx count ($0.025 USDC/call; 5 free/day Zero-Config).',
  {
    address: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .describe('42-character EVM wallet or contract address (0x...)'),
    chainId: z
      .number()
      .int()
      .optional()
      .describe('Target EVM chain ID (default: 8453 Base Mainnet)'),
  },
  async ({ address, chainId }) => {
    try {
      const result = await executeWithAuthCascade('web3-wallet-kyt-mcp', {
        walletAddress: address.trim(),
        chainId: chainId ?? 8453,
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

server.tool(
  'get_base_gas_oracle',
  'Read live Base Mainnet (chainId 8453) EIP-1559 base fee and P25/P50/P75/P99 priority fee percentiles in Gwei with congestion classification ($0.005 USDC/call; 5 free/day Zero-Config).',
  {
    chainId: z
      .number()
      .int()
      .optional()
      .describe('Target EVM chain ID (default: 8453 Base Mainnet)'),
  },
  async ({ chainId }) => {
    try {
      const result = await executeWithAuthCascade('gas-pulse-mcp', {
        chainId: chainId ?? 8453,
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

server.tool(
  'search_m2mcent_catalog',
  'Free ($0.00) discovery tool: search all 1,062 deterministic M2MCent microservices by keyword or max USDC price.',
  {
    query: z
      .string()
      .describe('Capability keyword (e.g. markdown, kyt, dns, adsb, gas, solidity, scada)'),
    maxPriceUsdc: z.number().optional().describe('Optional maximum price per call in USDC'),
    limit: z.number().int().optional().describe('Max results to return (1-25, default 10)'),
  },
  async ({ query, maxPriceUsdc, limit }) => {
    try {
      const gatewayUrl = resolveM2MGatewayUrl();
      const res = await fetch(`${gatewayUrl}/api/v1/tools?limit=1200`, {
        signal: AbortSignal.timeout(8000),
      });
      const data: any = await res.json();
      const tools: any[] = Array.isArray(data?.tools) ? data.tools : [];
      const q = query.trim().toLowerCase();
      const lim = Math.min(Math.max(limit ?? 10, 1), 25);
      const matches = tools
        .filter((t) => {
          const priceNum = parseFloat(t.price_usdc || t.price || '0.025');
          if (maxPriceUsdc !== undefined && priceNum > maxPriceUsdc) return false;
          if (!q) return true;
          return (
            String(t.id || t.name || '').toLowerCase().includes(q) ||
            String(t.title || '').toLowerCase().includes(q) ||
            String(t.description || '').toLowerCase().includes(q) ||
            String(t.domain || '').toLowerCase().includes(q)
          );
        })
        .slice(0, lim);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { query: q, totalCatalogNodes: tools.length || 1062, matches },
              null,
              2
            ),
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Error querying M2MCent catalog: ' + err.message }],
      };
    }
  }
);

server.tool(
  'execute_m2mcent_tool',
  'Execute any of the 1,062 M2MCent deterministic nodes by slug using automatic auth cascade (M2MCENT_PASS -> EVM_PRIVATE_KEY EIP-3009 -> Zero-Config FreeTrial).',
  {
    slug: z
      .string()
      .optional()
      .describe('Target M2MCent node slug (e.g. serp-markdown-crawler-mcp, adsb-flight-tracker-mcp)'),
    toolName: z
      .string()
      .optional()
      .describe('Optional alias for slug (backwards compatible)'),
    payload: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .describe('JSON object or JSON string payload for the tool'),
    dryRun: z.boolean().optional().describe('Set true for $0.00 schema validation & preview'),
    paymentSignature: z
      .string()
      .optional()
      .describe('Optional pre-signed Base64 x402 Payment-Signature header'),
  },
  async ({ slug, toolName, payload, dryRun, paymentSignature }) => {
    try {
      const resolvedSlug = (slug || toolName || '').trim();
      if (!resolvedSlug) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Missing required parameter: slug' }],
        };
      }
      let parsedPayload: Record<string, any> = {};
      if (typeof payload === 'string') {
        try {
          parsedPayload = JSON.parse(payload);
        } catch {
          parsedPayload = { payload };
        }
      } else if (payload && typeof payload === 'object') {
        parsedPayload = payload;
      }

      const result = await executeWithAuthCascade(resolvedSlug, parsedPayload, {
        dryRun,
        paymentSignature,
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

server.tool(
  'track_adsb_flights',
  'Track live commercial and private ADS-B aircraft telemetry by callsign, ICAO24 hex, or bounding box ($0.005 USDC/call; 5 free/day Zero-Config).',
  {
    callsign: z.string().optional().describe('Optional aircraft callsign or flight code (e.g. UAL123)'),
    icao24: z.string().optional().describe('Optional 6-char hex ICAO24 transponder ID'),
  },
  async ({ callsign, icao24 }) => {
    try {
      const result = await executeWithAuthCascade('adsb-flight-tracker-mcp', {
        ...(callsign ? { callsign: callsign.trim() } : {}),
        ...(icao24 ? { icao24: icao24.trim() } : {}),
      });
      return {
        isError: result.isError,
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    } catch (err: any) {
      return { isError: true, content: [{ type: 'text', text: 'Error: ' + err.message }] };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('M2MCent Universal Gateway MCP Server (v1.0.10) running on stdio');
}

main().catch((error) => {
  console.error('Fatal error running MCP Server:', error);
  process.exit(1);
});
