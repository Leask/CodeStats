import { UpstreamError } from './errors';
import { count, object, text } from './github-api';
import type { Fetcher, RepositoryLanguageCount } from './types';

const ORIGIN = 'https://api.github.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

export interface GitHubPrivateMetadata {
    username: string;
    includeForks: boolean;
    /** All selected non-public repositories, including any internal ones. */
    privateRepositories: number;
    internalRepositories: number;
    analyzedForks: number;
    stars: number;
    forks: number;
    languages: Array<{ name: string; bytes: number; color: string }>;
    repositoryLanguageCounts: RepositoryLanguageCount[];
    totalBytes: number;
}

interface PrivateMetadataOptions {
    username: string;
    resourceOwner: string;
    token: string;
    includeForks?: boolean;
}

function metadataClient(token: string, fetcher: Fetcher) {
    const run = AbortSignal.timeout(150_000);
    return async (path: string) => {
        const url = new URL(path, ORIGIN);
        if (url.origin !== ORIGIN || url.username || url.password || url.hash) {
            throw new UpstreamError('GitHub private metadata origin is invalid.');
        }
        let response: Response;
        try {
            response = await fetcher(url.toString(), {
                redirect: 'manual',
                signal: AbortSignal.any([run, AbortSignal.timeout(10_000)]),
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: `Bearer ${token}`,
                    'User-Agent': 'CodeStats private metadata collector',
                },
            });
        } catch {
            throw new UpstreamError('GitHub private metadata request failed or timed out.');
        }
        if (!response.ok || response.headers.has('x-github-sso')) {
            await response.body?.cancel();
            throw new UpstreamError(response.headers.has('x-github-sso')
                ? 'GitHub SSO authorization is incomplete.'
                : `GitHub private metadata returned HTTP ${response.status}.`);
        }
        const reader = response.body?.getReader();
        if (!reader || Number(response.headers.get('content-length'))
            > MAX_RESPONSE_BYTES) {
            await reader?.cancel();
            throw new UpstreamError('GitHub private metadata response is incomplete or too large.');
        }
        try {
            const decoder = new TextDecoder();
            let body = '';
            let bytes = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.length;
                if (bytes > MAX_RESPONSE_BYTES) {
                    await reader.cancel();
                    throw new Error();
                }
                body += decoder.decode(value, { stream: true });
            }
            return { value: JSON.parse(body + decoder.decode()) as unknown,
                headers: response.headers };
        } catch {
            throw new UpstreamError('GitHub private metadata response is invalid or too large.');
        }
    };
}

function listPath(page: number): string {
    const query = new URLSearchParams({
        visibility: 'private', affiliation: 'owner,collaborator,organization_member',
        sort: 'full_name', direction: 'asc', per_page: String(PAGE_SIZE), page: String(page),
    });
    return `/user/repos?${query}`;
}

/** Validate a next-page signal without forwarding credentials to a Link URL. */
function hasNext(headers: Headers, viewerId: number, page: number): boolean {
    const link = headers.get('link');
    if (!link) return false;
    const links = link.matchAll(/<([^<>]+)>;\s*rel="next"/g);
    const next = [...links];
    if (!next.length) {
        if (link.includes('rel="next"')) {
            throw new UpstreamError('GitHub private metadata pagination is invalid.');
        }
        return false;
    }
    const expected = new URL(listPath(page + 1), ORIGIN);
    let url: URL;
    try {
        url = new URL(next[0][1], ORIGIN);
    } catch {
        throw new UpstreamError('GitHub private metadata pagination is invalid.');
    }
    if (next.length !== 1 || url.origin !== ORIGIN
        || url.username || url.password || url.hash
        || !['/user/repos', `/user/${viewerId}/repos`].includes(url.pathname)
        || [...url.searchParams].length !== [...expected.searchParams].length
        || [...expected.searchParams].some(([name, value]) =>
            url.searchParams.get(name) !== value)) {
        throw new UpstreamError('GitHub private metadata pagination is invalid.');
    }
    return true;
}

/**
 * Local collection with a resource-owner-bound fine-grained PAT. GitHub's
 * Metadata: Read endpoints provide repository and language totals. Personal
 * contribution fields require different coverage and are deliberately absent.
 */
export async function fetchPrivateGitHubMetadata(
    options: PrivateMetadataOptions,
    fetcher: Fetcher = fetch,
): Promise<GitHubPrivateMetadata> {
    const { username, resourceOwner, includeForks = true } = options;
    const token = options.token.trim();
    if (!LOGIN.test(username) || !LOGIN.test(resourceOwner)) {
        throw new UpstreamError('GitHub private metadata account is invalid.');
    }
    if (!/^github_pat_[a-z\d_]{24,180}$/i.test(token)) {
        throw new UpstreamError('Configure a local GitHub fine-grained PAT.');
    }
    const client = metadataClient(token, fetcher);
    const viewer = object((await client('/user')).value);
    const viewerId = count(viewer.id);
    if (!viewerId || text(viewer.login).toLowerCase() !== username.toLowerCase()) {
        throw new UpstreamError('GitHub private metadata account does not match.');
    }
    const result: GitHubPrivateMetadata = {
        username, includeForks, privateRepositories: 0, internalRepositories: 0, analyzedForks: 0,
        stars: 0, forks: 0, languages: [], repositoryLanguageCounts: [], totalBytes: 0,
    };
    const identities = new Set<number>();
    const languages = new Map<string, number>();
    const groups = new Map<string, RepositoryLanguageCount>();
    for (let page = 1; ; page++) {
        const listed = await client(listPath(page));
        const repos = listed.value;
        if (!Array.isArray(repos) || repos.length > PAGE_SIZE
            || (!repos.length && page > 1)) {
            throw new UpstreamError('GitHub private metadata repository list is incomplete.');
        }
        for (const entry of repos) {
            const repo = object(entry);
            const id = count(repo.id);
            const name = text(repo.name);
            const owner = object(repo.owner);
            const ownerLogin = text(owner.login);
            const internal = repo.visibility === 'internal';
            const privateVisibility = repo.visibility === undefined
                || repo.visibility === 'private';
            if (!id || identities.has(id) || !/^[\w.-]{1,100}$/.test(name)
                || name === '.' || name === '..' || typeof repo.fork !== 'boolean'
                || ownerLogin.toLowerCase() !== resourceOwner.toLowerCase()
                || text(repo.full_name).toLowerCase() !== `${ownerLogin}/${name}`.toLowerCase()
                || (!internal && (repo.private !== true || !privateVisibility))) {
                throw new UpstreamError('GitHub private metadata repository scope changed.');
            }
            identities.add(id);
            if (!includeForks && repo.fork) continue;
            result.privateRepositories++;
            result.internalRepositories += Number(internal);
            result.analyzedForks += Number(repo.fork);
            if (count(owner.id) === viewerId) {
                result.stars = count(result.stars + count(repo.stargazers_count));
            }
            if (!repo.fork) result.forks = count(result.forks + count(repo.forks_count));
            const stats = object((await client(
                `/repos/${encodeURIComponent(ownerLogin)}/${encodeURIComponent(name)}/languages`,
            )).value);
            const used: string[] = [];
            for (const [language, bytes] of Object.entries(stats)) {
                if (!/^[\p{L}\p{N} +#._&'()/!-]{1,80}$/u.test(language)) {
                    throw new UpstreamError('GitHub private metadata includes an invalid language.');
                }
                const size = count(bytes);
                if (size === 0) continue;
                used.push(language);
                languages.set(language, count((languages.get(language) ?? 0) + size));
                result.totalBytes = count(result.totalBytes + size);
            }
            used.sort();
            const signature = JSON.stringify(used);
            const previous = groups.get(signature);
            groups.set(signature, {
                languages: used, repositories: count((previous?.repositories ?? 0) + 1),
            });
        }
        if (!hasNext(listed.headers, viewerId, page)) break;
        if (page >= MAX_PAGES || !repos.length) {
            throw new UpstreamError('GitHub private metadata repository limit reached.');
        }
    }
    result.languages = Array.from(languages, ([name, bytes]) => ({
        name, bytes, color: '#8b949e',
    })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    result.repositoryLanguageCounts = Array.from(groups.entries())
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([, group]) => group);
    return result;
}
