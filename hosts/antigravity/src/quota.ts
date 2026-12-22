import type { AccountsStateSnapshot, DetectedAccountTier, LiveQuotaSummary } from '../../../src/domain/pricing.types';
import { hashAccountKey, parseQuotaSummaryResponse, resolveSubscriptionTierFromSignals } from '../../../src/services/pricing-service';
import {
  EVENT_ACCOUNTS_UPDATED,
  EVENT_QUOTA_UPDATED,
  EVENT_REQUEST_SYNC,
  EVENT_STATS_UPDATED,
  IPC_ACTION_ACCOUNT_OBSERVE,
  WINDOW_ACCOUNTS,
  WINDOW_LIVE_QUOTA,
  WINDOW_SYNC_BRIDGE,
} from '../../../src/injection-contract.cjs';

let lastQuotaFetchTime = 0;
let quotaFetchInFlight: { epoch: number; promise: Promise<LiveQuotaSummary | null> } | null = null;
let quotaEpoch = 0;
let lastObservedEmail: string | null = null;
let lastResolvedAccountKey: string | null = null;
const QUOTA_CACHE_TTL_MS = 180_000;
const ACCOUNT_POLL_INTERVAL_MS = 30_000;

function maskEmail(email: string | undefined): string | undefined {
  const raw = typeof email === 'string' ? email.trim() : '';
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0) return undefined;
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1);
  if (!domain) return undefined;
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

function normalizeEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed || null;
}

function getQuotaStore(): Record<string, any> {
  return window as unknown as Record<string, any>;
}

/**
 * Invalidates in-memory quota cache and bumps the observation epoch so any
 * in-flight RPC from the previous account is discarded on arrival.
 */
export function invalidateLiveQuotaCache(): void {
  quotaEpoch += 1;
  lastQuotaFetchTime = 0;
  quotaFetchInFlight = null;
  if (typeof window !== 'undefined') {
    const store = getQuotaStore();
    store[WINDOW_LIVE_QUOTA] = null;
    window.dispatchEvent(new CustomEvent(EVENT_QUOTA_UPDATED, { detail: null }));
  }
}

export function resetQuotaStateForTests(): void {
  quotaEpoch = 0;
  lastQuotaFetchTime = 0;
  quotaFetchInFlight = null;
  lastObservedEmail = null;
  lastResolvedAccountKey = null;
}

function extractModelContextLimits(userStatus: any): Record<string, number> | undefined {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs)) return undefined;
  const limits: Record<string, number> = {};
  for (const cfg of configs) {
    const modelId = typeof cfg?.modelId === 'string' ? cfg.modelId : '';
    if (!modelId) continue;
    const opts = Array.isArray(cfg.contextWindowOptions) ? cfg.contextWindowOptions : [];
    const candidates = [
      cfg.contextWindow,
      cfg.maxTokens,
      ...opts.map((o: any) => (typeof o === 'number' ? o : o?.maxTokens ?? o?.contextWindow ?? o?.tokens ?? o?.limit)),
    ].filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 1000);
    if (candidates.length > 0) {
      limits[modelId] = Math.max(...candidates);
    }
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function findHostServices(): { cloudCodeService: any; authService: any } {
  const root = document.querySelector('#root, #app') || document.body.firstElementChild;
  if (!root) return { cloudCodeService: null, authService: null };

  let cloudCodeService: any = null;
  let authService: any = null;
  function searchFiber(fiber: any, depth = 0) {
    if (!fiber || depth > 200 || cloudCodeService) return;
    const p = fiber.memoizedProps;
    if (p?.services?.core?.cloudCodeService) {
      cloudCodeService = p.services.core.cloudCodeService;
      authService = p.services.core.authService || null;
      return;
    }
    searchFiber(fiber.child, depth + 1);
    searchFiber(fiber.sibling, depth + 1);
  }

  for (const key in root) {
    if (key.startsWith('__reactFiber') || key.startsWith('__reactContainer')) {
      searchFiber((root as any)[key]);
      if (cloudCodeService) break;
    }
  }
  return { cloudCodeService, authService };
}

interface IdentityAndTierResult {
  email: string | null;
  maskedEmail?: string;
  tier: DetectedAccountTier | null;
  modelContextLimits?: Record<string, number>;
  loggedOut: boolean;
}

async function inspectDesktopIdentityAndTier(
  authService: any,
  cloudCodeService: any,
  force: boolean
): Promise<IdentityAndTierResult> {
  let tierId: string | undefined;
  let tierName: string | undefined;
  let teamsTier: number | string | undefined;
  let email: string | null = null;
  let modelContextLimits: Record<string, number> | undefined;
  let gotUserStatusResponse = false;

  try {
    if (typeof authService?._lsClient?.getUserStatus === 'function') {
      const res = await authService._lsClient.getUserStatus({});
      gotUserStatusResponse = true;
      const us = res?.userStatus;
      if (us) {
        tierId = us.userTier?.id || tierId;
        tierName = us.userTier?.name || us.userTier?.description || us.planStatus?.planInfo?.planName || tierName;
        teamsTier = us.planStatus?.planInfo?.teamsTier ?? teamsTier;
        email = normalizeEmail(us.email);
        modelContextLimits = extractModelContextLimits(us);
      }
    }
  } catch {}

  if (!tierId && !tierName) {
    try {
      if (typeof authService?.refreshUserStatus === 'function') {
        const res = await authService.refreshUserStatus();
        if (res?.userTier) {
          tierId = res.userTier.id || tierId;
          tierName = res.userTier.name || res.userTier.description || tierName;
        }
        if (!email && res?.email) email = normalizeEmail(res.email);
      }
    } catch {}
  }

  if (!tierId && !tierName && typeof cloudCodeService?.loadCodeAssist === 'function') {
    try {
      const res = await cloudCodeService.loadCodeAssist(force);
      const tierObj = res?.paidTier || res?.currentTier;
      if (tierObj) {
        tierId = tierObj.id || tierId;
        tierName = tierObj.name || tierObj.description || tierName;
      }
    } catch {}
  }

  const loggedOut = gotUserStatusResponse && !email && !tierId && !tierName;
  const tier = resolveSubscriptionTierFromSignals({
    tierId,
    tierName,
    teamsTier,
    accountIdentity: email || undefined,
  });

  return {
    email,
    maskedEmail: maskEmail(email || undefined),
    tier,
    modelContextLimits,
    loggedOut,
  };
}

async function reportObservationToMain(observation: Record<string, unknown>): Promise<string | null> {
  const bridge = getQuotaStore()[WINDOW_SYNC_BRIDGE];
  if (!bridge || typeof bridge.requestSync !== 'function') return null;
  try {
    const res = await bridge.requestSync({
      action: IPC_ACTION_ACCOUNT_OBSERVE,
      observation,
    });
    if (res && typeof res.accountKey === 'string' && res.accountKey) {
      return res.accountKey;
    }
  } catch {}
  return null;
}

/**
 * Searches React Fiber tree for Antigravity's cloudCodeService and calls retrieveUserQuotaSummary.
 * Guards against account-switch races via observation epochs and before/after identity checks.
 */
export async function fetchLiveQuota(force = false): Promise<LiveQuotaSummary | null> {
  if (typeof window === 'undefined') return null;
  const quotaStore = getQuotaStore();

  if (quotaFetchInFlight && quotaFetchInFlight.epoch === quotaEpoch) {
    return quotaFetchInFlight.promise;
  }

  const now = Date.now();
  const cached = quotaStore[WINDOW_LIVE_QUOTA] as LiveQuotaSummary | null | undefined;
  if (!force && now - lastQuotaFetchTime < QUOTA_CACHE_TTL_MS) {
    return cached || null;
  }

  // Failed automatic requests share the TTL so missing login cannot cause a request storm.
  lastQuotaFetchTime = now;
  const myEpoch = quotaEpoch;

  const promise = (async (): Promise<LiveQuotaSummary | null> => {
    try {
      const { cloudCodeService, authService } = findHostServices();
      if (!cloudCodeService || typeof cloudCodeService.retrieveUserQuotaSummary !== 'function') {
        return quotaStore[WINDOW_LIVE_QUOTA] || null;
      }

      const hasIdentitySource = Boolean(
        typeof authService?._lsClient?.getUserStatus === 'function' ||
        typeof authService?.refreshUserStatus === 'function' ||
        typeof cloudCodeService?.loadCodeAssist === 'function'
      );

      // Step 1: Observe identity BEFORE fetching quota when host exposes auth/tier services.
      const beforeIdentity: IdentityAndTierResult = hasIdentitySource
        ? await inspectDesktopIdentityAndTier(authService, cloudCodeService, force)
        : { email: null, tier: null, loggedOut: false };
      if (myEpoch !== quotaEpoch) return null;

      if (beforeIdentity.loggedOut) {
        lastObservedEmail = null;
        lastResolvedAccountKey = null;
        invalidateLiveQuotaCache();
        await reportObservationToMain({ loggedOut: true, observedAtMs: Date.now() });
        return null;
      }

      if (beforeIdentity.email && lastObservedEmail && beforeIdentity.email !== lastObservedEmail) {
        // Account changed mid-session: bump epoch, clear stale quota, and restart cleanly.
        lastObservedEmail = beforeIdentity.email;
        lastResolvedAccountKey = null;
        invalidateLiveQuotaCache();
        return await fetchLiveQuota(true);
      }
      let earlyAccountKey: string | undefined;
      if (beforeIdentity.email) {
        lastObservedEmail = beforeIdentity.email;
        // Report identity before the quota RPC so turns during launch/switch are not left in a blind spot.
        const mainKey = await reportObservationToMain({
          email: beforeIdentity.email,
          maskedEmail: beforeIdentity.maskedEmail,
          tier: beforeIdentity.tier?.tier,
          rawTierName: beforeIdentity.tier?.rawTierName,
          observedAtMs: Date.now(),
        });
        if (myEpoch !== quotaEpoch) return null;
        earlyAccountKey = mainKey || undefined;
        if (earlyAccountKey) lastResolvedAccountKey = earlyAccountKey;
      }

      // Step 2: Fetch quota summary.
      let rawQuota: any;
      try {
        rawQuota = await cloudCodeService.retrieveUserQuotaSummary(force);
      } catch (err: any) {
        const msg = String(err?.rawMessage || err?.message || err || '').toLowerCase();
        if (err instanceof TypeError || msg.includes('cannot encode') || msg.includes('expected')) {
          rawQuota = await cloudCodeService.retrieveUserQuotaSummary({}, force);
        } else {
          throw err;
        }
      }
      if (myEpoch !== quotaEpoch) return null;

      // Step 3: Verify identity did not change while retrieveUserQuotaSummary was in flight.
      if (beforeIdentity.email && typeof authService?._lsClient?.getUserStatus === 'function') {
        try {
          const afterRes = await authService._lsClient.getUserStatus({});
          const afterEmail = normalizeEmail(afterRes?.userStatus?.email);
          if (afterEmail && afterEmail !== beforeIdentity.email) {
            lastObservedEmail = afterEmail;
            lastResolvedAccountKey = null;
            invalidateLiveQuotaCache();
            await reportObservationToMain({
              email: afterEmail,
              maskedEmail: maskEmail(afterEmail),
              observedAtMs: Date.now(),
            });
            return null;
          }
        } catch {}
      }
      if (myEpoch !== quotaEpoch) return null;

      const summary = parseQuotaSummaryResponse(rawQuota?.response ?? rawQuota);
      if (!summary) return quotaStore[WINDOW_LIVE_QUOTA] || null;

      // Resolve salted HMAC accountKey from main process when bridge is present; fall back to local hash.
      let resolvedAccountKey: string | undefined;
      if (beforeIdentity.email) {
        const mainKey = await reportObservationToMain({
          email: beforeIdentity.email,
          maskedEmail: beforeIdentity.maskedEmail,
          tier: beforeIdentity.tier?.tier,
          rawTierName: beforeIdentity.tier?.rawTierName,
          observedAtMs: Date.now(),
          weeklyGemini: summary.weeklyGemini,
          weeklyClaude: summary.weeklyClaude,
        });
        if (myEpoch !== quotaEpoch) return null;
        resolvedAccountKey = mainKey || earlyAccountKey || hashAccountKey(beforeIdentity.email);
        lastResolvedAccountKey = resolvedAccountKey || null;
      }

      if (resolvedAccountKey) {
        summary.accountKey = resolvedAccountKey;
      }
      if (beforeIdentity.maskedEmail) {
        summary.maskedEmail = beforeIdentity.maskedEmail;
      }
      if (beforeIdentity.tier) {
        summary.detectedAccountTier = {
          ...beforeIdentity.tier,
          ...(resolvedAccountKey ? { accountKey: resolvedAccountKey } : {}),
        };
      }
      if (beforeIdentity.modelContextLimits) {
        summary.modelContextLimits = beforeIdentity.modelContextLimits;
      }

      if (myEpoch !== quotaEpoch) return null;
      quotaStore[WINDOW_LIVE_QUOTA] = summary;
      window.dispatchEvent(new CustomEvent(EVENT_QUOTA_UPDATED, { detail: summary }));
      return summary;
    } catch {
      // Graceful silence on failure
    }

    return myEpoch === quotaEpoch ? (quotaStore[WINDOW_LIVE_QUOTA] || null) : null;
  })().finally(() => {
    if (quotaFetchInFlight && quotaFetchInFlight.epoch === myEpoch) {
      quotaFetchInFlight = null;
    }
  });

  quotaFetchInFlight = { epoch: myEpoch, promise };
  return promise;
}

async function pollAccountIdentityChange(): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const { authService } = findHostServices();
    if (typeof authService?._lsClient?.getUserStatus !== 'function') return;
    const res = await authService._lsClient.getUserStatus({});
    const us = res?.userStatus;
    const email = normalizeEmail(us?.email);
    if (!email && lastObservedEmail) {
      lastObservedEmail = null;
      lastResolvedAccountKey = null;
      invalidateLiveQuotaCache();
      await reportObservationToMain({ loggedOut: true, observedAtMs: Date.now() });
      return;
    }
    if (email && !lastObservedEmail) {
      lastObservedEmail = email;
      const mainKey = await reportObservationToMain({
        email,
        maskedEmail: maskEmail(email),
        observedAtMs: Date.now(),
      });
      if (mainKey) lastResolvedAccountKey = mainKey;
      void fetchLiveQuota(true);
      return;
    }
    if (email && lastObservedEmail && email !== lastObservedEmail) {
      lastObservedEmail = email;
      lastResolvedAccountKey = null;
      invalidateLiveQuotaCache();
      void fetchLiveQuota(true);
      return;
    }
    if (email && lastObservedEmail && email === lastObservedEmail) {
      const mainKey = await reportObservationToMain({
        email,
        maskedEmail: maskEmail(email),
        observedAtMs: Date.now(),
      });
      if (mainKey && email === lastObservedEmail) lastResolvedAccountKey = mainKey;
    }
  } catch {}
}

export function startQuotaUpdates(): () => void {
  const onSync = (event: Event) => {
    if (!(event as CustomEvent<{ sessionId?: string | null }>).detail?.sessionId) void fetchLiveQuota(true);
  };
  const onStats = () => { void fetchLiveQuota(); };
  const onAccountsUpdated = (event: Event) => {
    const detail = (event as CustomEvent<AccountsStateSnapshot | null>).detail ?? getQuotaStore()[WINDOW_ACCOUNTS];
    const nextKey = detail?.activeAccountKey ?? null;
    if (lastResolvedAccountKey && nextKey !== lastResolvedAccountKey) {
      lastResolvedAccountKey = nextKey;
      invalidateLiveQuotaCache();
      if (nextKey) void fetchLiveQuota(true);
    }
  };
  window.addEventListener(EVENT_REQUEST_SYNC, onSync);
  window.addEventListener(EVENT_STATS_UPDATED, onStats);
  window.addEventListener(EVENT_ACCOUNTS_UPDATED, onAccountsUpdated);
  const pollTimer = setInterval(() => { void pollAccountIdentityChange(); }, ACCOUNT_POLL_INTERVAL_MS);
  void fetchLiveQuota();
  return () => {
    clearInterval(pollTimer);
    window.removeEventListener(EVENT_REQUEST_SYNC, onSync);
    window.removeEventListener(EVENT_STATS_UPDATED, onStats);
    window.removeEventListener(EVENT_ACCOUNTS_UPDATED, onAccountsUpdated);
  };
}
