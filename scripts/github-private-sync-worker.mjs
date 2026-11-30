import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { fetchGitHub } from '../src/github.ts';
import { fetchGitHubActivity } from '../src/github-activity.ts';
import { fetchPrivateGitHubMetadata } from '../src/github-private-local.ts';
import {
    GITHUB_PRIVATE_IMPORT_PATH, GITHUB_PRIVATE_MAX_BODY, GITHUB_PRIVATE_SIGNATURE_PREFIX,
    normalizeGitHubSnapshot,
} from '../src/github-private-import.ts';

const exec = promisify(execFile);

function verifyConfig(config) {
    let origin;
    try { origin = new URL(config.origin); }
    catch { throw new Error('Use the configured HTTPS Worker origin.'); }
    if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/'
        || !/^[0-9a-f]{64}$/i.test(config.syncToken)
        || !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(config.username)
        || (config.credential === undefined
            && (typeof config.token !== 'string' || !config.token.startsWith('github_pat_')))
        || (config.credential !== undefined && config.credential !== 'gh')
        || (config.includeForks !== undefined && typeof config.includeForks !== 'boolean')) {
        throw new Error('Invalid origin, filter or local GitHub private sync credentials.');
    }
    return origin;
}

async function cliToken(username) {
    const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN',
        'GITHUB_ENTERPRISE_TOKEN']) {
        delete env[key];
    }
    try {
        const { stdout } = await exec('gh', ['auth', 'token', '--hostname',
            'github.com', '--user', username, '--no-refresh'], {
            env, timeout: 10_000, maxBuffer: 4096,
        });
        const value = stdout.trim();
        if (/^gho_[a-z\d]+$/i.test(value)) return value;
    } catch { /* GitHub CLI diagnostics can contain sensitive details. */ }
    throw new Error('The configured GitHub CLI account needs a local OAuth session.');
}

/** Read-only repository and personal activity collectors, with one observation time. */
export async function collectGitHubSnapshot(config, options = {}) {
    const fetcher = options.fetch ?? fetch;
    const clock = options.clock ?? Date.now;
    const token = await (options.readCredential ?? cliToken)(config.username);
    const settings = {
        GITHUB_USERNAME: config.username,
        GITHUB_TOKEN: token,
        GITHUB_VISIBILITY: 'all',
        GITHUB_REPOSITORY_AFFILIATIONS: config.affiliations?.join(','),
        GITHUB_INCLUDE_FORKS: String(config.includeForks ?? true),
        GITHUB_INCLUDE_OWN_CONTRIBUTIONS: String(config.includeOwnContributions ?? true),
    };
    const [github, activity] = await Promise.all([
        fetchGitHub(settings, fetcher),
        fetchGitHubActivity(settings, fetcher, clock),
    ]);
    const observedAt = clock();
    return normalizeGitHubSnapshot({
        observedAt: new Date(observedAt).toISOString(), github, activity,
    }, config.username, observedAt);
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
        const value = await response.json();
        const github = value?.github?.data;
        if (reading.github) {
            const { repositoryLanguageCounts: _internal, ...expected } = reading.github;
            return value?.github?.lastSuccessAt === reading.observedAt
                && value?.githubActivity?.lastSuccessAt === reading.observedAt
                && isDeepStrictEqual(github, expected)
                && isDeepStrictEqual(value?.githubActivity?.data, reading.activity);
        }
        return github?.visibility === 'all'
            && github.privateMetadataObservedAt === reading.observedAt
            && github.privateRepositories === reading.privateRepositories
            && github.username?.toLowerCase() === reading.username.toLowerCase();
    } finally {
        if (!response.bodyUsed) await response.body?.cancel();
    }
}

/** The GitHub credential stays on GitHub API requests from this machine. */
export async function runGitHubPrivateSync(config, options = {}) {
    const origin = verifyConfig(config);
    const fetcher = options.fetch ?? fetch;
    const clock = options.clock ?? Date.now;
    const legacy = config.credential === undefined
        ? await fetchPrivateGitHubMetadata(config, fetcher) : undefined;
    const reading = config.credential === 'gh' ? await collectGitHubSnapshot(config, options)
        : { observedAt: new Date(clock()).toISOString(), ...legacy };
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
