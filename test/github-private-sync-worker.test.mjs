import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runGitHubPrivateSync } from '../scripts/github-private-sync-worker.mjs';

const config = {
    origin: 'https://codestats.example',
    token: 'github_pat_fixture_0123456789abcdefghijklmn',
    syncToken: 'd'.repeat(64),
    username: 'Leask',
    resourceOwner: 'Leask',
};

describe('local GitHub private publisher', () => {
    it('sends the PAT only to GitHub and uploads aggregate bytes once', async () => {
        const calls = [];
        let upload;
        const seenAt = new Date(0).toISOString();
        const fetcher = async (input, init) => {
            const url = new URL(input);
            const headers = new Headers(init.headers);
            calls.push([url, init.method, headers]);
            if (url.origin === 'https://api.github.com') {
                expect(headers.get('authorization')).toBe('Bearer ' + config.token);
                if (url.pathname === '/user') return Response.json({ login: 'Leask', id: 1 });
                if (url.pathname === '/user/repos') return Response.json([{
                    id: 21, name: 'private-source', full_name: 'Leask/private-source',
                    owner: { login: 'Leask', id: 1 }, private: true, fork: false,
                    stargazers_count: 4, forks_count: 2,
                }]);
                if (url.pathname.endsWith('/languages')) return Response.json({ TypeScript: 20 });
            }
            expect(url.origin).toBe(config.origin);
            expect(headers.has('authorization')).toBe(false);
            if (url.pathname === '/api/usage/github-private') {
                expect(headers.get('X-CodeStats-Signature')).toBe('sha256='
                    + createHmac('sha256', config.syncToken)
                        .update('codestats-github-private-v1\n').update(init.body).digest('hex'));
                expect(init.body).not.toMatch(/private-source|github_pat_|syncToken/);
                upload = JSON.parse(init.body);
                throw new Error('connection reset after request may have saved');
            }
            expect(url.pathname).toBe('/api/stats');
            expect(upload).toMatchObject({ privateRepositories: 1, stars: 4, forks: 2,
                totalBytes: 20 });
            return Response.json({ github: { data: {
                privateMetadataObservedAt: upload.observedAt, privateRepositories: 1,
                username: 'Leask', visibility: 'all',
            } } });
        };
        expect(await runGitHubPrivateSync(config, { fetch: fetcher, clock: () => 0 }))
            .toEqual({ observedAt: seenAt, verified: true });
        expect(calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
    });

    it('rejects noncanonical destinations before fetching the token-scoped data', async () => {
        const unexpected = async () => { throw new Error('Unexpected fetch'); };
        await expect(runGitHubPrivateSync({ ...config, origin: 'https://codestats.example/subpath' },
            { fetch: unexpected })).rejects.toThrow('Invalid origin');
    });
});
