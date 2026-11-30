import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCodexUsage } from '../src/codex-node.ts';
import { normalizeCodexUsage } from '../src/codex-usage.ts';
import { syncToken } from './codex-sync-token.mjs';
import { uploadObservation } from './codex-sync-upload.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_FILE = 'codex-sync-worker.json';
const MAX_READBACK_BYTES = 128 * 1024;

export class CodexSyncWorkerError extends Error {}

function originUrl(value) {
    let url;
    try { url = new URL(value); }
    catch { throw new CodexSyncWorkerError('Provide the configured HTTPS Worker origin.'); }
    if (url.protocol !== 'https:' || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) {
        throw new CodexSyncWorkerError('Provide the configured HTTPS Worker origin.');
    }
    return url;
}

async function readState(directory) {
    let handle;
    try {
        handle = await open(join(directory, STATE_FILE),
            constants.O_RDONLY | constants.O_NOFOLLOW);
        const file = await handle.stat();
        if (!file.isFile() || file.uid !== process.getuid()
            || (file.mode & 0o077) || file.size > 16_384) throw new Error();
        return JSON.parse(await handle.readFile('utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new CodexSyncWorkerError('The private sync receipt cannot be read safely.');
    } finally { await handle?.close(); }
}

async function saveState(directory, value) {
    const temporary = join(directory, STATE_FILE + '.' + randomUUID());
    let handle;
    try {
        handle = await open(temporary, 'wx', 0o600);
        await handle.writeFile(JSON.stringify(value) + '\n');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporary, join(directory, STATE_FILE));
    } finally {
        await handle?.close();
        await rm(temporary, { force: true });
    }
}

/** Public aggregate readback only: no cookies or provider credentials. */
async function readPublished(origin, fetcher) {
    const url = new URL('/api/stats?sources=codex', origin);
    let response;
    let reader;
    try {
        response = await fetcher(url, {
            redirect: 'manual', signal: AbortSignal.timeout(20_000),
            headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        });
        if (!response.ok
            || !response.headers.get('content-type')?.includes('application/json')
            || Number(response.headers.get('content-length')) > MAX_READBACK_BYTES) {
            throw new Error();
        }
        reader = response.body?.getReader();
        if (!reader) throw new Error();
        let size = 0;
        const chunks = [];
        for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > MAX_READBACK_BYTES) throw new Error();
            chunks.push(part.value);
        }
        const source = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            ?.aiUsage?.codex;
        if (!source?.data) return null;
        const data = source.data;
        return { observedAt: source.lastSuccessAt, summary: {
            lifetimeTokens: data.totalTokens,
            peakDailyTokens: data.summary?.peakDailyTokens,
            longestRunningTurnSec: data.summary?.longestRunningTurnSec,
            currentStreakDays: data.summary?.currentStreakDays,
            longestStreakDays: data.summary?.longestStreakDays,
        } };
    } catch {
        throw new CodexSyncWorkerError('Online Codex readback failed; no write was repeated.');
    } finally {
        if (reader) void reader.cancel().catch(() => undefined);
        else void response?.body?.cancel().catch(() => undefined);
    }
}

function matches(published, reading) {
    return published?.observedAt === reading.observedAt
        && Object.entries(reading.summary)
            .every(([name, value]) => published.summary[name] === value);
}

/** One read, one upload, verified publication, then exit. No bootstrap or timer. */
export async function runCodexSyncWorker(origin, options = {}) {
    const url = originUrl(origin);
    const directory = options.directory ?? join(project, '.data');
    const fetcher = options.fetch ?? fetch;
    const token = await syncToken(url.origin, {
        directory, environment: {}, bootstrap: false,
    }).catch(() => {
        throw new CodexSyncWorkerError('An owned private installed sync key for this origin is required.');
    });
    const previous = await readState(directory);
    if (previous && ['pending', 'uncertain'].includes(previous.status)) {
        // Reconcile an interrupted attempt before collecting a new observation.
        // Never replay its POST, even if the previous response was lost.
        const published = await readPublished(url.origin, fetcher);
        await saveState(directory, { ...previous, status: 'reconciled',
            previousPublished: matches(published, previous) });
    }
    let reading;
    try {
        const value = await (options.reader ?? readCodexUsage)();
        const normalized = normalizeCodexUsage(value);
        const data = normalized.data;
        reading = { observedAt: normalized.observedAt, summary: {
            lifetimeTokens: data.totalTokens,
            peakDailyTokens: data.summary.peakDailyTokens,
            longestRunningTurnSec: data.summary.longestRunningTurnSec,
            currentStreakDays: data.summary.currentStreakDays,
            longestStreakDays: data.summary.longestStreakDays,
        } };
    } catch {
        throw new CodexSyncWorkerError('Local Codex usage could not be read; no upload was attempted.');
    }
    const intent = { ...reading, status: 'pending',
        startedAt: new Date().toISOString() };
    await saveState(directory, intent);
    let uploadAcknowledged = false;
    try {
        await uploadObservation(new URL('/api/usage/codex', url), token, reading,
            { fetch: fetcher, retryRejected: false });
        uploadAcknowledged = true;
    } catch {
        // A lost response may follow a successful write. Read back before deciding.
    }
    let published;
    try { published = await readPublished(url.origin, fetcher); }
    catch (error) {
        await saveState(directory, { ...intent, status: 'uncertain', uploadAcknowledged });
        throw error;
    }
    if (!matches(published, reading)) {
        await saveState(directory, { ...intent, status: 'uncertain', uploadAcknowledged });
        throw new CodexSyncWorkerError('The uploaded observation was not verified; it will not be replayed.');
    }
    const result = { ...intent, status: 'complete', uploadAcknowledged,
        verified: true, completedAt: new Date().toISOString() };
    await saveState(directory, result);
    return result;
}
