import type { Storage } from './cache';
import { UpstreamError } from './errors';
import { count, object } from './github-api';
import type { GitHubPrivateMetadata } from './github-private-local';
import type { GitHubData, RepositoryLanguageCount, Settings, StatsSnapshot } from './types';
import { importSignedUsageRequest } from './usage-import';

export const GITHUB_PRIVATE_IMPORT_PATH = '/api/usage/github-private';
export const GITHUB_PRIVATE_MAX_BODY = 128 * 1024;
export const GITHUB_PRIVATE_SIGNATURE_PREFIX = 'codestats-github-private-v1\n';

const KEY = 'github:private:import:v1';
const MAX_REPOSITORIES = 1000;
const MAX_LANGUAGES = 1000;
const MAX_AGE = 15 * 60_000;
const LANGUAGE = /^[\p{L}\p{N} +#._&'()/!-]{1,80}$/u;
const FIELDS = ['observedAt', 'username', 'includeForks', 'privateRepositories',
    'internalRepositories', 'analyzedForks', 'stars', 'forks', 'languages',
    'repositoryLanguageCounts', 'totalBytes'];

interface SavedPrivateMetadata {
    observedAt: string;
    data: GitHubPrivateMetadata;
}

function fields(value: unknown, expected: string[]) {
    const data = object(value);
    if (Object.keys(data).length !== expected.length
        || expected.some(key => !Object.hasOwn(data, key))) {
        throw new UpstreamError('GitHub private import requires only aggregate fields.');
    }
    return data;
}

/** No repository IDs, owners, contents or credential fields are accepted. */
export function normalizeGitHubPrivateMetadata(payload: unknown, username: string,
    now = Date.now()): SavedPrivateMetadata {
    const value = fields(payload, FIELDS);
    if (!username || typeof value.username !== 'string'
        || value.username.toLowerCase() !== username.toLowerCase()
        || typeof value.includeForks !== 'boolean') {
        throw new UpstreamError('GitHub private import account or fork filter is invalid.');
    }
    const observed = typeof value.observedAt === 'string' ? Date.parse(value.observedAt) : NaN;
    if (!Number.isFinite(observed) || new Date(observed).toISOString() !== value.observedAt
        || observed < now - MAX_AGE || observed > now + 60_000) {
        throw new UpstreamError('GitHub private observation time is outside the import window.');
    }
    const privateRepositories = count(value.privateRepositories);
    const internalRepositories = count(value.internalRepositories);
    const analyzedForks = count(value.analyzedForks);
    const totalBytes = count(value.totalBytes);
    const stars = count(value.stars);
    const forks = count(value.forks);
    if (privateRepositories > MAX_REPOSITORIES || internalRepositories > privateRepositories
        || analyzedForks > privateRepositories || (!value.includeForks && analyzedForks)
        || (!privateRepositories && (totalBytes || stars || forks))
        || !Array.isArray(value.languages) || value.languages.length > MAX_LANGUAGES
        || !Array.isArray(value.repositoryLanguageCounts)
        || value.repositoryLanguageCounts.length > privateRepositories) {
        throw new UpstreamError('GitHub private metadata totals are invalid.');
    }
    const names = new Set<string>();
    let bytesRead = 0;
    const languages = value.languages.map(entry => {
        const { name, bytes, color } = fields(entry, ['name', 'bytes', 'color']);
        const size = count(bytes);
        if (typeof name !== 'string' || !LANGUAGE.test(name) || names.has(name)
            || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)
            || !size) {
            throw new UpstreamError('GitHub private language totals are invalid.');
        }
        names.add(name);
        bytesRead = count(bytesRead + size);
        return { name, bytes: size, color };
    });
    const groups = new Set<string>();
    const referenced = new Set<string>();
    let repositoriesRead = 0;
    const repositoryLanguageCounts = value.repositoryLanguageCounts.map(entry => {
        const group = fields(entry, ['languages', 'repositories']);
        if (!Array.isArray(group.languages) || group.languages.length > names.size
            || !group.languages.every((name): name is string =>
                typeof name === 'string' && names.has(name))
            || new Set(group.languages).size !== group.languages.length) {
            throw new UpstreamError('GitHub private repository language totals are invalid.');
        }
        const languages = [...group.languages].sort() as string[];
        const key = JSON.stringify(languages);
        const repositories = count(group.repositories);
        if (groups.has(key) || repositories === 0) {
            throw new UpstreamError('GitHub private repository language totals are invalid.');
        }
        groups.add(key);
        repositoriesRead = count(repositoriesRead + repositories);
        for (const name of languages) referenced.add(name);
        return { languages, repositories };
    });
    if (repositoriesRead !== privateRepositories || bytesRead !== totalBytes
        || referenced.size !== names.size) {
        throw new UpstreamError('GitHub private metadata aggregate is incomplete.');
    }
    return {
        data: { username, includeForks: value.includeForks, privateRepositories,
            internalRepositories, analyzedForks, totalBytes, stars, forks,
            languages, repositoryLanguageCounts },
        observedAt: new Date(observed).toISOString(),
    };
}

function combinedGroups(first: RepositoryLanguageCount[],
    second: RepositoryLanguageCount[]): RepositoryLanguageCount[] {
    const totals = new Map<string, RepositoryLanguageCount>();
    for (const entry of [...first, ...second]) {
        const languages = [...entry.languages].sort();
        const key = JSON.stringify(languages);
        totals.set(key, { languages,
            repositories: count((totals.get(key)?.repositories ?? 0) + entry.repositories) });
    }
    return [...totals.values()];
}

function combinePrivateMetadata(base: GitHubData, imported: SavedPrivateMetadata): GitHubData {
    const added = imported.data;
    const combined: GitHubData = {
        ...base,
        visibility: 'all',
        privateRepositories: added.privateRepositories,
        privateMetadataObservedAt: imported.observedAt,
        ...(base.publicRepositories === undefined ? {} : {
            repositories: count(base.publicRepositories + added.privateRepositories),
        }),
        ...(base.stars === undefined ? {} : { stars: count(base.stars + added.stars) }),
        ...(base.forks === undefined ? {} : { forks: count(base.forks + added.forks) }),
        analyzedForks: count((base.analyzedForks ?? 0) + added.analyzedForks),
        scope: base.scope + ' Private repository totals include the configured local PAT scope. '
            + 'Personal activity, PRs, and issues are public only.',
    };
    if (base.totalBytes === undefined || !base.repositoryLanguageCounts
        || base.languageCoverage === 'unavailable') {
        return combined;
    }
    const languages = new Map(base.languages.map(item => [item.name, item]));
    for (const item of added.languages) {
        const current = languages.get(item.name);
        languages.set(item.name, { ...item, color: current?.color ?? item.color,
            bytes: count((current?.bytes ?? 0) + item.bytes) });
    }
    return {
        ...combined,
        languages: [...languages.values()].sort((a, b) =>
            b.bytes - a.bytes || a.name.localeCompare(b.name)),
        repositoryLanguageCounts: combinedGroups(base.repositoryLanguageCounts,
            added.repositoryLanguageCounts),
        analyzedRepositories: count(base.analyzedRepositories + added.privateRepositories),
        totalBytes: count(base.totalBytes + added.totalBytes),
    };
}

/** The configured profile has a single serial writer. Public profiles never use this store. */
export class GitHubPrivateStore {
    private write = Promise.resolve();

    constructor(private readonly storage: Storage, private readonly username: string,
        private readonly freshSeconds: string, private readonly clock = Date.now) {}

    save(payload: unknown): Promise<void> {
        const observation = normalizeGitHubPrivateMetadata(payload, this.username, this.clock());
        const operation = this.write.then(async () => {
            const previous = await this.storage.get<SavedPrivateMetadata>(KEY);
            if (previous && Date.parse(previous.observedAt) >= Date.parse(observation.observedAt)) {
                throw new UpstreamError('GitHub private observation is not newer than the saved snapshot.');
            }
            await this.storage.put(KEY, observation);
        });
        this.write = operation.catch(() => undefined);
        return operation;
    }

    async merge(snapshot: StatsSnapshot): Promise<StatsSnapshot> {
        const base = snapshot.github.data;
        if (!base || base.visibility !== 'public'
            || base.username.toLowerCase() !== this.username.toLowerCase()) return snapshot;
        try {
            const saved = await this.storage.get<SavedPrivateMetadata>(KEY);
            if (!saved || saved.data.username.toLowerCase() !== base.username.toLowerCase()
                || saved.data.includeForks !== (base.includeForks ?? true)) return snapshot;
            const ttl = this.freshSeconds.trim() && Number.isFinite(Number(this.freshSeconds))
                ? Math.max(60, Number(this.freshSeconds)) : 21_600;
            const status = this.clock() - Date.parse(saved.observedAt) > ttl * 1000
                ? 'stale' : snapshot.github.status;
            return { ...snapshot, github: { ...snapshot.github, status,
                data: combinePrivateMetadata(base, saved) } };
        } catch {
            return snapshot;
        }
    }
}

export function importGitHubPrivateRequest(
    request: Request, env: Settings, save: (payload: unknown) => Promise<void>,
): Promise<Response> {
    const secret = env.GITHUB_USERNAME.trim() ? env.GITHUB_PRIVATE_SYNC_TOKEN?.trim() : undefined;
    return importSignedUsageRequest(request, 'GitHub private', secret,
        GITHUB_PRIVATE_SIGNATURE_PREFIX, save, !!secret && (
            !/^[0-9a-f]{64}$/i.test(secret) || secret === env.GITHUB_TOKEN?.trim()
            || secret === env.CODEX_SYNC_TOKEN?.trim()
            || secret === env.OPENROUTER_SYNC_TOKEN?.trim()
        ), GITHUB_PRIVATE_MAX_BODY);
}
