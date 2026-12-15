export interface KpiMetrics {
  lifetimeTokens: string;
  lifetimeTokensRaw: number;
}

export interface HeatmapCell {
  date: string;
  month: string;
  dayOfWeek: number;
  tokens: number;
  tasks: number;
  level: 0 | 1 | 2 | 3 | 4;
  detail?: DailyStatEntry;
}

export interface DailyStatEntry {
  tokens: number;
  tasks: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  thinkingTokens?: number;
  responseTokens?: number;
  costUsd?: number;
}

export interface CostTimelineEntry {
  ts: number;
  costUsd: number;
  pool: 'gemini' | 'claude';
  /** Non-PII account identity key when attributed; omitted for legacy/unattributed records. */
  accountKey?: string;
  /** Per-model total tokens consumed in this minute bucket (optional for legacy snapshots). */
  modelTokens?: Record<string, number>;
}

export interface AccountStatsSlice {
  kpis: KpiMetrics;
  activeDaysCount: number;
  dailyStats: Record<string, DailyStatEntry>;
  tokenBreakdown: TokenBreakdown;
  costTimelineCoverageStartMs: number | null;
}

export interface TokenBreakdown {
  inputTokens: number;
  inputTokensFormatted: string;
  cacheReadTokens: number;
  cacheReadTokensFormatted: string;
  totalPromptTokens: number;
  totalPromptTokensFormatted: string;
  cacheHitRate: string;
  outputTokens: number;
  outputTokensFormatted: string;
  thinkingTokens: number;
  thinkingTokensFormatted: string;
  responseTokens: number;
  responseTokensFormatted: string;
  reasoningPct: number;
}

export interface SwarmMemberSummary {
  sessionId: string;
  name: string;
  role: 'coordinator' | 'worker' | 'subagent';
  modelName?: string;
  isRunning?: boolean;
  killed?: boolean;
  totalTokens: number;
  costUsd?: number;
  turnsCount: number;
}

export interface SwarmRollupSummary {
  coordinatorId: string;
  title?: string;
  isNativeSwarm: boolean;
  memberCount: number;
  activeCount: number;
  totalTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  totalResponseTokens: number;
  cacheHitRatePct: number | null;
  costUsd: number;
  rounds: number;
  steps: number;
  modelDurationSec: number;
  toolDurationSec: number;
  members: SwarmMemberSummary[];
}

export interface SessionSummary {
  /** Normalized conversation title from host conversation_summaries when available. */
  title?: string;
  /** Parent conversation ID when this session is a Swarm worker or subagent. */
  parentSessionId?: string;
  /** Top-level Swarm / root conversation ID when nested under a hierarchy. */
  swarmRootId?: string;
  /** Worker or subagent role name (from members.json or conversation_summaries.agent_name). */
  agentName?: string;
  /** Rolled-up metrics for the entire Swarm / subagent tree anchored at this root session. */
  swarm?: SwarmRollupSummary;
  /** Host run state (conversation_summaries.status); absent when the summaries DB is unavailable. */
  isRunning?: boolean;
  /** Model calls completed since the last user input step, with their exact token sum. */
  turnCalls?: number;
  turnTokens?: number;
  turnStartedAt?: number | null;
  promptTokens: number;
  latestInput: number;
  latestCacheRead: number;
  latestOutput: number;
  latestThinking: number;
  latestResponse: number;
  modelName: string;
  totalTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens?: number;
  totalResponseTokens?: number;
  compactionLimit: number;
  turnsCount: number;
  rounds?: number;
  steps?: number;
  samplesCount?: number;
  tps?: number | null;
  lastRequestTps?: number | null;
  modelDurationSec?: number;
  toolDurationSec?: number;
  ttftSec?: number | null;
  telemetry?: import('../types/telemetry').SessionTelemetry;
  /** Estimated session spend in USD (Σ per-generation cost), rounded to 4 decimals. */
  costUsd?: number;
}

export interface ProxyTargetInfo {
  target: 'desktop' | 'ide';
  installed: boolean;
  available: boolean;
  dir: string | null;
  isRunning: boolean;
  dllExists: boolean;
  configExists: boolean;
  dllLoaded?: boolean | null;
  logDir?: string | null;
  config?: {
    proxy?: {
      type: 'socks5' | 'http';
      host: string;
      port: number;
    };
    diagnostics?: {
      agent_ip_probe?: boolean;
    };
  } | null;
}

export interface ProxyStatusSummary {
  desktop: ProxyTargetInfo;
  ide: ProxyTargetInfo;
  logDir?: string | null;
  pluginVersion?: string | null;
}

/**
 * Aggregated token metrics and activity snapshot for a given time window.
 */
export interface AggregatedStats {
  kpis: KpiMetrics;
  activity: {
    heatmap: HeatmapCell[];
    activeDaysCount: number;
    totalTasks: number;
    dailyStats?: Record<string, DailyStatEntry>;
    costTimeline?: CostTimelineEntry[];
    costTimelineCoverageStartMs?: number | null;
  };
  tokenBreakdown?: TokenBreakdown;
  /** Per-account attributed slices (tokens/cost/dailyStats/coverage); absent when no accounts attributed. */
  accounts?: Record<string, AccountStatsSlice>;
  sessions?: Record<string, SessionSummary>;
  proxy?: ProxyStatusSummary;
  meta: {
    scannedConversations: number;
    updatedAt: string;
    models?: Record<string, { count: number; pct: number }>;
    hasStaleSessions?: boolean;
  };
}

/**
 * TimeRange represents the selected summary period filter.
 * - 'today': Current calendar day (from 00:00:00 in device local time)
 * - '1d': Today and yesterday (2 calendar days, snapshot window, not rolling 24h)
 * - '7d': Last 7 calendar days
 * - '30d': Last 30 calendar days
 * - 'all': All recorded history across all conversations
 */
export type TimeRange = 'today' | '1d' | '7d' | '30d' | 'all';

/**
 * Public JavaScript API exposed on window.AntigravityStats
 */
export interface AntigravityStatsApi {
  mount: (container: HTMLElement) => void;
  unmount: () => void;
  init: () => void;
}

/**
 * Payload of the optional Chinese translation pack (injection-contract.cjs
 * WINDOW_ZH_PACK). Set by the zh-pack file before the main bundle runs; absent
 * means English-only UI.
 */
export interface ZhLanguagePack {
  statsTranslations: Record<string, string>;
  uiDict: {
    exactMap: Record<string, string>;
    dynamicRules: Array<{ pattern: RegExp; replace: string | ((substring: string, ...args: string[]) => string) }>;
    exclusionSelectors: string[];
  };
}

declare global {
  interface Window {
    __ANTIGRAVITY_ZH_PACK__?: ZhLanguagePack;
    __ANTIGRAVITY_STATS_FEATURES__?: Record<string, boolean>;
    __ANTIGRAVITY_PREFS__?: { statusBarDisplayMode?: 'detailed' | 'standard' | 'compact' };
    __ANTIGRAVITY_STATS__?: AggregatedStats;
    __ANTIGRAVITY_STATS_ROOT__?: import('react-dom/client').Root | null;
    __ANTIGRAVITY_STATUSBAR_ROOT__?: import('react-dom/client').Root | null;
    __ANTIGRAVITY_STATUSBAR_CONTAINER__?: HTMLElement | null;
    __ANTIGRAVITY_STATUSBAR_SIGNATURE__?: string;
    __ANTIGRAVITY_OBSERVER__?: MutationObserver | null;
    __ANTIGRAVITY_REQUEST_SYNC__?: (sessionId?: string | null) => void;
    __ANTIGRAVITY_SYNC_BRIDGE__?: {
      requestSync: (payload?: { sessionId?: string | null; action?: string; key?: string; value?: unknown; lang?: 'en' | 'zh' } | string) => Promise<any>;
    };
    __ANTIGRAVITY_CDP_SYNC__?: (rawPayload: string) => void;
    __ANTIGRAVITY_STATS_LISTENER__?: {
      onStatsUpdated: EventListener;
      onLanguageChanged: EventListener;
      onFocus: EventListener;
      disposeQuotaUpdates: () => void;
    } | boolean;
    __ANTIGRAVITY_PILL_HEARTBEAT__?: ReturnType<typeof setInterval> | null;
    __ANTIGRAVITY_SCAN_TIMER__?: ReturnType<typeof setTimeout> | null;
    AntigravityStats?: AntigravityStatsApi;
    require?: (module: string) => any;
  }
}
