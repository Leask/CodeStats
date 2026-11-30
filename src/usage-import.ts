import type { Settings } from './types';
import { UpstreamError } from './errors';
import { codexUsageEnabled } from './profile';

export const CODEX_IMPORT_PATH = '/api/usage/codex';
export const OPENROUTER_IMPORT_PATH = '/api/usage/openrouter';
export const OPENROUTER_SIGNATURE_HEADER = 'X-CodeStats-Signature';
export const OPENROUTER_SIGNATURE_PREFIX = 'codestats-openrouter-v1\n';
export const MAX_USAGE_BODY = 16_384;

function matchesBearer(supplied: string, secret: string): boolean {
    const expected = 'Bearer ' + secret;
    let mismatch = supplied.length ^ expected.length;
    for (let index = 0; index < expected.length; index++) {
        mismatch |= expected.charCodeAt(index) ^ (supplied.charCodeAt(index) || 0);
    }
    return mismatch === 0;
}

async function validSignature(secret: string, hex: string, signaturePrefix: string,
    bytes: Uint8Array): Promise<boolean> {
    const encoder = new TextEncoder();
    const prefix = encoder.encode(signaturePrefix);
    const message = new Uint8Array(prefix.length + bytes.length);
    message.set(prefix);
    message.set(bytes, prefix.length);
    const digest = Uint8Array.from(hex.match(/../g)!, part => parseInt(part, 16));
    const key = await crypto.subtle.importKey(
        'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' },
        false, ['verify'],
    );
    return crypto.subtle.verify('HMAC', key, digest, message);
}

/** Separate credentials authorize bounded aggregate-only imports. */
async function importUsageRequest(
    request: Request, label: string, secret: string | undefined,
    save: (payload: unknown) => Promise<void>,
    signaturePrefix?: string, unsafeSecret = false, maxBody = MAX_USAGE_BODY,
): Promise<Response> {
    const headers = { 'Cache-Control': 'no-store' };
    if (request.method !== 'POST') {
        return new Response('Method not allowed', {
            status: 405, headers: { ...headers, Allow: 'POST' },
        });
    }
    if (!secret) {
        return new Response(`${label} import is not configured.`, { status: 404, headers });
    }
    if (secret.length < 32 || unsafeSecret) {
        return new Response(`Configure a ${label} sync secret of at least 32 characters.`, {
            status: 503, headers,
        });
    }
    const signature = signaturePrefix ? /^sha256=([0-9a-f]{64})$/.exec(
        request.headers.get(OPENROUTER_SIGNATURE_HEADER) ?? '',
    )?.[1] : undefined;
    if (signaturePrefix ? !signature
        : !matchesBearer(request.headers.get('Authorization') ?? '', secret)) {
        return new Response('Unauthorized', { status: 401, headers });
    }
    if (request.headers.get('Content-Type')?.split(';')[0].trim()
        !== 'application/json') {
        return new Response('Expected application/json.', { status: 415, headers });
    }
    const reader = request.body?.getReader();
    if (!reader) return new Response('Missing usage payload.', { status: 400, headers });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBody) {
            await reader.cancel();
            return new Response('Usage payload is too large.', { status: 413, headers });
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    if (signaturePrefix && signature
        && !await validSignature(secret, signature, signaturePrefix, bytes)) {
        return new Response('Unauthorized', { status: 401, headers });
    }
    let payload: unknown;
    try {
        payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return new Response('Invalid usage JSON.', { status: 400, headers });
    }
    try {
        await save(payload);
    } catch (error) {
        return new Response(error instanceof UpstreamError
            ? error.message : `Could not save ${label} aggregates.`, {
            status: error instanceof UpstreamError ? 400 : 503, headers,
        });
    }
    return Response.json({ saved: true }, { headers });
}

export function importCodexRequest(
    request: Request, settings: Settings, save: (payload: unknown) => Promise<void>,
): Promise<Response> {
    return importUsageRequest(request, 'Codex',
        codexUsageEnabled(settings) ? settings.CODEX_SYNC_TOKEN?.trim() : undefined, save);
}

export function importSignedUsageRequest(
    request: Request, label: string, secret: string | undefined,
    signaturePrefix: string, save: (payload: unknown) => Promise<void>,
    unsafeSecret = false, maxBody = MAX_USAGE_BODY,
): Promise<Response> {
    return importUsageRequest(request, label, secret, save,
        signaturePrefix, unsafeSecret, maxBody);
}

export function importOpenRouterRequest(
    request: Request, settings: Settings, save: (payload: unknown) => Promise<void>,
): Promise<Response> {
    const secret = settings.OPENROUTER_SYNC_TOKEN?.trim();
    return importSignedUsageRequest(request, 'OpenRouter', secret,
        OPENROUTER_SIGNATURE_PREFIX, save, !!secret
            && (secret === settings.CODEX_SYNC_TOKEN?.trim() || /^sk-or-/i.test(secret)));
}
