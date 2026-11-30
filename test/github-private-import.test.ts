import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHandler } from '../src/app';
import {
    GITHUB_PRIVATE_IMPORT_PATH, GITHUB_PRIVATE_SIGNATURE_PREFIX, GitHubPrivateStore,
    normalizeGitHubPrivateMetadata, normalizeGitHubSnapshot,
} from '../src/github-private-import';
import type { Storage } from '../src/cache';
import { createProfileCache } from '../src/snapshot';
import type { Settings, SourceSnapshot, StatsSnapshot } from '../src/types';

const now = Date.UTC(2026, 10, 30, 1);
const secret = 'c'.repeat(64);
const env: Settings = {
    GITHUB_USERNAME: 'Leask', WAKATIME_USERNAME: '',
    DEFAULT_RANGE: 'all_time', FRESH_SECONDS: '21600', RETRY_SECONDS: '900',
    GITHUB_PRIVATE_SYNC_TOKEN: secret,
};
const language = (name: string, bytes: number) => ({ name, bytes, color: '#8b949e' });
const reading = () => ({
    observedAt: new Date(now).toISOString(),
    username: 'Leask',
    includeForks: true,
    privateRepositories: 2,
    internalRepositories: 0,
    analyzedForks: 1,
    stars: 3,
    forks: 1,
    languages: [language('Python', 12), language('Rust', 10)],
    repositoryLanguageCounts: [
        { languages: ['Python'], repositories: 1 },
        { languages: ['Rust'], repositories: 1 },
    ],
    totalBytes: 22,
});

const empty = <T>(): SourceSnapshot<T> => ({
    data: null, lastSuccessAt: null, lastAttemptAt: null,
    lastError: null, retryAt: null, status: 'unavailable',
});

const base = (): StatsSnapshot => ({
    schemaVersion: 1, range: 'all_time', generatedAt: new Date(now).toISOString(),
    github: {
        ...empty(),
        status: 'fresh',
        data: {
            username: 'Leask', name: 'Leask', visibility: 'public',
            followers: 1, publicRepositories: 1, analyzedRepositories: 1,
            includeForks: true, stars: 7, forks: 4, pullRequests: 8, issues: 9,
            languages: [language('Python', 18)], totalBytes: 18,
            repositoryLanguageCounts: [{ languages: ['Python'], repositories: 1 }],
            scope: 'Public repository statistics.',
        },
    },
    githubActivity: {
        ...empty(), status: 'fresh',
        data: { username: 'Leask', visibility: 'public', scope: 'Public activity.',
            commits: 4, contributionsByYear: [] },
    },
    wakatime: empty(),
});

const complete = () => ({
    observedAt: new Date(now).toISOString(),
    github: {
        ...base().github.data!,
        collectionVersion: 7, repositoryAffiliations: ['OWNER', 'COLLABORATOR',
            'ORGANIZATION_MEMBER'], bio: null, profileStatus: null, avatarDataUri: null,
        visibility: 'all', repositories: 3, publicRepositories: 1, privateRepositories: 2,
        analyzedRepositories: 3, analyzedForks: 1, mergedPullRequests: 6,
        repositoryLanguageCounts: [{ languages: ['Python'], repositories: 3 }],
    },
    activity: {
        collectionVersion: 3, includesOwnRepositories: true,
        username: 'Leask', visibility: 'all', scope: 'All visible contributions.',
        commits: 20, pullRequestsCommented: 3, pullRequestsReviewed: 7, issuesCommented: 8,
        discussionsStarted: 1, discussionsAnswered: 2, reviewContributions: 10,
        contributedRepositories: 4, allTimeContributedRepositories: 7, allTimeContributions: 42,
        contributionsByYear: [{ year: 2026, contributions: 42 }],
        recentFrom: '2025-11-30T01:00:00Z', recentTo: '2026-11-30T01:00:00Z',
        allTimeFrom: '2020-01-01T00:00:00Z', allTimeTo: '2026-11-30T01:00:00Z',
        organizationCount: 3,
    },
});

function prepare() {
    const state = new Map<string, unknown>();
    const storage: Storage = {
        get: async <T>(key: string) => state.get(key) as T | undefined,
        put: async <T>(key: string, value: T) => { state.set(key, value); },
    };
    const store = new GitHubPrivateStore(storage, env.GITHUB_USERNAME, env.FRESH_SECONDS,
        () => now);
    const handler = createHandler(async (_env, _range, selection) =>
        selection.mode === 'configured' ? store.merge(base()) : base(),
    undefined, undefined, (_env, payload) => store.save(payload));
    return { store, handler };
}

function signed(payload: unknown, path = GITHUB_PRIVATE_IMPORT_PATH,
    key = secret, prefix = GITHUB_PRIVATE_SIGNATURE_PREFIX) {
    const body = JSON.stringify(payload);
    const digest = createHmac('sha256', key).update(prefix).update(body).digest('hex');
    return new Request('https://codestats.example' + path, {
        method: 'POST', body,
        headers: {
            'Content-Type': 'application/json', 'X-CodeStats-Signature': 'sha256=' + digest,
        },
    });
}

describe('private GitHub metadata import', () => {
    it('publishes only totals for the configured profile', async () => {
        const { handler } = prepare();
        expect((await handler.fetch(signed(reading()), env)).status).toBe(200);
        const publicOutput = await (await handler.fetch(
            new Request('https://codestats.example/api/stats?github=Leask'), env,
        )).json() as StatsSnapshot;
        expect(publicOutput.github.data).toMatchObject({
            visibility: 'public', totalBytes: 18,
        });
        expect(publicOutput.github.data).not.toHaveProperty('privateRepositories');
        const configured = await (await handler.fetch(
            new Request('https://codestats.example/api/stats?sources=github'), env,
        )).json() as StatsSnapshot;
        expect(configured.github.data).toMatchObject({
            visibility: 'all', repositories: 3, privateRepositories: 2,
            privateMetadataObservedAt: reading().observedAt,
            totalBytes: 40, analyzedRepositories: 3, stars: 10, forks: 5,
            pullRequests: 8, issues: 9,
            languages: [language('Python', 30), language('Rust', 10)],
        });
        expect(configured.github.data).not.toHaveProperty('repositoryLanguageCounts');
        expect(configured.githubActivity).toEqual(base().githubActivity);
    });

    it('rejects other credential domains, selectors and replay', async () => {
        const { handler } = prepare();
        expect((await handler.fetch(signed(reading(), GITHUB_PRIVATE_IMPORT_PATH,
            secret, 'codestats-openrouter-v1\n'), env)).status).toBe(401);
        expect((await handler.fetch(signed(reading(), GITHUB_PRIVATE_IMPORT_PATH,
            'b'.repeat(64)), env)).status).toBe(401);
        expect((await handler.fetch(signed(reading(),
            GITHUB_PRIVATE_IMPORT_PATH + '?github=Leask'), env)).status).toBe(400);
        const results = await Promise.all([handler.fetch(signed(reading()), env),
            handler.fetch(signed(reading()), env)]);
        expect(results.map(response => response.status).sort()).toEqual([200, 400]);
    });

    it('cannot reuse the other aggregate sync credentials', async () => {
        const { handler } = prepare();
        expect((await handler.fetch(signed(reading()), {
            ...env, OPENROUTER_SYNC_TOKEN: secret,
        })).status).toBe(503);
    });

    it.each([
        { username: 'DifferentOwner' }, { token: 'invalid' },
        { observedAt: new Date(now - 16 * 60_000).toISOString() },
        { totalBytes: 21 }, { privateRepositories: 1 },
        { languages: [{ ...language('Rust', 22), repository: 'confidential' }] },
        { repositoryLanguageCounts: [{ languages: ['private-repository'], repositories: 2 }] },
    ])('rejects nonaggregate, expired or inconsistent metadata', patch => {
        expect(() => normalizeGitHubPrivateMetadata({ ...reading(), ...patch },
            'Leask', now)).toThrow();
    });

    it('keeps incomplete public bytes and mismatched fork mode unchanged', async () => {
        const { store } = prepare();
        await store.save(reading());
        const value = base();
        if (!value.github.data) throw new Error('Invalid fixture');
        value.github.data.languageCoverage = 'unavailable';
        const merged = await store.merge(value);
        expect(merged.github.data).toMatchObject({
            privateRepositories: 2, totalBytes: 18, analyzedRepositories: 1,
        });
        value.github.data.includeForks = false;
        expect(await store.merge(value)).toBe(value);
    });

    it('publishes repository and activity datasets together and keeps them after failed imports', async () => {
        const { handler } = prepare();
        const full = complete();
        expect((await handler.fetch(signed(full), env)).status).toBe(200);
        expect((await handler.fetch(signed(reading()), env)).status).toBe(400);
        expect((await handler.fetch(signed({
            ...full, activity: { ...full.activity, commits: undefined },
        }), env)).status).toBe(400);
        const read = await (await handler.fetch(new Request(
            'https://codestats.example/api/stats?sources=github',
        ), env)).json() as StatsSnapshot;
        expect(read.github.lastSuccessAt).toBe(full.observedAt);
        expect(read.githubActivity?.lastSuccessAt).toBe(full.observedAt);
        expect(read.github.data).toMatchObject({ repositories: 3, visibility: 'all' });
        expect(read.githubActivity?.data).toMatchObject({ commits: 20, visibility: 'all' });
        const isolated = await (await handler.fetch(new Request(
            'https://codestats.example/api/stats?github=Leask',
        ), env)).json() as StatsSnapshot;
        expect(isolated.githubActivity?.data?.visibility).toBe('public');
        expect(isolated.github.data).not.toHaveProperty('privateRepositories');
    });

    it.each([
        { username: 'OtherOwner' }, { allTimeContributions: 41 },
        { repositoryNames: ['private-repo'] }, { visibility: 'public' },
    ])('rejects partial or repository-identifying activity', activity => {
        const payload = complete();
        expect(() => normalizeGitHubSnapshot({
            ...payload, activity: { ...payload.activity, ...activity },
        }, 'Leask', now)).toThrow();
    });

    it('disables live GitHub requests for local sync mode even on a forced refresh', async () => {
        let upstreamCalls = 0;
        const cache = createProfileCache({
            get: async () => undefined,
            put: async () => undefined,
        }, { ...env, GITHUB_TOKEN: 'unused-worker-fixture' }, async () => {
            upstreamCalls++;
            return new Response(null, { status: 500 });
        });
        const result = await cache.read('all_time', () => {}, {
            sources: ['github'], force: true,
        });
        expect(upstreamCalls).toBe(0);
        expect(result.github).toMatchObject({ status: 'unavailable', data: null });
    });
});
