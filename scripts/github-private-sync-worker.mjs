import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fetchPrivateGitHubMetadata } from '../src/github-private-local.ts';
import {
    GITHUB_PRIVATE_IMPORT_PATH, GITHUB_PRIVATE_MAX_BODY, GITHUB_PRIVATE_SIGNATURE_PREFIX,
} from '../src/github-private-import.ts';

export async function readGitHubPrivateSyncConfig(path = join(homedir(), 'Library',
    'Application Support', 'CodeStats', 'github-private-sync.json')) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid()
            || (info.mode & 0o077) || info.size > 4096) {
            throw new Error('The GitHub private sync config must be an owned private file.');
        }
        try {
            return JSON.parse(await file.readFile('utf8'));
        } catch {
            throw new Error('GitHub private sync config has invalid JSON.');
        }
    } finally {
        await file.close();
    }
}

function verifyConfig(config) {
    let origin;
    try { origin = new URL(config.origin); }
    catch { throw new Error('Use the configured HTTPS Worker origin.'); }
    if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/'
        || !/^[0-9a-f]{64}$/i.test(config.syncToken)
        || typeof config.token !== 'string' || !config.token.startsWith('github_pat_')
        || (config.includeForks !== undefined && typeof config.includeForks !== 'boolean')) {
        throw new Error('Invalid origin, filter or local GitHub private sync credentials.');
    }
    return origin;
}

async function published(origin, reading, fetcher) {
    const response = await fetcher(new URL('/api/stats?sources=github', origin), {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    });
    try {
        if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
            return false;
        }
        const github = (await response.json())?.github?.data;
        return github?.visibility === 'all'
            && github.privateMetadataObservedAt === reading.observedAt
            && github.privateRepositories === reading.privateRepositories
            && github.username?.toLowerCase() === reading.username.toLowerCase();
    } finally {
        if (!response.bodyUsed) await response.body?.cancel();
    }
}

/** The GitHub PAT stays in GET Authorization headers against api.github.com. */
export async function runGitHubPrivateSync(config, options = {}) {
    const origin = verifyConfig(config);
    const fetcher = options.fetch ?? fetch;
    const clock = options.clock ?? Date.now;
    const data = await fetchPrivateGitHubMetadata(config, fetcher);
    const reading = { observedAt: new Date(clock()).toISOString(), ...data };
    const body = JSON.stringify(reading);
    if (Buffer.byteLength(body) > GITHUB_PRIVATE_MAX_BODY) {
        throw new Error('GitHub private aggregate exceeds the supported payload size.');
    }
    const signature = createHmac('sha256', config.syncToken)
        .update(GITHUB_PRIVATE_SIGNATURE_PREFIX).update(body).digest('hex');
    let upload;
    try {
        upload = await fetcher(new URL(GITHUB_PRIVATE_IMPORT_PATH, origin), {
            method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { 'Content-Type': 'application/json',
                'X-CodeStats-Signature': 'sha256=' + signature },
        });
        await upload.body?.cancel();
    } catch { /* A network error may still have saved the reading. */ }
    if (upload?.status >= 400 && upload.status < 500) {
        throw new Error('Worker rejected the GitHub private aggregate (HTTP ' + upload.status + ').');
    }
    for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await (options.wait ?? delay)(500 * 2 ** attempt);
        if (await published(origin, reading, fetcher).catch(() => false)) {
            return { observedAt: reading.observedAt, verified: true };
        }
    }
    throw new Error('GitHub private aggregate publication could not be verified.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    try {
        const receipt = await runGitHubPrivateSync(await readGitHubPrivateSyncConfig());
        console.log(JSON.stringify({ event: 'github-private-sync', ...receipt,
            completedAt: new Date().toISOString() }));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
