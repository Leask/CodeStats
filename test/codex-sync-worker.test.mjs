import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCodexSyncWorker } from '../scripts/codex-sync-worker.mjs';
import { verifyWorkerOrigin } from '../scripts/verify-worker-origin.mjs';

vi.mock('node:child_process', () => ({
    spawn: vi.fn(() => { throw new Error('Unexpected child process in worker fixture.'); }),
}));
vi.mock('../scripts/verify-worker-origin.mjs', () => ({
    verifyWorkerOrigin: vi.fn(async () => {
        throw new Error('Unexpected Cloudflare bootstrap in worker fixture.');
    }),
}));

const ORIGIN = 'https://codestats-fixture.workers.dev';
const TOKEN = 'a'.repeat(64);
const PRIVATE = 'fixture-private-auth-detail-never-publish';
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const KEY_FILE = 'codex-sync.json';
const RECEIPT_FILE = 'codex-sync-worker.json';
const summary = {
    lifetimeTokens: 142_300_000_000, peakDailyTokens: 7_000_000_000,
    longestRunningTurnSec: 158_760, currentStreakDays: 158,
    longestStreakDays: 160,
};
const reading = { summary, observedAt: AT };
const directories = [];

async function directory(record = { origin: ORIGIN, token: TOKEN, installed: true }) {
    const path = await mkdtemp(join(tmpdir(), 'codestats-worker-test-'));
    directories.push(path);
    await chmod(path, 0o700);
    if (record !== null) {
        await writeFile(join(path, KEY_FILE), JSON.stringify(record), { mode: 0o600 });
    }
    return path;
}

function published(value = reading) {
    const disabled = { data: null, lastSuccessAt: null, lastAttemptAt: null,
        lastError: null, retryAt: null, status: 'unavailable', enabled: false };
    return Response.json({ schemaVersion: 1, range: 'all_time', generatedAt: AT,
        github: disabled, wakatime: disabled, selectedSources: ['codex'],
        profile: { mode: 'configured', accounts: {} }, languageRows: [],
        aiUsage: { codex: {
        lastSuccessAt: value.observedAt,
        data: { totalTokens: value.summary.lifetimeTokens, summary: {
            peakDailyTokens: value.summary.peakDailyTokens,
            longestRunningTurnSec: value.summary.longestRunningTurnSec,
            currentStreakDays: value.summary.currentStreakDays,
            longestStreakDays: value.summary.longestStreakDays,
        } },
    } } });
}

function requests(responses, events = []) {
    return vi.fn(async (input, init = {}) => {
        events.push(init.method ?? 'GET');
        const response = responses.shift();
        if (response instanceof Error) throw response;
        if (!response) throw new Error('Unexpected extra request in worker fixture.');
        return response;
    });
}

const saved = path => readFile(join(path, RECEIPT_FILE), 'utf8').then(JSON.parse);

beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    vi.stubGlobal('fetch', vi.fn(async () => {
        throw new Error('Real network access is forbidden in worker fixtures.');
    }));
});

afterEach(async () => {
    await Promise.all(directories.splice(0).map(path => rm(path,
        { recursive: true, force: true })));
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('one-shot Codex sync worker', () => {
    it('posts only dated aggregates, verifies readback and saves a private complete receipt', async () => {
        const path = await directory();
        const reader = vi.fn(async () => ({ ...reading,
            identity: PRIVATE, dailyUsageBuckets: [{ privateThread: PRIVATE }],
        }));
        const send = requests([Response.json({ saved: true }), published()]);
        const result = await runCodexSyncWorker(ORIGIN,
            { directory: path, reader, fetch: send });
        expect(reader).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledTimes(2);
        const [postUrl, post] = send.mock.calls[0];
        expect(String(postUrl)).toBe(ORIGIN + '/api/usage/codex');
        expect(post).toMatchObject({ method: 'POST', redirect: 'manual' });
        expect(new Headers(post.headers).get('Authorization')).toBe('Bearer ' + TOKEN);
        expect(JSON.parse(post.body)).toEqual(reading);
        const [getUrl, get] = send.mock.calls[1];
        expect(String(getUrl)).toBe(ORIGIN + '/api/stats?sources=codex');
        expect(get).toMatchObject({ redirect: 'manual' });
        expect(new Headers(get.headers).has('Authorization')).toBe(false);
        expect(new Headers(get.headers).has('Cookie')).toBe(false);
        expect(result).toMatchObject({ ...reading, status: 'complete',
            verified: true, uploadAcknowledged: true });
        expect(await saved(path)).toEqual(result);
        expect((await stat(join(path, RECEIPT_FILE))).mode & 0o777).toBe(0o600);
        expect((await readdir(path)).sort()).toEqual([KEY_FILE, RECEIPT_FILE].sort());
        expect(JSON.stringify(result)).not.toContain(PRIVATE);
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(spawn).not.toHaveBeenCalled();
        expect(verifyWorkerOrigin).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('allowlists summary fields before either upload or receipt storage', async () => {
        const path = await directory();
        const reader = vi.fn(async () => ({ observedAt: AT,
            summary: { ...summary, privateAccountDiagnostic: PRIVATE },
        }));
        const send = requests([Response.json({ saved: true }), published()]);
        await runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send });
        expect(JSON.parse(send.mock.calls[0][1].body)).toEqual(reading);
        expect(JSON.stringify(await saved(path))).not.toContain(PRIVATE);
    });

    it.each([
        ['missing', null],
        ['uninstalled', { origin: ORIGIN, token: TOKEN, installed: false }],
        ['other origin', { origin: 'https://other-fixture.workers.dev',
            token: TOKEN, installed: true }],
    ])('refuses a %s managed key before reading or networking', async (_label, record) => {
        const path = await directory(record);
        const reader = vi.fn(async () => reading);
        const send = requests([]);
        await expect(runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send }))
            .rejects.toThrow('private installed sync key');
        expect(reader).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(verifyWorkerOrigin).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(await readdir(path)).toEqual(record === null ? [] : [KEY_FILE]);
        if (record !== null) {
            expect(JSON.parse(await readFile(join(path, KEY_FILE), 'utf8'))).toEqual(record);
        }
    });

    it('refuses a key readable by another user before collecting usage', async () => {
        const path = await directory();
        await chmod(join(path, KEY_FILE), 0o644);
        const reader = vi.fn(async () => reading);
        const send = requests([]);
        await expect(runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send }))
            .rejects.toThrow('private installed sync key');
        expect(reader).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });

    it('sanitizes local authentication failure and makes no upload', async () => {
        const path = await directory();
        const reader = vi.fn(async () => { throw new Error(PRIVATE + TOKEN); });
        const send = requests([]);
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const error = await runCodexSyncWorker(ORIGIN,
            { directory: path, reader, fetch: send }).catch(value => value);
        expect(error.message).toContain('no upload was attempted');
        expect(error.message).not.toContain(PRIVATE);
        expect(error.message).not.toContain(TOKEN);
        expect(send).not.toHaveBeenCalled();
        expect(await readdir(path)).toEqual([KEY_FILE]);
        expect(output).not.toHaveBeenCalled();
        expect(diagnostic).not.toHaveBeenCalled();
    });

    it('accepts matching readback after an uncertain POST without sending it twice', async () => {
        const path = await directory();
        const reader = vi.fn(async () => reading);
        const send = requests([new Error(PRIVATE + TOKEN), published()]);
        const result = await runCodexSyncWorker(ORIGIN,
            { directory: path, reader, fetch: send });
        expect(result).toMatchObject({ status: 'complete', verified: true,
            uploadAcknowledged: false, observedAt: AT });
        expect(send.mock.calls.map(([, init]) => init.method ?? 'GET'))
            .toEqual(['POST', 'GET']);
        expect(JSON.stringify(await saved(path))).not.toContain(PRIVATE);
    });

    it.each([401, 404])('does not retry a rejected installed-key POST: HTTP %s', async status => {
        const path = await directory();
        const reader = vi.fn(async () => reading);
        const old = { ...reading, observedAt: new Date(NOW - 3_600_000).toISOString() };
        const send = requests([new Response(PRIVATE + TOKEN, { status }), published(old)]);
        const error = await runCodexSyncWorker(ORIGIN,
            { directory: path, reader, fetch: send }).catch(value => value);
        expect(error.message).not.toContain(PRIVATE);
        expect(error.message).not.toContain(TOKEN);
        expect(send.mock.calls.map(([, init]) => init.method ?? 'GET'))
            .toEqual(['POST', 'GET']);
        expect(await saved(path)).toMatchObject({ status: 'uncertain',
            uploadAcknowledged: false, observedAt: AT });
        expect(verifyWorkerOrigin).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
    });

    it('rejects an old wrapped snapshot envelope instead of confirming publication', async () => {
        const path = await directory();
        const reader = vi.fn(async () => reading);
        const oldEnvelope = { snapshot: await published().json() };
        const send = requests([Response.json({ saved: true }), Response.json(oldEnvelope)]);
        await expect(runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send }))
            .rejects.toThrow('not verified');
        expect(await saved(path)).toMatchObject({ status: 'uncertain',
            uploadAcknowledged: true, observedAt: AT });
        expect(send.mock.calls.map(([, init]) => init.method ?? 'GET'))
            .toEqual(['POST', 'GET']);
    });

    it.each(['observation', 'metric', 'unavailable', 'network', 'invalid JSON'])(
        'retains an uncertain receipt after %s readback without another POST', async kind => {
            const path = await directory();
            const reader = vi.fn(async () => reading);
            const readback = kind === 'observation'
                ? published({ ...reading, observedAt: new Date(NOW - 1000).toISOString() })
                : kind === 'metric' ? published({ ...reading,
                    summary: { ...summary, lifetimeTokens: 42 } })
                : kind === 'unavailable' ? Response.json({ aiUsage: {} })
                : kind === 'network' ? new Error(PRIVATE + TOKEN)
                : new Response(PRIVATE + TOKEN,
                    { headers: { 'Content-Type': 'application/json' } });
            const send = requests([Response.json({ saved: true }), readback]);
            const error = await runCodexSyncWorker(ORIGIN,
                { directory: path, reader, fetch: send }).catch(value => value);
            expect(error).toBeInstanceOf(Error);
            expect(error.message).not.toContain(PRIVATE);
            expect(error.message).not.toContain(TOKEN);
            const receipt = await saved(path);
            expect(receipt).toMatchObject({ ...reading, status: 'uncertain',
                uploadAcknowledged: true });
            expect(receipt.verified).not.toBe(true);
            expect((await stat(join(path, RECEIPT_FILE))).mode & 0o777).toBe(0o600);
            expect(send.mock.calls.map(([, init]) => init.method ?? 'GET'))
                .toEqual(['POST', 'GET']);
            expect(JSON.stringify(receipt)).not.toMatch(PRIVATE);
        },
    );

    it.each(['pending', 'uncertain'])(
        'reconciles a previous %s attempt before reading and never replays it', async status => {
            const path = await directory();
            const previous = { status, observedAt: new Date(NOW - 3_600_000).toISOString(),
                summary: { ...summary, lifetimeTokens: summary.lifetimeTokens - 100 } };
            await writeFile(join(path, RECEIPT_FILE), JSON.stringify(previous), { mode: 0o600 });
            const events = [];
            const reader = vi.fn(async () => {
                events.push('read');
                expect(await saved(path)).toMatchObject({ ...previous,
                    status: 'reconciled', previousPublished: true });
                return reading;
            });
            const send = requests([published(previous), Response.json({ saved: true }),
                published()], events);
            await runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send });
            expect(events).toEqual(['GET', 'read', 'POST', 'GET']);
            const posts = send.mock.calls.filter(([, init]) => init.method === 'POST');
            expect(posts).toHaveLength(1);
            expect(JSON.parse(posts[0][1].body)).toEqual(reading);
            expect(JSON.parse(posts[0][1].body).observedAt).not.toBe(previous.observedAt);
            expect(await saved(path)).toMatchObject({ ...reading, status: 'complete' });
        },
    );

    it('preserves an unresolved previous attempt if reconciliation cannot read online state', async () => {
        const path = await directory();
        const previous = { ...reading, status: 'uncertain' };
        await writeFile(join(path, RECEIPT_FILE), JSON.stringify(previous), { mode: 0o600 });
        const reader = vi.fn(async () => reading);
        const send = requests([new Error(PRIVATE + TOKEN)]);
        await expect(runCodexSyncWorker(ORIGIN, { directory: path, reader, fetch: send }))
            .rejects.toThrow('readback failed');
        expect(reader).not.toHaveBeenCalled();
        expect(send.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['GET']);
        expect(await saved(path)).toEqual(previous);
    });
});
