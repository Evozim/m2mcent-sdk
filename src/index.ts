import { ethers } from 'ethers';

export const DEFAULT_GATEWAY_URL = 'https://api.m2mcent.com';
export const DEFAULT_ESCROW_ADDRESS = '0x5d47070A36A37DAf417e64FF27a1e5B3F1c84efa';
export const DEFAULT_USDC_BASE_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export interface X402Config {
  rpcUrl: string;
  privateKey: string;
  recipient: string;
}

export interface M2MFetchOptions {
  /** Prepaid Session Pass token (m2m-pass-...) from https://m2mcent.com/deposito */
  passToken?: string;
  /** EVM 0x private key for automatic off-chain EIP-3009 USDC signing on HTTP 402 */
  privateKey?: string;
  /** Explicitly request ?freeTrial=true (5 free calls/day; default when no credentials set) */
  freeTrial?: boolean;
  /** Explicitly request ?dryRun=true ($0.00 schema validation & simulated sample) */
  dryRun?: boolean;
  /** Custom gateway base URL (defaults to M2MCENT_GATEWAY_URL || GATEWAY_URL || https://api.m2mcent.com) */
  gatewayUrl?: string;
  /** Request timeout in milliseconds (default: 20000) */
  timeoutMs?: number;
}

export interface Parsed402Challenge {
  amountRaw: string;
  priceUsdc: string;
  escrow: string;
  asset: string;
}

export function resolveM2MGatewayUrl(overrideUrl?: string): string {
  return (
    overrideUrl ||
    process.env.M2MCENT_GATEWAY_URL ||
    process.env.GATEWAY_URL ||
    DEFAULT_GATEWAY_URL
  ).replace(/\/+$/, '');
}

export function parseX402Challenge(
  headers: Headers | Record<string, string | undefined>,
  bodyData?: any
): Parsed402Challenge {
  const hdr =
    typeof (headers as Headers)?.get === 'function'
      ? (headers as Headers).get('payment-required')
      : (headers as Record<string, string | undefined>)?.['payment-required'] ||
        (headers as Record<string, string | undefined>)?.['Payment-Required'];

  if (hdr) {
    try {
      const decoded = JSON.parse(Buffer.from(hdr, 'base64').toString('utf8'));
      const acc = Array.isArray(decoded.accepts) ? decoded.accepts[0] : null;
      if (acc && (acc.amount || acc.maxAmountRequired)) {
        const amountRaw = String(acc.amount || acc.maxAmountRequired);
        return {
          amountRaw,
          priceUsdc: (Number(amountRaw) / 1e6).toFixed(3),
          escrow: acc.escrow || acc.extra?.escrow || acc.payTo || DEFAULT_ESCROW_ADDRESS,
          asset: acc.asset || DEFAULT_USDC_BASE_ADDRESS,
        };
      }
    } catch {
      // fall through to body metadata
    }
  }

  const ch = bodyData?.challenge || bodyData?.accepts?.[0];
  if (ch?.amount || ch?.maxAmountRequired) {
    const amountRaw = String(ch.amount || ch.maxAmountRequired);
    return {
      amountRaw,
      priceUsdc: (Number(amountRaw) / 1e6).toFixed(3),
      escrow: ch.escrow || ch.payTo || DEFAULT_ESCROW_ADDRESS,
      asset: ch.asset || DEFAULT_USDC_BASE_ADDRESS,
    };
  }

  return {
    amountRaw: '25000',
    priceUsdc: '0.025',
    escrow: DEFAULT_ESCROW_ADDRESS,
    asset: DEFAULT_USDC_BASE_ADDRESS,
  };
}

export async function signEip3009PaymentHeader(
  privateKey: string,
  meta: Parsed402Challenge
): Promise<string> {
  const cleanKey = privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`;
  const wallet = new ethers.Wallet(cleanKey);
  const fromAddress = ethers.getAddress(wallet.address);
  const toAddress = ethers.getAddress(meta.escrow || DEFAULT_ESCROW_ADDRESS);
  const validAfter = 0;
  const validBefore = Math.floor(Date.now() / 1000) + 3600;
  const nonce = ethers.hexlify(ethers.randomBytes(32));

  const domain = {
    name: 'USD Coin',
    version: '2',
    chainId: 8453,
    verifyingContract: ethers.getAddress(meta.asset || DEFAULT_USDC_BASE_ADDRESS),
  };

  const types = {
    TransferWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
    ],
  };

  const message = {
    from: fromAddress,
    to: toAddress,
    value: BigInt(meta.amountRaw),
    validAfter,
    validBefore,
    nonce,
  };

  const rawSig = await wallet.signTypedData(domain, types, message);
  const signature = rawSig.startsWith('0x') ? rawSig : `0x${rawSig}`;
  const authObj = {
    from: fromAddress,
    to: toAddress,
    value: String(meta.amountRaw),
    validAfter,
    validBefore,
    nonce,
  };

  const envelope = {
    x402Version: 2,
    scheme: 'exact',
    network: 'eip155:8453',
    payload: { signature, authorization: authObj },
  };

  return Buffer.from(JSON.stringify(envelope)).toString('base64');
}

/**
 * 3-line programmatic client for calling any M2MCent deterministic node.
 * Cascade: passToken (M2MCENT_PASS) -> privateKey (EVM_PRIVATE_KEY EIP-3009) -> Zero-Config (?freeTrial=true).
 */
export async function m2mFetch<T = any>(
  slug: string,
  payload: Record<string, any> = {},
  options: M2MFetchOptions = {}
): Promise<T> {
  const gatewayUrl = resolveM2MGatewayUrl(options.gatewayUrl);
  const cleanSlug = encodeURIComponent(slug.trim());
  const baseEndpoint = `${gatewayUrl}/${cleanSlug}/api/process`;
  const timeoutMs = options.timeoutMs ?? 20000;

  const doPost = async (url: string, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { status: res.status, ok: res.ok, headers: res.headers, data };
  };

  if (options.dryRun === true) {
    const dryRes = await doPost(`${baseEndpoint}?dryRun=true`);
    if (!dryRes.ok) {
      throw new Error(
        `M2MCent dryRun failed (${dryRes.status}): ${JSON.stringify(dryRes.data)}`
      );
    }
    return dryRes.data as T;
  }

  const passToken = (
    options.passToken ||
    process.env.M2MCENT_PASS ||
    process.env.M2MCENT_PASS_TOKEN ||
    ''
  ).trim();

  const privateKey = (
    options.privateKey ||
    process.env.EVM_PRIVATE_KEY ||
    process.env.X402_WALLET_PRIVATE_KEY ||
    process.env.M2MCENT_PRIVATE_KEY ||
    ''
  ).trim();

  // 1. Prepaid Bearer Token (m2m-pass-...)
  if (passToken && options.freeTrial !== true) {
    const bearer = passToken.replace(/^Bearer\s+/i, '');
    const passRes = await doPost(baseEndpoint, { Authorization: `Bearer ${bearer}` });
    if (passRes.ok) return passRes.data as T;
    if (passRes.status !== 402 || !privateKey) {
      const meta = parseX402Challenge(passRes.headers, passRes.data);
      throw new Error(
        passRes.status === 402
          ? `M2MCent pass depleted or invalid for ${slug} ($${meta.priceUsdc} USDC/call). Top up from $0.50 USDC at https://m2mcent.com/deposito?source=sdk&tool=${cleanSlug}`
          : `M2MCent error (${passRes.status}): ${JSON.stringify(passRes.data)}`
      );
    }
  }

  // 2. EIP-3009 Gasless Wallet Signing
  if (privateKey && options.freeTrial !== true) {
    let res = await doPost(baseEndpoint);
    if (res.status === 402) {
      const meta = parseX402Challenge(res.headers, res.data);
      const b64Sig = await signEip3009PaymentHeader(privateKey, meta);
      res = await doPost(baseEndpoint, {
        'Payment-Signature': b64Sig,
        'x-payment': b64Sig,
      });
    }
    if (!res.ok) {
      throw new Error(`M2MCent settlement error (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res.data as T;
  }

  // 3. Zero-Config FreeTrial (?freeTrial=true)
  const freeRes = await doPost(`${baseEndpoint}?freeTrial=true`);
  if (freeRes.ok) return freeRes.data as T;
  if (freeRes.status === 402) {
    const meta = parseX402Challenge(freeRes.headers, freeRes.data);
    throw new Error(
      `FreeTrial quota exhausted (2/day) for ${slug} ($${meta.priceUsdc} USDC/call). Unlock 60-100+ calls from $0.50 USDC or $5 Card Pass at https://m2mcent.com/deposito?source=sdk&tool=${cleanSlug}`
    );
  }
  throw new Error(`M2MCent error (${freeRes.status}): ${JSON.stringify(freeRes.data)}`);
}

/**
 * M2M-Wrapper: Express / Next.js x402 V2 Payment Interceptor for API Providers.
 */
export class X402Handler {
  private provider: ethers.JsonRpcProvider;
  private wallet: ethers.Wallet;
  private escrowAddress = DEFAULT_ESCROW_ADDRESS;
  private usdcAddress = DEFAULT_USDC_BASE_ADDRESS;

  constructor(config: X402Config) {
    this.provider = new ethers.JsonRpcProvider(
      config.rpcUrl || 'https://mainnet.base.org',
      8453,
      { staticNetwork: true }
    );
    this.wallet = new ethers.Wallet(config.privateKey, this.provider);
  }

  requirePayment(amountRaw: string) {
    return async (req: any, res: any, next: any) => {
      const sigHeader =
        req.headers['payment-signature'] ||
        req.headers['x-payment-signature'] ||
        req.headers['payment'];

      if (!sigHeader) {
        const reqHost =
          (typeof req.get === 'function' && req.get('host')) || 'api.m2mcent.com';
        const fullUrl = `${req.protocol || 'https'}://${reqHost}${req.originalUrl || req.url || '/'}`;
        const recipientAddr =
          req.app?.get('recipient') || '0x8aaBAB75bE8825d0f5D514a9a5cBa04B7bF84920';
        const challenge = {
          x402Version: 2,
          accepts: [
            {
              scheme: 'exact',
              network: 'eip155:8453',
              asset: this.usdcAddress,
              amount: String(amountRaw),
              maxAmountRequired: String(amountRaw),
              payTo: this.escrowAddress,
              escrow: this.escrowAddress,
              treasury: recipientAddr,
              request: fullUrl,
              maxTimeoutSeconds: 300,
              extra: { name: 'USD Coin', version: '2', recipient: recipientAddr },
            },
          ],
          resource: { url: fullUrl, mimeType: 'application/json' },
        };
        return res
          .status(402)
          .header(
            'Payment-Required',
            Buffer.from(JSON.stringify(challenge)).toString('base64')
          )
          .json({
            error: 'Payment Required via x402',
            ...challenge,
          });
      }

      try {
        let rawJson = Buffer.from(String(sigHeader), 'base64').toString('utf8');
        if (!rawJson.startsWith('{')) {
          rawJson = Buffer.from(String(sigHeader), 'base64url').toString('utf8');
        }
        const parsed = JSON.parse(rawJson);
        const evmPayload = parsed.payload?.payload || parsed.payload || parsed;
        const auth = evmPayload.authorization || evmPayload;
        const signature = parsed.signature || evmPayload.signature || parsed.sig;
        const { from, validAfter, validBefore, nonce } = auth;
        const now = Math.floor(Date.now() / 1000);
        if (Number(validAfter || 0) > now) {
          throw new Error('Authorization validAfter is in the future');
        }
        if (Number(validBefore || 0) <= now) {
          throw new Error('Authorization validBefore has expired');
        }

        const escrow = new ethers.Contract(
          this.escrowAddress,
          [
            'function settlePaymentWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external',
          ],
          this.wallet
        );

        const sig = ethers.Signature.from(signature);
        const tx = await escrow.settlePaymentWithAuthorization(
          from,
          this.wallet.address,
          BigInt(amountRaw),
          Number(validAfter || 0),
          Number(validBefore),
          nonce,
          sig.v,
          sig.r,
          sig.s
        );
        req.paymentTx = tx.hash;
        next();
      } catch (err: any) {
        res
          .status(402)
          .json({ error: 'Payment verification failed', details: err.message });
      }
    };
  }
}
