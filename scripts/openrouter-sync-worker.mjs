import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fetchOpenRouterUsage } from '../src/ai-usage.ts';

export function openRouterSyncConfigPath() {
    return join(homedir(), 'Library', 'Application Support', 'CodeStats',
        'openrouter-sync.json');
}

export async function readOpenRouterSyncConfig(path = openRouterSyncConfigPath()) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid()
            || (info.mode & 0o077) || info.size > 4096) {
            throw new Error('The OpenRouter sync config must be an owned private file.');
        }
        return JSON.parse(await file.readFile('utf8'));
    } finally {
        await file.close();
    }
}

function validate(config) {
    let origin;
    try { origin = new URL(config.origin); }
    catch { throw new Error('Use the configured HTTPS Worker origin.'); }

    if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/'
        || !/^sk-or-v1-[a-f\d]{64}$/i.test(config.managementKey)
        || !/^[a-f\d]{64}$/i.test(config.syncToken)) {
        throw new Error('Invalid Worker origin or local OpenRouter sync credentials.');
    }
    return origin;
}

async function published(origin, reading, fetcher) {
    const response = await fetcher(new URL('/api/stats?sources=openrouter', origin), {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    });
    try {
        if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
            return false;
        }
        const result = (await response.json())?.aiUsage?.openrouter;
        const data = result?.data;
        return Boolean(data)
            && result.lastSuccessAt === reading.observedAt
            && ['since', 'until', 'totalTokens', 'totalPrompts']
                .every(name => data[name] === reading[name])
            && data.summary?.longestStreakDays === reading.longestStreakDays;
    } finally {
        if (!response.bodyUsed) await response.body?.cancel();
    }
}

/** Only the allowlisted aggregate, authenticated with a separate import key. */
export async function runOpenRouterSync(config, options = {}) {
    const origin = validate(config);
    const fetcher = options.fetch ?? fetch;
    const now = options.clock ?? Date.now;
    const data = await fetchOpenRouterUsage({
        OPENROUTER_API_KEY: config.managementKey,
        OPENROUTER_USAGE_SINCE: config.since,
    }, fetcher, now);

    const reading = {
        observedAt: new Date(now()).toISOString(),
        since: data.since,
        until: data.until,
        totalTokens: data.totalTokens,
        totalPrompts: data.totalPrompts,
        longestStreakDays: data.summary.longestStreakDays,
    };
    const body = JSON.stringify(reading);
    const signature = createHmac('sha256', config.syncToken)
        .update('codestats-openrouter-v1\n').update(body).digest('hex');

    // If the POST result is uncertain, use readback as the authority.
    // An observation is never submitted twice.
    let upload;
    try {
        upload = await fetcher(new URL('/api/usage/openrouter', origin), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json',
                'X-CodeStats-Signature': 'sha256=' + signature },
            body, redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        await upload.body?.cancel();
    } catch { /* The request might have reached the Worker. */ }
    if (upload?.status >= 400 && upload.status < 500) {
        throw new Error('Worker rejected the OpenRouter aggregate (HTTP ' + upload.status + ').');
    }

    for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await (options.wait ?? delay)(500 * 2 ** attempt);
        const matches = await published(origin, reading, fetcher).catch(() => false);
        if (matches) return { observedAt: reading.observedAt, verified: true };
    }
    throw new Error('OpenRouter aggregate publication could not be verified.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    try {
        const config = await readOpenRouterSyncConfig();
        const receipt = await runOpenRouterSync(config);
        console.log(JSON.stringify({ event: 'openrouter-sync', ...receipt,
            completedAt: new Date().toISOString() }));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
