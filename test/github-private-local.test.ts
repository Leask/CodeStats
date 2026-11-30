import { describe, expect, it } from 'vitest';
import { fetchPrivateGitHubMetadata } from '../src/github-private-local';
import type { Fetcher } from '../src/types';

const token = 'github_pat_fake_test_credential_123456';
const options = { username: 'Leask', resourceOwner: 'Leask', token };
const owner = { id: 10, login: 'Leask' };

function repo(id: number) {
    return {
        id, name: `secret-project-${id}`, full_name: `Leask/secret-project-${id}`,
        owner, private: true, visibility: 'private', fork: false,
        stargazers_count: 2, forks_count: 1, description: 'confidential project',
    };
}

function responses(...queue: Response[]) {
    const seen: Array<{ url: URL; init: RequestInit | undefined }> = [];
    const fetcher = (async (input, init) => {
        seen.push({ url: new URL(String(input)), init });
        const item = queue.shift();
        if (!item) throw new Error('Unexpected request');
        return item;
    }) as Fetcher;
    return { fetcher, seen };
}

function nextPage(endpoint = 'https://api.github.com/user/10/repos', page = 2) {
    const link = endpoint + '?visibility=private'
        + '&affiliation=owner%2Ccollaborator%2Corganization_member'
        + `&sort=full_name&direction=asc&per_page=100&page=${page}`;
    return { headers: { Link: `<${link}>; rel="next"` } };
}

describe('local fine-grained private GitHub metadata', () => {
    it('paginates safely and returns only aggregate metadata', async () => {
        const { fetcher, seen } = responses(
            Response.json(owner),
            Response.json([repo(1), { ...repo(2), fork: true, forks_count: 99 }],
                nextPage()),
            Response.json({ TypeScript: 50, Python: 20 }),
            Response.json({ 'C++': 12 }),
            Response.json([{ ...repo(3), visibility: 'internal' }]),
            Response.json({ TypeScript: 30 }),
        );
        const stats = await fetchPrivateGitHubMetadata(options, fetcher);
        expect(stats).toMatchObject({
            username: 'Leask', privateRepositories: 3, internalRepositories: 1,
            analyzedForks: 1, totalBytes: 112, stars: 6, forks: 2,
            languages: [
                { name: 'TypeScript', bytes: 80 }, { name: 'Python', bytes: 20 },
                { name: 'C++', bytes: 12 },
            ],
        });
        expect(Object.keys(stats).sort()).toEqual([
            'username', 'includeForks', 'privateRepositories', 'internalRepositories',
            'analyzedForks', 'totalBytes', 'stars', 'forks', 'languages',
            'repositoryLanguageCounts',
        ].sort());
        expect(stats.repositoryLanguageCounts).toEqual([
            { languages: ['C++'], repositories: 1 },
            { languages: ['Python', 'TypeScript'], repositories: 1 },
            { languages: ['TypeScript'], repositories: 1 },
        ]);
        expect(JSON.stringify(stats)).not.toMatch(/secret-project|confidential|github_pat_/);
        expect(seen.map(request => request.url.pathname)).toEqual([
            '/user', '/user/repos', '/repos/Leask/secret-project-1/languages',
            '/repos/Leask/secret-project-2/languages', '/user/repos',
            '/repos/Leask/secret-project-3/languages',
        ]);
        expect(seen[4].url.searchParams.get('page')).toBe('2');
        expect(seen.every(({ url, init }) => url.origin === 'https://api.github.com'
            && init?.redirect === 'manual'
            && new Headers(init.headers).get('authorization') === `Bearer ${token}`))
            .toBe(true);
    });

    it('excludes fork repositories when requested and omits contributions', async () => {
        const { fetcher, seen } = responses(
            Response.json(owner), Response.json([{ ...repo(1), fork: true }]),
        );
        const stats = await fetchPrivateGitHubMetadata({ ...options, includeForks: false },
            fetcher);
        expect(stats).toMatchObject({ privateRepositories: 0, totalBytes: 0,
            repositoryLanguageCounts: [] });
        expect(stats).not.toHaveProperty('commits');
        expect(stats).not.toHaveProperty('pullRequests');
        expect(seen).toHaveLength(2);
    });

    it.each([
        'https://api.github.com/user/11/repos',
        'https://example.com/user/repos',
    ])('rejects an untrusted repository Link without visiting it', async endpoint => {
        const { fetcher, seen } = responses(
            Response.json(owner), Response.json([repo(1)], nextPage(endpoint)),
            Response.json({ TypeScript: 10 }),
        );
        await expect(fetchPrivateGitHubMetadata(options, fetcher))
            .rejects.toThrow('pagination is invalid');
        expect(seen).toHaveLength(3);
        expect(seen.every(request => request.url.origin === 'https://api.github.com'))
            .toBe(true);
    });

    it.each([
        { ...repo(1), private: false, visibility: 'public' },
        { ...repo(1), full_name: 'Someone/project',
            owner: { id: 20, login: 'Someone' } },
        { ...repo(1), name: '..', full_name: 'Leask/..' },
    ])('rejects an unexpected repository scope before reading language stats', async item => {
        const { fetcher, seen } = responses(Response.json(owner), Response.json([item]));
        await expect(fetchPrivateGitHubMetadata(options, fetcher))
            .rejects.toThrow('repository scope changed');
        expect(seen).toHaveLength(2);
    });

    it('rejects classic credentials and unexpected viewer identity', async () => {
        const { fetcher, seen } = responses(Response.json({ id: 11, login: 'Someone' }));
        await expect(fetchPrivateGitHubMetadata({ ...options, token: 'ghp_classic' },
            fetcher)).rejects.toThrow('fine-grained PAT');
        expect(seen).toHaveLength(0);
        await expect(fetchPrivateGitHubMetadata(options, fetcher))
            .rejects.toThrow('account does not match');
        expect(seen).toHaveLength(1);
    });

    it('redacts error bodies and discards incomplete samples', async () => {
        const { fetcher } = responses(
            Response.json(owner), Response.json([repo(1)]),
            new Response('secret-project or private body', { status: 403 }),
        );
        await expect(fetchPrivateGitHubMetadata(options, fetcher))
            .rejects.toThrow(/^GitHub private metadata returned HTTP 403\.$/);
    });
});
