import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalSyncSettings } from './codex-sync-token.mjs';
import { CodexSyncWorkerError, runCodexSyncWorker } from './codex-sync-worker.mjs';
import { runGitHubPrivateSync } from './github-private-sync-worker.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = join(project, '.data');

async function publish(source, run) {
    try {
        const { observedAt, verified } = await run();
        console.log(JSON.stringify({ source, observedAt, verified,
            completedAt: new Date().toISOString() }));
    } catch (error) {
        console.error(JSON.stringify({ source, verified: false,
            at: new Date().toISOString(),
            error: error instanceof CodexSyncWorkerError ? error.message
                : 'Sync failed. Check the local settings and provider status.' }));
        process.exitCode = 1;
    }
}

process.umask(0o077);
const deadline = setTimeout(() => {
    console.error('Local sync exceeded its deadline.');
    process.exit(1);
}, 220_000);
deadline.unref();
try {
    const { origin, github } = await readLocalSyncSettings(directory);
    await Promise.all([
        publish('codex', () => runCodexSyncWorker(origin, { directory })),
        github === undefined ? undefined
            : publish('github', () => runGitHubPrivateSync({ ...github, origin })),
    ]);
} catch {
    console.error('A private installed local sync configuration is required.');
    process.exitCode = 1;
} finally {
    clearTimeout(deadline);
}
