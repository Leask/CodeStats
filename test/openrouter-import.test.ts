import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeOpenRouterUsage } from '../src/openrouter-usage';
import { profileIdentity } from '../src/snapshot';
import type { Env, StatsSnapshot } from '../src/types';
import { importOpenRouterRequest, OPENROUTER_IMPORT_PATH } from '../src/usage-import';

vi.mock('cloudflare:workers', () => ({
    DurableObject: class {
        constructor(_state: unknown, protected env: unknown) {}
    },
}));

const observedAt = '2026-11-28T12:00:00.000Z';
const now = Date.parse(observedAt);
const observation = {
    observedAt, since: '2026-11-01T00:00:00.000Z',
    until: '2026-11-28T00:00:00.000Z', totalTokens: 2700,
    totalPrompts: 30, longestStreakDays: 5,
};
const settings = {
    GITHUB_USERNAME: '', WAKATIME_USERNAME: '', FRESH_SECONDS: '60',
    RETRY_SECONDS: '60', OPENROUTER_SYNC_TOKEN: '4e'.repeat(32),
    CODEX_SYNC_TOKEN: '03'.repeat(32),
};

function signed(options: {
    body?: string; signBody?: string; secret?: string; query?: string;
} = {}): Request {
    const body = options.body ?? JSON.stringify(observation);
    const signature = createHmac('sha256', options.secret ?? settings.OPENROUTER_SYNC_TOKEN)
        .update('codestats-openrouter-v1\n').update(options.signBody ?? body).digest('hex');
    return new Request('https://cards.invalid' + OPENROUTER_IMPORT_PATH + (options.query ?? ''), {
        method: 'POST', headers: { 'Content-Type': 'application/json',
            'X-CodeStats-Signature': 'sha256=' + signature }, body,
    });
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('OpenRouter aggregate imports', () => {
    it('derives the display fields from the validated aggregate', () => {
        expect(normalizeOpenRouterUsage(observation, now)).toMatchObject({
            observedAt, data: { service: 'openrouter', collectionVersion: 3,
                totalTokens: 2700, totalPrompts: 30, period: 'Since 2026-11-01',
                summary: { averageDailyTokens: 100, averageWeeklyTokens: 700,
                    longestStreakDays: 5 } },
        });
        expect(normalizeOpenRouterUsage({ ...observation,
            observedAt: '2026-11-29T00:00:12.000Z',
        }, Date.parse('2026-11-29T00:00:13.000Z')).data.until).toBe(observation.until);
    });

    it('rejects unrelated fields, expired records and invalid windows or counts', () => {
        expect(() => normalizeOpenRouterUsage({ ...observation,
            key: 'private-fixture',
        }, now)).toThrow('exactly the aggregate fields');
        expect(() => normalizeOpenRouterUsage(observation, now + 901_000))
            .toThrow('outside the import window');
        for (const patch of [
            { observedAt: '2026-11-28T12:02:00.000Z' },
            { since: '2026-11-01T00:00:01.000Z' },
            { since: '2025-11-01T00:00:00.000Z' },
            { until: '2026-11-29T00:00:00.000Z' },
            { totalPrompts: -1 }, { totalTokens: Number.MAX_SAFE_INTEGER + 1 },
            { longestStreakDays: 28 },
        ]) {
            expect(() => normalizeOpenRouterUsage({ ...observation, ...patch }, now)).toThrow();
        }
    });

    it('authenticates exact bytes using only the distinct OpenRouter sync secret', async () => {
        const save = vi.fn(async () => undefined);
        expect((await importOpenRouterRequest(signed({ secret: settings.CODEX_SYNC_TOKEN }),
            settings, save)).status).toBe(401);
        expect((await importOpenRouterRequest(signed({ body: '{}',
            signBody: JSON.stringify(observation) }), settings, save)).status).toBe(401);
        expect((await importOpenRouterRequest(signed({ body: 'x'.repeat(20_000) }),
            settings, save)).status).toBe(413);
        expect((await importOpenRouterRequest(signed(),
            { ...settings, OPENROUTER_SYNC_TOKEN: settings.CODEX_SYNC_TOKEN }, save))
            .status).toBe(503);
        expect(save).not.toHaveBeenCalled();
        expect((await importOpenRouterRequest(signed(), settings, save)).status).toBe(200);
        expect(save).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledWith(observation);
    });

    it('preserves old data, then reads a signed import without provider access', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        const upstream = vi.fn(async () => { throw new Error('Unexpected network call.'); });
        vi.stubGlobal('fetch', upstream);
        const { SnapshotStore, default: worker } = await import('../src/index');
        const data = normalizeOpenRouterUsage(observation, now).data;
        const previous = { ...data, totalTokens: 350 };
        const values = new Map<string, unknown>();
        values.set('usage:openrouter:v1:last30completed', {
            data: previous, lastSuccessAt: '2026-11-18T00:00:00.000Z',
            lastAttemptAt: observedAt, lastError: null, retryAt: null, status: 'stale',
        });
        const configuredIdentity = profileIdentity(settings);
        let object: InstanceType<typeof SnapshotStore>;
        const env = { ...settings, SNAPSHOTS: {
            idFromName: (name: string) => ({ toString: () => name }),
            get: (id: { toString(): string }) => {
                expect(id.toString()).toBe(configuredIdentity);
                return { fetch: (url: string, init?: RequestInit) =>
                    object.fetch(new Request(url, init)) };
            },
        } } as unknown as Env;
        object = new SnapshotStore({
            id: { toString: () => configuredIdentity },
            waitUntil: () => {},
            storage: {
                get: async (key: string) => values.get(key),
                put: async (key: string, value: unknown) => { values.set(key, value); },
            },
        } as unknown as DurableObjectState, env);

        const read = async () => (await worker.fetch(new Request(
            'https://cards.invalid/api/stats?sources=openrouter',
        ), env)).json<StatsSnapshot>();
        expect((await read()).aiUsage?.openrouter).toMatchObject({
            status: 'stale', data: { totalTokens: 350 },
        });
        expect((await worker.fetch(signed({ query: '?github=alice' }), env)).status).toBe(400);
        const responses = await Promise.all([
            worker.fetch(signed(), env), worker.fetch(signed(), env),
        ]);
        expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
        expect((await read()).aiUsage?.openrouter).toMatchObject({
            status: 'fresh', data, lastSuccessAt: observedAt,
        });
        expect(values.get('usage:openrouter:import:v1')).toMatchObject({ data });
        expect(upstream).not.toHaveBeenCalled();
    });
});
