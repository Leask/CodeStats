import { OPENROUTER_MAX_DAYS, summarizeOpenRouterUsage } from './ai-usage';
import type { AIUsageData } from './ai-usage';
import { UpstreamError } from './errors';

const DAY_MS = 86_400_000;
const MAX_OBSERVATION_AGE_MS = 15 * 60_000;
const OPENROUTER_FIELDS = [
    'observedAt', 'since', 'until', 'totalTokens', 'totalPrompts', 'longestStreakDays',
] as const;

function timestamp(value: unknown): number {
    const date = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(date) && new Date(date).toISOString() === value
        ? date : NaN;
}

function count(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Accept only the numeric summary and its bounded date window. */
export function normalizeOpenRouterUsage(
    value: unknown, now = Date.now(),
): { data: AIUsageData; observedAt: string } {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).length !== OPENROUTER_FIELDS.length
        || !OPENROUTER_FIELDS.every(field => Object.hasOwn(value, field))) {
        throw new UpstreamError('OpenRouter import requires exactly the aggregate fields.');
    }
    const payload = value as Record<typeof OPENROUTER_FIELDS[number], unknown>;
    const observed = timestamp(payload.observedAt);
    const since = timestamp(payload.since);
    const until = timestamp(payload.until);
    const days = (until - since) / DAY_MS;
    const latestCompleteDay = Math.floor(observed / DAY_MS) * DAY_MS;
    if (!Number.isFinite(observed) || observed > now + 60_000
        || observed < now - MAX_OBSERVATION_AGE_MS) {
        throw new UpstreamError('OpenRouter observation time is outside the import window.');
    }
    if (!Number.isFinite(since) || since < Date.UTC(2000, 0, 1)
        || since % DAY_MS !== 0 || until % DAY_MS !== 0
        || until > latestCompleteDay || until < latestCompleteDay - DAY_MS
        || days < 1 || days > OPENROUTER_MAX_DAYS) {
        throw new UpstreamError('OpenRouter reporting period must use completed UTC days.');
    }
    const { totalTokens, totalPrompts, longestStreakDays } = payload;
    if (!count(totalTokens) || !count(totalPrompts) || !count(longestStreakDays)
        || longestStreakDays > days || longestStreakDays > totalTokens
        || (totalTokens > 0 && longestStreakDays === 0)) {
        throw new UpstreamError('OpenRouter aggregate counts are invalid.');
    }
    const sinceDate = new Date(since).toISOString();
    return {
        data: summarizeOpenRouterUsage({
            since: sinceDate, until: new Date(until).toISOString(),
            period: days === OPENROUTER_MAX_DAYS ? `Last ${days} days`
                : `Since ${sinceDate.slice(0, 10)}`,
        }, totalTokens, totalPrompts, longestStreakDays),
        observedAt: new Date(observed).toISOString(),
    };
}
