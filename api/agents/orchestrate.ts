import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit, getClientIp } from '../utils/rateLimit';
import crypto from 'node:crypto';

// Request body shape for orchestration
type OrchestrateBody = {
  url: string;
  ownerRef?: string;
  context?: string;
  callbackUrl?: string; // optional webhook (not used by default)
  providerOverride?: 'huggingface' | 'openai';
};

// Evidence and chain-of-custody types
type ChainOfCustodyEvent = {
  timestamp: string;
  actor: string;
  action: string;
};

type EvidenceManifest = {
  id: string;
  discoveredAt: string;
  sourceUrl: string;
  ownerRef?: string;
  context?: string;
  contentType?: string;
  size: number;
  sha256: string;
  capture: { agent: string; clientIp?: string };
  chainOfCustody: ChainOfCustodyEvent[];
  preview?: { textSnippet?: string; bytesSampled: number };
};

function isValidUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeText(input: string, maxLen = 1200): string {
  const limit = Math.min(input.length, maxLen);
  let out = '';
  for (let i = 0; i < limit; i++) {
    const code = input.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : input[i];
  }
  return out;
}

async function fetchRaw(url: string, timeoutMs = 10_000): Promise<{ buffer: Buffer; contentType?: string }>{
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', signal: controller.signal });
    if (!res.ok) throw new Error(`Failed to fetch: ${res.status} ${res.statusText}`);
    const contentType = res.headers.get('content-type') ?? undefined;
    const arrayBuf = await res.arrayBuffer();
    return { buffer: Buffer.from(arrayBuf), contentType };
  } finally {
    clearTimeout(timeout);
  }
}

async function analyzeWithHuggingFace(text: string): Promise<{ categories: string[]; pii: { emails: string[]; phones: string[] }; summary: string }>{
  const apiKey = process.env.HUGGINGFACE_API_KEY;
  const model = process.env.HUGGINGFACE_MODEL || 'mistralai/Mistral-7B-Instruct-v0.2';
  if (!apiKey) {
    // Fallback: basic regex-based analysis if API key isn't configured
    const emails = Array.from(text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)).map(m => m[0]);
    const phones = Array.from(text.matchAll(/\+?\d[\d\s().-]{7,}\d/g)).map(m => m[0]);
    return { categories: ['unknown'], pii: { emails, phones }, summary: text.slice(0, 200) };
  }

  const prompt = `You are a security content classifier assisting lawful incident response. Analyze the provided text. Respond ONLY in JSON with keys: categories (string[]), pii: { emails: string[], phones: string[] }, summary (string, <= 280 chars). Text:\n\n${text.slice(0, 2000)}`;

  const resp = await fetch(`https://api-inference.huggingface.co/models/${encodeURIComponent(model)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ inputs: prompt, parameters: { max_new_tokens: 256, return_full_text: false } }),
  });

  if (!resp.ok) {
    const raw = await resp.text();
    throw new Error(`HF API error: ${resp.status} ${resp.statusText} ${raw}`);
  }
  const data: unknown = await resp.json();
  // HF text generation returns array with { generated_text }
  let outText = '';
  if (Array.isArray(data)) {
    const first = data[0] as { generated_text?: string } | undefined;
    if (first && typeof first.generated_text === 'string') {
      outText = first.generated_text;
    }
  }
  try {
    const jsonStart = outText.indexOf('{');
    const jsonEnd = outText.lastIndexOf('}');
    const jsonStr = jsonStart >= 0 && jsonEnd > jsonStart ? outText.slice(jsonStart, jsonEnd + 1) : '{}';
    const parsed = JSON.parse(jsonStr);
    const categories = Array.isArray(parsed.categories) ? parsed.categories.map(String) : [];
    const pii = parsed.pii && typeof parsed.pii === 'object' ? {
      emails: Array.isArray(parsed.pii.emails) ? parsed.pii.emails.map(String) : [],
      phones: Array.isArray(parsed.pii.phones) ? parsed.pii.phones.map(String) : [],
    } : { emails: [], phones: [] };
    const summary = typeof parsed.summary === 'string' ? parsed.summary.slice(0, 280) : '';
    return { categories, pii, summary };
  } catch {
    const emails = Array.from(text.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)).map(m => m[0]);
    const phones = Array.from(text.matchAll(/\+?\d[\d\s().-]{7,}\d/g)).map(m => m[0]);
    return { categories: [], pii: { emails, phones }, summary: text.slice(0, 200) };
  }
}

function redactPII(input: string, emails: string[], phones: string[]): { redacted: string; emailsRedacted: number; phonesRedacted: number }{
  let redacted = input;
  let emailsRedacted = 0;
  for (const e of emails) {
    if (!e) continue;
    const re = new RegExp(e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    redacted = redacted.replace(re, '[REDACTED-EMAIL]');
    emailsRedacted++;
  }
  let phonesRedacted = 0;
  for (const p of phones) {
    if (!p) continue;
    const re = new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
    redacted = redacted.replace(re, '[REDACTED-PHONE]');
    phonesRedacted++;
  }
  return { redacted, emailsRedacted, phonesRedacted };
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
  const rl = checkRateLimit(`orchestrate:${ip}`, 5, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded', retryAfter: Math.ceil((rl.resetTime - Date.now()) / 1000) });
  }

  let body: OrchestrateBody;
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

    // try to extract preview text
    let textSnippet: string | undefined;
    try {
      const utf8 = buffer.toString('utf8');
      const snippet = sanitizeText(utf8, 1200);
      if (snippet.trim()) textSnippet = snippet;
    } catch {/* ignore */}

    const manifest: EvidenceManifest = {
      id: crypto.randomUUID(),
      discoveredAt: new Date().toISOString(),
      sourceUrl: url,
      ownerRef,
      context,
      contentType,
      size,
      sha256,
      capture: { agent: 'geocache-scout/1.0', clientIp: ip },
      chainOfCustody: [ { timestamp: new Date().toISOString(), actor: 'system/geocache-scout', action: 'CAPTURED_SOURCE' } ],
      preview: { textSnippet, bytesSampled: Math.min(size, 10240) },
    };

    // Analysis (best-effort if we have any text)
    let analysis: { categories: string[]; pii: { emails: string[]; phones: string[] }; summary: string } | undefined;
    if (textSnippet) {
      analysis = await analyzeWithHuggingFace(textSnippet);
    }

    // Redaction on preview only (non-destructive)
    const piiEmails = analysis?.pii.emails ?? [];
    const piiPhones = analysis?.pii.phones ?? [];
    const redactionResult = textSnippet ? redactPII(textSnippet, piiEmails, piiPhones) : undefined;

    // Draft a terms-compliant notice (not sent)
    const subject = `Request to review/remove unauthorized content – Evidence attached (Case ${manifest.id})`;
    const bodyText = `Hello Provider/Host,\n\nWe are contacting you regarding content at ${url} that may include unauthorized distribution of materials belonging to our client.\n\nSummary:\n- Owner: ${ownerRef || 'Unknown'}\n- Evidence SHA-256: ${sha256}\n- Timestamp: ${manifest.discoveredAt}\n- Basis: Terms of Service / applicable law\n- Requested action: Review and remove content per your ToS if applicable\n\nEvidence package (preview, not PII):\n${(redactionResult?.redacted || '').slice(0, 600)}\n\nPlease confirm receipt and advise on next steps.\n\nThank you.`;

    return res.status(200).json({ ok: true, manifest, analysis, redaction: redactionResult ? {
      redactedPreview: redactionResult.redacted,
      emailsRedacted: redactionResult.emailsRedacted,
      phonesRedacted: redactionResult.phonesRedacted,
    } : undefined, noticeDraft: { subject, body: bodyText }, hashVault: { sha256, size, contentType } });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return res.status(500).json({ ok: false, error: message });
  }
}
