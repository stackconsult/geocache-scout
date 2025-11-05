import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit, getClientIp } from '../utils/rateLimit';
import crypto from 'node:crypto';

type CaptureRequestBody = {
  url: string;
  ownerRef?: string;
  context?: string;
};

type ChainOfCustodyEvent = {
  timestamp: string; // ISO 8601
  actor: string; // system/user identifier
  action: string; // e.g., 'CAPTURED_SOURCE'
  signature?: string; // reserved for future signing
};

export type EvidenceManifest = {
  id: string; // uuid
  discoveredAt: string; // ISO 8601
  sourceUrl: string;
  ownerRef?: string;
  context?: string;
  contentType?: string;
  size: number; // bytes
  sha256: string;
  capture: {
    agent: string; // e.g., geocache-scout/1.0
    clientIp?: string;
  };
  chainOfCustody: ChainOfCustodyEvent[];
  preview?: {
    textSnippet?: string; // UTF-8 snippet for UI display
    bytesSampled: number;
  };
};

function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeText(input: string, maxLen = 600): string {
  const limit = Math.min(input.length, maxLen);
  let out = '';
  for (let i = 0; i < limit; i++) {
    const code = input.charCodeAt(i);
    // Replace control chars (0-31) and DEL(127) with space
    out += code < 32 || code === 127 ? ' ' : input[i];
  }
  return out;
}

async function fetchRaw(url: string, timeoutMs = 10_000): Promise<{
  buffer: Buffer;
  contentType?: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Failed to fetch: ${res.status} ${res.statusText}`);
    }
    const contentType = res.headers.get('content-type') ?? undefined;
    const arrayBuf = await res.arrayBuffer();
    return { buffer: Buffer.from(arrayBuf), contentType };
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = getClientIp(req) || 'unknown';
  const rl = checkRateLimit(`capture:${ip}`, 10, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded', retryAfter: Math.ceil((rl.resetTime - Date.now()) / 1000) });
  }

  let body: CaptureRequestBody;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }

  const { url, ownerRef, context } = body ?? {};
  if (!url || typeof url !== 'string' || !isValidUrl(url)) {
    return res.status(400).json({ error: 'Invalid or missing "url"' });
  }

  try {
    const { buffer, contentType } = await fetchRaw(url);
    const size = buffer.byteLength;
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    // Prepare a small UTF-8 text preview (non-binary best-effort)
    let textSnippet: string | undefined;
    try {
      const utf8 = buffer.toString('utf8');
      const snippet = sanitizeText(utf8, 600);
      if (snippet.trim()) textSnippet = snippet;
    } catch {
      // ignore preview extraction errors
    }

    const manifest: EvidenceManifest = {
      id: crypto.randomUUID(),
      discoveredAt: new Date().toISOString(),
      sourceUrl: url,
      ownerRef,
      context,
      contentType,
      size,
      sha256,
      capture: {
        agent: 'geocache-scout/1.0',
        clientIp: ip,
      },
      chainOfCustody: [
        {
          timestamp: new Date().toISOString(),
          actor: 'system/geocache-scout',
          action: 'CAPTURED_SOURCE',
        },
      ],
      preview: {
        textSnippet,
        bytesSampled: Math.min(size, 1024 * 10),
      },
    };

    return res.status(200).json({ ok: true, manifest });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return res.status(500).json({ ok: false, error: message });
  }
}
