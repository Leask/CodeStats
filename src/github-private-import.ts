import type { Storage } from './cache';
import { UpstreamError } from './errors';
import { count, object } from './github-api';
import type { GitHubPrivateMetadata } from './github-private-local';
import type {
    GitHubActivityData, GitHubData, RepositoryLanguageCount, Settings, SourceSnapshot,
    StatsSnapshot,
} from './types';
import { importSignedUsageRequest } from './usage-import';

export const GITHUB_PRIVATE_IMPORT_PATH = '/api/usage/github-private';
export const GITHUB_PRIVATE_MAX_BODY = 256 * 1024;
export const GITHUB_PRIVATE_SIGNATURE_PREFIX = 'codestats-github-private-v1\n';

const KEY = 'github:private:import:v1';
const SNAPSHOT_KEY = 'github:aggregate:import:v2';
const MAX_REPOSITORIES = 1000;
const MAX_LANGUAGES = 1000;
const MAX_AGE = 15 * 60_000;
const LANGUAGE = /^[\p{L}\p{N} +#._&'()/!-]{1,80}$/u;
const FIELDS = ['observedAt', 'username', 'includeForks', 'privateRepositories',
    'internalRepositories', 'analyzedForks', 'stars', 'forks', 'languages',
    'repositoryLanguageCounts', 'totalBytes'];
const REPOSITORY_COUNTS = [
    'followers', 'publicRepositories', 'privateRepositories', 'repositories',
    'analyzedRepositories', 'analyzedForks', 'stars', 'forks',
    'pullRequests', 'mergedPullRequests', 'issues', 'totalBytes',
] as const;
const ACTIVITY_COUNTS = [
    'commits', 'pullRequestsCommented', 'pullRequestsReviewed', 'issuesCommented',
    'discussionsStarted', 'discussionsAnswered', 'reviewContributions',
    'contributedRepositories', 'allTimeContributedRepositories', 'allTimeContributions',
    'organizationCount',
] as const;
const ACTIVITY_DATES = ['recentFrom', 'recentTo', 'allTimeFrom', 'allTimeTo'] as const;
const AFFILIATIONS = ['COLLABORATOR', 'ORGANIZATION_MEMBER', 'OWNER'];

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

function observationTime(value: unknown, now: number): string {
    const observed = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(observed) || new Date(observed).toISOString() !== value
        || observed < now - MAX_AGE || observed > now + 60_000) {
        throw new UpstreamError('GitHub observation time is outside the import window.');
    }
    return new Date(observed).toISOString();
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
    const observedAt = observationTime(value.observedAt, now);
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
    const { languages, repositoryLanguageCounts } = languageTotals(
        value, privateRepositories, totalBytes,
    );
    return {
        data: { username, includeForks: value.includeForks, privateRepositories,
            internalRepositories, analyzedForks, totalBytes, stars, forks,
            languages, repositoryLanguageCounts },
        observedAt,
    };
}

function languageTotals(value: Record<string, unknown>, repositoryCount: number,
    totalBytes: number) {
    if (!Array.isArray(value.languages) || value.languages.length > MAX_LANGUAGES
        || !Array.isArray(value.repositoryLanguageCounts)
        || value.repositoryLanguageCounts.length > repositoryCount) {
        throw new UpstreamError('GitHub repository language inventory is invalid.');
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
    if (repositoriesRead !== repositoryCount || bytesRead !== totalBytes
        || referenced.size !== names.size) {
        throw new UpstreamError('GitHub private metadata aggregate is incomplete.');
    }
    return { languages, repositoryLanguageCounts };
}

interface SavedGitHubSnapshot {
    observedAt: string;
    github: GitHubData;
    activity: GitHubActivityData;
}

function recordCounts<K extends string>(data: Record<string, unknown>,
    keys: readonly K[]): Record<K, number> {
    return Object.fromEntries(keys.map(key => [key, count(data[key])])) as Record<K, number>;
}

function boundedText(value: unknown, max: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > max) {
        throw new UpstreamError('GitHub aggregate text is invalid.');
    }
    return value;
}

/** Both GitHub datasets must describe the same complete local observation. */
export function normalizeGitHubSnapshot(payload: unknown, username: string,
    now = Date.now()): SavedGitHubSnapshot {
    const value = fields(payload, ['observedAt', 'github', 'activity']);
    const observedAt = observationTime(value.observedAt, now);
    const github = fields(value.github, [...REPOSITORY_COUNTS, 'collectionVersion',
        'repositoryAffiliations', 'includeForks', 'username', 'name', 'bio',
        'profileStatus', 'avatarDataUri', 'visibility', 'languages',
        'repositoryLanguageCounts', 'scope']);
    const activity = fields(value.activity, [...ACTIVITY_COUNTS, ...ACTIVITY_DATES,
        'collectionVersion', 'includesOwnRepositories', 'username', 'visibility',
        'scope', 'contributionsByYear']);
    if (!username || [github, activity].some(entry => entry.visibility !== 'all'
        || typeof entry.username !== 'string'
        || entry.username.toLowerCase() !== username.toLowerCase())) {
        throw new UpstreamError('GitHub snapshot account or visibility is invalid.');
    }
    const repoCounts = recordCounts(github, REPOSITORY_COUNTS);
    const activityCounts = recordCounts(activity, ACTIVITY_COUNTS);
    const affiliations = github.repositoryAffiliations;
    if (github.collectionVersion !== 7 || activity.collectionVersion !== 3
        || !Array.isArray(affiliations) || !affiliations.length
        || new Set(affiliations).size !== affiliations.length
        || !affiliations.every((item): item is string => AFFILIATIONS.includes(item))
        || typeof github.includeForks !== 'boolean'
        || typeof activity.includesOwnRepositories !== 'boolean'
        || repoCounts.repositories !== repoCounts.publicRepositories + repoCounts.privateRepositories
        || repoCounts.repositories !== repoCounts.analyzedRepositories
        || repoCounts.repositories > MAX_REPOSITORIES
        || repoCounts.analyzedForks > repoCounts.repositories
        || (!github.includeForks && repoCounts.analyzedForks)
        || repoCounts.mergedPullRequests > repoCounts.pullRequests) {
        throw new UpstreamError('GitHub repository snapshot is incomplete.');
    }
    const avatar = github.avatarDataUri;
    if (avatar !== null && (typeof avatar !== 'string' || avatar.length > 176_000
        || !/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z\d+/]+={0,2}$/i.test(avatar))) {
        throw new UpstreamError('GitHub avatar aggregate is invalid.');
    }
    const { languages, repositoryLanguageCounts } = languageTotals(
        github, repoCounts.repositories, repoCounts.totalBytes,
    );
    const years = new Set<number>();
    if (!Array.isArray(activity.contributionsByYear)
        || activity.contributionsByYear.length > 193) {
        throw new UpstreamError('GitHub annual activity aggregate is invalid.');
    }
    const contributionsByYear = activity.contributionsByYear.map(row => {
        const item = fields(row, ['year', 'contributions']);
        const year = count(item.year);
        if (year < 2008 || year > new Date(now).getUTCFullYear() || years.has(year)) {
            throw new UpstreamError('GitHub annual activity aggregate is invalid.');
        }
        years.add(year);
        return { year, contributions: count(item.contributions) };
    });
    const dates = Object.fromEntries(ACTIVITY_DATES.map(key => {
        const date = boundedText(activity[key], 32);
        if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(date)
            || !Number.isFinite(Date.parse(date))) {
            throw new UpstreamError('GitHub activity date is invalid.');
        }
        return [key, date];
    }));
    if (dates.recentFrom > dates.recentTo || dates.allTimeFrom > dates.allTimeTo
        || dates.recentTo !== dates.allTimeTo
        || Date.parse(dates.recentTo) > Date.parse(observedAt)
        || contributionsByYear.reduce((sum, row) => sum + row.contributions, 0)
            !== activityCounts.allTimeContributions) {
        throw new UpstreamError('GitHub activity snapshot is incomplete.');
    }
    return {
        observedAt,
        github: { ...repoCounts, username, visibility: 'all', collectionVersion: 7,
            repositoryAffiliations: affiliations, includeForks: github.includeForks,
            name: boundedText(github.name, 256),
            bio: github.bio === null ? null : boundedText(github.bio, 1024),
            profileStatus: github.profileStatus === null
                ? null : boundedText(github.profileStatus, 1024),
            avatarDataUri: avatar, languages, repositoryLanguageCounts,
            scope: boundedText(github.scope, 1024),
        },
        activity: { ...activityCounts, ...dates, username, visibility: 'all',
            collectionVersion: 3, includesOwnRepositories: activity.includesOwnRepositories,
            contributionsByYear, scope: boundedText(activity.scope, 1024),
        },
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
        const complete = Object.hasOwn(object(payload), 'github');
        const observation = complete
            ? normalizeGitHubSnapshot(payload, this.username, this.clock())
            : normalizeGitHubPrivateMetadata(payload, this.username, this.clock());
        const key = complete ? SNAPSHOT_KEY : KEY;
        const operation = this.write.then(async () => {
            if (!complete && await this.storage.get<SavedGitHubSnapshot>(SNAPSHOT_KEY)) {
                throw new UpstreamError('Only complete GitHub observations can now be published.');
            }
            const previous = await this.storage.get<SavedPrivateMetadata | SavedGitHubSnapshot>(key);
            if (previous && Date.parse(previous.observedAt) >= Date.parse(observation.observedAt)) {
                throw new UpstreamError('GitHub private observation is not newer than the saved snapshot.');
            }
            await this.storage.put(key, observation);
        });
        this.write = operation.catch(() => undefined);
        return operation;
    }

    async merge(snapshot: StatsSnapshot): Promise<StatsSnapshot> {
        if (snapshot.selectedSources && !snapshot.selectedSources.includes('github')) {
            return snapshot;
        }
        const full = await this.storage.get<SavedGitHubSnapshot>(SNAPSHOT_KEY);
        if (full) {
            const received = full.observedAt;
            const ttl = this.freshSeconds.trim() && Number.isFinite(Number(this.freshSeconds))
                ? Math.max(60, Number(this.freshSeconds)) : 21_600;
            const source = <T>(data: T): SourceSnapshot<T> => ({
                data, lastSuccessAt: received, lastAttemptAt: received,
                lastError: null, retryAt: null,
                status: this.clock() - Date.parse(received) >= ttl * 1000 ? 'stale' : 'fresh',
            });
            return { ...snapshot, github: source(full.github), githubActivity: source(full.activity) };
        }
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
