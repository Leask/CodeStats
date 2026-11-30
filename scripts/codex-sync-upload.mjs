import { setTimeout as delay } from 'node:timers/promises';

export class SyncUploadError extends Error {}

/** New Worker secrets can take a few seconds to reach the request's edge. */
export async function uploadObservation(target, token, reading, options = {}) {
    const send = options.fetch ?? fetch;
    const wait = options.wait ?? delay;
    const body = JSON.stringify(reading);
    const attempts = options.retryRejected === false ? 1 : 6;
    for (let attempt = 0; attempt < attempts; attempt++) {
        let response;
        try {
            response = await send(target, {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + token,
                    'Content-Type': 'application/json' },
                body, redirect: 'manual', signal: AbortSignal.timeout(30_000),
            });
        } catch {
            throw new SyncUploadError('CodeStats could not be reached for the usage sync.');
        }
        await response.body?.cancel();
        if (response.ok) return;
        // These responses are emitted before any aggregate is saved. An
        // uncertain network/5xx result must never trigger another write.
        if ([401, 404].includes(response.status) && attempt < attempts - 1) {
            await wait(1000 * 2 ** attempt);
            continue;
        }
        throw new SyncUploadError('CodeStats rejected the usage sync (HTTP '
            + response.status + ').');
    }
}
