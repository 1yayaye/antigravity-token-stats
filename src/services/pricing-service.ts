import {
  CapturedQuotaBucket,
  DetectedAccountTier,
  LiveQuotaSummary,
  QuotaPoolId,
  SubscriptionTierConfig,
  SubscriptionTierId,
} from '../domain/pricing.types';
import { AggregatedStats } from '../domain/stats.types';

export const SUBSCRIPTION_PRESETS: Record<SubscriptionTierId, SubscriptionTierConfig> = {
  free: { id: 'free', name: 'Free', monthlyFeeUsd: 0, labelKey: 'tierFree' },
  pro: { id: 'pro', name: 'Google AI Pro', monthlyFeeUsd: 19.99, labelKey: 'tierPro' },
  ultra_5x: { id: 'ultra_5x', name: 'Google AI Ultra (5x)', monthlyFeeUsd: 99.99, labelKey: 'tierUltra5x' },
  ultra_20x: { id: 'ultra_20x', name: 'Google AI Ultra (20x)', monthlyFeeUsd: 199.99, labelKey: 'tierUltra20x' },
};

export interface PoolModelTokenUsage {
  model: string;
  tokens: number;
}

export interface PoolQuotaCycleMetrics {
  pool: QuotaPoolId;
  bucket: CapturedQuotaBucket | null;
  usedFraction: number;
  remainingFraction: number;
  weeklyCostUsd: number | null;
  monthlyCostUsd: number | null;
  totalWeeklyCapUsd: number | null;
  totalMonthlyCapUsd: number | null;
  isMonthlyExtrapolated: boolean;
  activeCyclesCount: number;
  /** True when the current 7-day cycle contains unattributed legacy/gap costs excluded from this account. */
  hasUnattributedInCycle?: boolean;
  /** Per-model total tokens consumed in the current 7-day cycle, sorted descending by tokens. */
  weeklyModelTokens: PoolModelTokenUsage[];
  /** Sum of tokens across all models in the current 7-day cycle for this pool. */
  weeklyTotalTokens: number;
}

export interface QuotaCycleMetrics {
  weeklyCostUsd: number | null;
  monthlyCostUsd: number | null;
  /** Sum of 4-week costs only across pools that have a valid monthly cap estimate. */
  cappedMonthlyCostUsd: number | null;
  totalWeeklyCapUsd: number | null;
  totalMonthlyCapUsd: number | null;
  isMonthlyExtrapolated: boolean;
  activeCyclesCount: number;
  pools: Record<QuotaPoolId, PoolQuotaCycleMetrics>;
}
const WEEK_MS = 7 * 86400000;
const BUCKET_MS = 60_000;

function roundUsd(val: number): number {
  return Math.round((Math.max(0, val) + Number.EPSILON) * 100) / 100;
}

function computePoolCycleMetrics(
  stats: AggregatedStats,
  bucket: CapturedQuotaBucket | null | undefined,
  pool: QuotaPoolId,
  nowMs: number = Date.now(),
  accountKey?: string | null,
  capturedAtMs?: number | null
): PoolQuotaCycleMetrics {
  const usedFraction = bucket ? Math.min(1, Math.max(0, bucket.usedFraction)) : 0;
  const remainingFraction = bucket ? Math.min(1, Math.max(0, bucket.remainingFraction)) : 1;

  const resetIso = bucket?.resetTime;
  const parsedResetMs = resetIso ? new Date(resetIso).getTime() : NaN;
  if (!bucket || !Number.isFinite(parsedResetMs) || parsedResetMs <= nowMs) {
    return {
      pool,
      bucket: bucket ?? null,
      usedFraction,
      remainingFraction,
      weeklyCostUsd: null,
      monthlyCostUsd: null,
      totalWeeklyCapUsd: null,
      totalMonthlyCapUsd: null,
      isMonthlyExtrapolated: false,
      activeCyclesCount: 0,
      hasUnattributedInCycle: false,
      weeklyModelTokens: [],
      weeklyTotalTokens: 0,
    };
  }
  const cycleStartMs = parsedResetMs - WEEK_MS;
  // costTimeline floors timestamps to 1-minute buckets and the server may stamp resetTime
  // after request completion; align to the bucket boundary with 1m skew so cycle-opening turns count.
  const cycleBoundaryMs = Math.floor(cycleStartMs / BUCKET_MS) * BUCKET_MS - BUCKET_MS;
  // Align numerator cutoff to quota observation time so cached quota fractions are not divided into newer spend.
  const cutoffMs = (typeof capturedAtMs === 'number' && Number.isFinite(capturedAtMs) && capturedAtMs <= nowMs)
    ? capturedAtMs + BUCKET_MS
    : nowMs + BUCKET_MS;
  const timeline = stats.activity?.costTimeline || [];
  const filterByAccount = typeof accountKey === 'string' && accountKey.length > 0;

  // Cycle 0 is current; cycles 1..3 are the preceding reset-aligned weeks.
  const cycleCosts = [0, 0, 0, 0];
  const weeklyModelTokensMap = new Map<string, number>();
  let earliestPoolMs = Infinity;
  let hasUnattributedInCycle = false;

  for (const item of timeline) {
    const hasCost = item.costUsd > 0;
    const hasModelTokens = Boolean(item.modelTokens);
    if (item.pool !== pool || !Number.isFinite(item.ts) || (!hasCost && !hasModelTokens)) continue;
    if (filterByAccount) {
      if (!item.accountKey) {
        if (item.ts >= cycleBoundaryMs && item.ts <= cutoffMs) {
          hasUnattributedInCycle = true;
        }
        continue;
      }
      if (item.accountKey !== accountKey) continue;
    }
    const inCurrentCycle = item.ts >= cycleBoundaryMs && item.ts <= cutoffMs;
    if (hasCost) {
      if (item.ts < earliestPoolMs) earliestPoolMs = item.ts;
      if (inCurrentCycle) {
        cycleCosts[0] += item.costUsd;
      } else if (item.ts >= cycleBoundaryMs - WEEK_MS && item.ts < cycleBoundaryMs) {
        cycleCosts[1] += item.costUsd;
      } else if (item.ts >= cycleBoundaryMs - 2 * WEEK_MS && item.ts < cycleBoundaryMs - WEEK_MS) {
        cycleCosts[2] += item.costUsd;
      } else if (item.ts >= cycleBoundaryMs - 3 * WEEK_MS && item.ts < cycleBoundaryMs - 2 * WEEK_MS) {
        cycleCosts[3] += item.costUsd;
      }
    }
    if (inCurrentCycle && item.modelTokens) {
      for (const [model, rawTokens] of Object.entries(item.modelTokens)) {
        if (typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens > 0 && model) {
          weeklyModelTokensMap.set(model, (weeklyModelTokensMap.get(model) || 0) + rawTokens);
        }
      }
    }
  }

  // Trust the official zero-use reading when it conflicts with the local timeline.
  if (bucket.usedFraction === 0) {
    cycleCosts[0] = 0;
    weeklyModelTokensMap.clear();
  }

  const weeklyModelTokens: PoolModelTokenUsage[] = Array.from(weeklyModelTokensMap.entries())
    .map(([model, tokens]) => ({ model, tokens: Math.round(tokens) }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
  const weeklyTotalTokens = weeklyModelTokens.reduce((sum, entry) => sum + entry.tokens, 0);

  const weeklyCostUsd = roundUsd(cycleCosts[0]);

  // Estimate 100% weekly quota capacity directly from current cycle cost / usedFraction;
  // omit the cap (null) when there is no weekly usage or cost data yet.
  const totalWeeklyCapUsd = usedFraction > 0 && weeklyCostUsd > 0
    ? roundUsd(weeklyCostUsd / usedFraction)
    : null;

  // Monthly capacity is strictly 4 weekly quota capacities
  const totalMonthlyCapUsd = totalWeeklyCapUsd !== null
    ? roundUsd(totalWeeklyCapUsd * 4)
    : null;

  // The first fully covered day bounds which past reset cycles can be treated as complete.
  // When scoped to an account, use that account's own coverage start rather than device-wide history.
  const accountCoverageStart = filterByAccount
    ? (stats.accounts?.[accountKey!]?.costTimelineCoverageStartMs ?? earliestPoolMs)
    : (stats.activity?.costTimelineCoverageStartMs ?? earliestPoolMs);
  const historyStartMs = accountCoverageStart;
  const coveredPastCosts = cycleCosts.slice(1).filter((_, index) =>
    !stats.meta.hasStaleSessions && cycleStartMs - (index + 1) * WEEK_MS >= historyStartMs
  );
  const missingWeeks = 3 - coveredPastCosts.length;
  const observedPastTotal = coveredPastCosts.reduce((sum, cost) => sum + cost, 0);
  const referenceWeeklyCost = coveredPastCosts.length > 0
    ? observedPastTotal / coveredPastCosts.length
    : weeklyCostUsd;
  const monthlyCostUsd = roundUsd(weeklyCostUsd + observedPastTotal + missingWeeks * referenceWeeklyCost);
  const isMonthlyExtrapolated = missingWeeks > 0;
  const activeCyclesCount = [weeklyCostUsd, ...coveredPastCosts].filter(cost => cost > 0).length;

  return {
    pool,
    bucket,
    usedFraction,
    remainingFraction,
    weeklyCostUsd,
    monthlyCostUsd,
    totalWeeklyCapUsd,
    totalMonthlyCapUsd,
    isMonthlyExtrapolated,
    activeCyclesCount,
    hasUnattributedInCycle,
    weeklyModelTokens,
    weeklyTotalTokens,
  };
}

/**
 * Computes current weekly cycle cost, estimated 100% weekly quota capacity,
 * and 4-week monthly consumed cost & capacity across Gemini and Claude & GPT pools.
 */
export function computeQuotaCycleMetrics(
  stats: AggregatedStats,
  liveQuota: LiveQuotaSummary | null | undefined,
  nowMs: number = Date.now()
): QuotaCycleMetrics {
  const accountKey = liveQuota?.accountKey ?? null;
  const parsedCapturedMs = liveQuota?.capturedAt ? new Date(liveQuota.capturedAt).getTime() : NaN;
  const capturedAtMs = Number.isFinite(parsedCapturedMs) ? parsedCapturedMs : null;

  const pools: Record<QuotaPoolId, PoolQuotaCycleMetrics> = {
    gemini: computePoolCycleMetrics(stats, liveQuota?.weeklyGemini, 'gemini', nowMs, accountKey, capturedAtMs),
    claude: computePoolCycleMetrics(stats, liveQuota?.weeklyClaude, 'claude', nowMs, accountKey, capturedAtMs),
  };

  const validPools = (['gemini', 'claude'] as QuotaPoolId[])
    .map(pool => pools[pool])
    .filter(p => p.bucket && p.monthlyCostUsd !== null);

  if (validPools.length === 0) {
    return {
      weeklyCostUsd: pools.gemini.weeklyCostUsd,
      monthlyCostUsd: null,
      cappedMonthlyCostUsd: null,
      totalWeeklyCapUsd: pools.gemini.totalWeeklyCapUsd,
      totalMonthlyCapUsd: pools.gemini.totalMonthlyCapUsd,
      isMonthlyExtrapolated: false,
      activeCyclesCount: 0,
      pools,
    };
  }

  const monthlyCostUsd = roundUsd(validPools.reduce((sum, p) => sum + (p.monthlyCostUsd ?? 0), 0));
  const cappedPools = validPools.filter(
    (p): p is PoolQuotaCycleMetrics & { totalMonthlyCapUsd: number } => p.totalMonthlyCapUsd !== null
  );
  const totalMonthlyCapUsd = cappedPools.length > 0
    ? roundUsd(cappedPools.reduce((sum, p) => sum + p.totalMonthlyCapUsd, 0))
    : null;
  const cappedMonthlyCostUsd = cappedPools.length > 0
    ? roundUsd(cappedPools.reduce((sum, p) => sum + (p.monthlyCostUsd ?? 0), 0))
    : null;
  const isMonthlyExtrapolated = validPools.some(p => p.isMonthlyExtrapolated);
  const activeCyclesCount = Math.max(...validPools.map(p => p.activeCyclesCount));

  return {
    weeklyCostUsd: pools.gemini.weeklyCostUsd,
    monthlyCostUsd,
    cappedMonthlyCostUsd,
    totalWeeklyCapUsd: pools.gemini.totalWeeklyCapUsd,
    totalMonthlyCapUsd,
    isMonthlyExtrapolated,
    activeCyclesCount,
    pools,
  };
}

/**
 * Formats countdown to reset time (e.g., '3d 18h', '4h 12m', '<1m', or '已刷新')
 */
export function formatResetCountdown(resetTimeIso: string | null | undefined, lang: 'zh' | 'en' = 'zh'): string {
  if (!resetTimeIso) return '—';
  const target = new Date(resetTimeIso).getTime();
  if (isNaN(target)) return '—';

  const diffMs = target - Date.now();
  if (diffMs <= 0) return lang === 'zh' ? '已到期刷新' : 'Ready / Reset';

  const minsTotal = Math.floor(diffMs / 60000);
  const days = Math.floor(minsTotal / 1440);
  const hours = Math.floor((minsTotal % 1440) / 60);
  const mins = minsTotal % 60;

  if (days > 0) {
    return lang === 'zh' ? `${days}天 ${hours}小时` : `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return lang === 'zh' ? `${hours}小时 ${mins}分` : `${hours}h ${mins}m`;
  }
  if (mins > 0) {
    return lang === 'zh' ? `${mins}分钟` : `${mins}m`;
  }
  return lang === 'zh' ? '<1分钟' : '<1m';
}

function parseRawBucket(b: any): CapturedQuotaBucket | undefined {
  if (!b) return undefined;
  // A present protobuf oneof is authoritative; do not reinterpret other cases as fractions.
  let fraction: unknown;
  if (b.remaining !== undefined) {
    if (b.remaining?.case !== 'remainingFraction') return undefined;
    fraction = b.remaining.value;
  } else if (b.remainingFraction !== undefined) {
    fraction = b.remainingFraction;
  } else if (typeof b.remainingAmount === 'string' && b.remainingAmount.trim() !== '') {
    fraction = Number(b.remainingAmount);
  }
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return undefined;
  const seconds = b.resetTime?.seconds;
  const resetMs = typeof b.resetTime === 'string' ? Date.parse(b.resetTime)
    : typeof seconds === 'number' || typeof seconds === 'bigint' || (typeof seconds === 'string' && seconds.trim() !== '')
      ? Number(seconds) * 1000 : NaN;
  const resetDate = new Date(resetMs);
  const resetTimeIso = Number.isFinite(resetDate.getTime())
    ? typeof b.resetTime === 'string' ? b.resetTime : resetDate.toISOString() : null;
  return {
    displayName: b.displayName || b.bucketId || 'Weekly Limit',
    bucketId: b.bucketId || 'weekly',
    remainingFraction: fraction,
    usedFraction: Number((1 - fraction).toFixed(4)),
    resetTime: resetTimeIso,
  };
}

/**
 * Parses raw QuotaSummary response from Antigravity cloudCodeService into LiveQuotaSummary
 */
export function parseQuotaSummaryResponse(resp: any): LiveQuotaSummary | null {
  if (!resp || (!Array.isArray(resp.groups) && !Array.isArray(resp.buckets))) return null;

  let weeklyGemini: CapturedQuotaBucket | undefined;
  let weeklyClaude: CapturedQuotaBucket | undefined;

  // Some deployments put buckets both under groups[].buckets[] and directly on the
  // top level; scan both so either shape yields all weekly quota pools.
  const bucketGroups: Array<{ groupName: string; buckets: any[] }> = [];
  if (Array.isArray(resp.groups)) {
    for (const group of resp.groups) {
      bucketGroups.push({
        groupName: String(group?.displayName || '').toLowerCase(),
        buckets: Array.isArray(group?.buckets) ? group.buckets : [],
      });
    }
  }
  if (Array.isArray(resp.buckets)) {
    bucketGroups.push({ groupName: '', buckets: resp.buckets });
  }

  for (const { groupName, buckets } of bucketGroups) {
    for (const bucket of buckets) {
      if (!bucket) continue;
      const win = String(bucket.window || '').toLowerCase();
      if (win && win !== 'weekly') continue;

      const bId = String(bucket.bucketId || '').toLowerCase();
      const dName = String(bucket.displayName || '').toLowerCase();
      const isWeekly = win === 'weekly' || bId.includes('weekly') || dName.includes('weekly');
      if (!isWeekly) continue;
      if (bId.includes('argon') || dName.includes('argon') || groupName.includes('argon')) continue;
      const parsed = parseRawBucket(bucket);
      if (!parsed) continue;

      if (
        bId.includes('3p') ||
        bId.includes('claude') ||
        bId.includes('gpt') ||
        dName.includes('claude') ||
        dName.includes('gpt') ||
        groupName.includes('claude') ||
        groupName.includes('gpt')
      ) {
        weeklyClaude = parsed;
      } else if (bId.includes('gemini') || groupName.includes('gemini') || !weeklyGemini) {
        weeklyGemini = parsed;
      }
    }
  }

  if (!weeklyGemini && !weeklyClaude) return null;

  return {
    capturedAt: new Date().toISOString(),
    ...(weeklyGemini ? { weeklyGemini } : {}),
    ...(weeklyClaude ? { weeklyClaude } : {}),
    description: resp.description,
  };
}

export interface AccountTierSignals {
  tierId?: string | null;
  tierName?: string | null;
  teamsTier?: number | string | null;
  accountIdentity?: string | null;
}

/**
 * Produces a non-reversible, non-PII short tag from an account email/ID so
 * manual tier overrides can be scoped per account without persisting raw PII.
 */
export function hashAccountKey(identity: string | null | undefined): string | undefined {
  const normalized = typeof identity === 'string' ? identity.trim().toLowerCase() : '';
  if (!normalized) return undefined;
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const ULTRA_TEAMS_TIERS = new Set<number | string>([7, 8, '7', '8', 'TEAMS_ULTIMATE', 'PRO_ULTIMATE']);
const PRO_TEAMS_TIERS = new Set<number | string>([1, 2, 9, '1', '2', '9', 'TEAMS', 'PRO', 'TRIAL']);

/**
 * Maps Antigravity / cloudcode-pa account tier metadata into a local SubscriptionTierId.
 * Generic Ultra identifiers (e.g. `g1-ultra-tier`) default to `ultra_5x` with
 * `isUltraAmbiguous: true` so the UI lets users choose between 5x and 20x manually.
 */
export function resolveSubscriptionTierFromSignals(
  signals: AccountTierSignals | null | undefined
): DetectedAccountTier | null {
  if (!signals) return null;
  const rawTierId = typeof signals.tierId === 'string' ? signals.tierId.trim() : '';
  const rawTierName = typeof signals.tierName === 'string' ? signals.tierName.trim() : '';
  const combined = `${rawTierId} ${rawTierName}`.trim().toLowerCase();
  const teamsTier = typeof signals.teamsTier === 'string' ? signals.teamsTier.trim().toUpperCase() : signals.teamsTier;

  let resolved: { tier: SubscriptionTierId; isUltraAmbiguous?: boolean } | null = null;

  if (/ultra[\s_-]*20x|20x[\s_-]*ultra/i.test(combined)) {
    resolved = { tier: 'ultra_20x', isUltraAmbiguous: false };
  } else if (/ultra[\s_-]*5x|5x[\s_-]*ultra/i.test(combined)) {
    resolved = { tier: 'ultra_5x', isUltraAmbiguous: false };
  } else if (/\bultra\b|g1-ultra|ultimate/i.test(combined)) {
    resolved = { tier: 'ultra_5x', isUltraAmbiguous: true };
  } else if (/g1-pro|\bpro\b/i.test(combined)) {
    resolved = { tier: 'pro', isUltraAmbiguous: false };
  } else if (teamsTier != null && ULTRA_TEAMS_TIERS.has(teamsTier)) {
    resolved = { tier: 'ultra_5x', isUltraAmbiguous: true };
  } else if (teamsTier != null && PRO_TEAMS_TIERS.has(teamsTier)) {
    resolved = { tier: 'pro', isUltraAmbiguous: false };
  } else if (/free-tier|legacy-tier|\bfree\b/i.test(combined) || rawTierName.toLowerCase() === 'antigravity') {
    resolved = { tier: 'free', isUltraAmbiguous: false };
  }

  if (!resolved) return null;
  const accountKey = hashAccountKey(signals.accountIdentity);
  return {
    tier: resolved.tier,
    ...(resolved.isUltraAmbiguous ? { isUltraAmbiguous: true } : {}),
    ...(rawTierId ? { rawTierId } : {}),
    ...(rawTierName ? { rawTierName } : {}),
    ...(accountKey ? { accountKey } : {}),
  };
}
