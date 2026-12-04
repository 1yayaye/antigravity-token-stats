import React, { useMemo, useState } from 'react';
import type { SessionSummary } from '../../domain/stats.types';
import { useLanguage } from '../../i18n/LanguageContext';
import { formatCompactTokens, formatDuration } from '../../utils/telemetry-format';

interface SessionStatsCardProps {
  sessions?: Record<string, SessionSummary>;
}

function getRouteConversationId(): string | null {
  if (typeof window === 'undefined' || !window.location?.pathname) return null;
  const match = window.location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function computeCacheHitRatePct(session: SessionSummary): number | null {
  if (session.telemetry?.token?.cacheHitRatePct != null) {
    return session.telemetry.token.cacheHitRatePct;
  }
  const cacheRead = Math.max(0, session.totalCacheReadTokens || 0);
  const uncached = Math.max(0, session.totalInputTokens || 0);
  const totalPrompt = cacheRead + uncached;
  if (totalPrompt <= 0) return null;
  return Math.round((cacheRead / totalPrompt) * 1000) / 10;
}

function formatSessionOptionLabel(id: string, summary: SessionSummary, isCurrent: boolean, currentTag: string): string {
  const base = summary.title?.trim() || `#${id.slice(0, 8)}`;
  const truncated = base.length > 36 ? `${base.slice(0, 35)}…` : base;
  return isCurrent ? `${truncated} (${currentTag})` : truncated;
}

export const SessionStatsCard: React.FC<SessionStatsCardProps> = ({ sessions }) => {
  const { lang, t } = useLanguage();
  const isZh = lang === 'zh';
  const routeSessionId = getRouteConversationId();

  const sessionEntries = useMemo(() => {
    if (!sessions) return [] as Array<[string, SessionSummary]>;
    return Object.entries(sessions).sort(([idA, a], [idB, b]) => {
      if (idA === routeSessionId) return -1;
      if (idB === routeSessionId) return 1;
      if (Boolean(a.isRunning) !== Boolean(b.isRunning)) return a.isRunning ? -1 : 1;
      const turnA = a.turnStartedAt || 0;
      const turnB = b.turnStartedAt || 0;
      if (turnA !== turnB) return turnB - turnA;
      return (b.totalTokens || 0) - (a.totalTokens || 0);
    });
  }, [sessions, routeSessionId]);

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  const activeEntry = useMemo(() => {
    if (sessionEntries.length === 0) return null;
    if (selectedSessionId) {
      const found = sessionEntries.find(([id]) => id === selectedSessionId);
      if (found) return found;
    }
    return sessionEntries[0];
  }, [sessionEntries, selectedSessionId]);

  if (!activeEntry) return null;

  const [activeId, session] = activeEntry;
  const telemetry = session.telemetry;
  const rounds = telemetry?.session?.rounds ?? session.rounds ?? Math.max(1, session.turnsCount || 0);
  const steps = telemetry?.session?.steps ?? session.steps ?? session.turnsCount ?? 0;
  const modelDurationSec = telemetry?.session?.modelDurationSec ?? session.modelDurationSec ?? 0;
  const toolDurationSec = telemetry?.session?.toolDurationSec ?? session.toolDurationSec ?? 0;
  const ttftSec = telemetry?.session?.ttftSec ?? session.ttftSec ?? null;
  const tps = telemetry?.session?.tps ?? session.tps ?? null;

  const totalTokens = telemetry?.token?.totalTokens ?? session.totalTokens ?? 0;
  const uncachedInput = telemetry?.token?.uncachedInputTokens ?? session.totalInputTokens ?? 0;
  const cacheRead = telemetry?.token?.cacheReadTokens ?? session.totalCacheReadTokens ?? 0;
  const outputTokens = telemetry?.token?.outputTokens ?? session.totalOutputTokens ?? 0;
  const cacheHitRatePct = computeCacheHitRatePct(session);

  const roundsStepsText = isZh ? `${rounds} 轮 · ${steps} 步` : `${rounds} rounds · ${steps} steps`;

  return (
    <section
      id="antigravity-session-stats-card"
      className="bento-tile flex flex-col gap-2.5"
      aria-label={t('sessionStatsTitle')}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-primary shrink-0"
            aria-hidden="true"
          >
            <path d="m12 14 4-4" />
            <path d="M3.34 19a10 10 0 1 1 17.32 0" />
          </svg>
          <span className="text-[13px] font-semibold text-foreground">{t('sessionStatsTitle')}</span>
          {session.isRunning && (
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[#10b981]/15 text-[#10b981] shrink-0">
              {t('sessionRunningTag')}
            </span>
          )}
          {session.modelName && (
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground truncate max-w-[180px]">
              {session.modelName}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 min-w-0">
          {sessionEntries.length > 1 ? (
            <select
              aria-label={t('sessionSelectLabel')}
              value={activeId}
              onChange={(e) => setSelectedSessionId(e.target.value)}
              className="h-6 max-w-[240px] px-2 text-[11px] bg-background text-foreground border border-card-border rounded-md outline-none cursor-pointer hover:border-foreground/20 focus:ring-1 focus:ring-primary truncate"
            >
              {sessionEntries.slice(0, 30).map(([id, item]) => (
                <option key={id} value={id}>
                  {formatSessionOptionLabel(id, item, id === routeSessionId, t('sessionCurrentTag'))}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[11px] text-muted-foreground truncate max-w-[240px]">
              {session.title?.trim() || `#${activeId.slice(0, 8)}`}
            </span>
          )}
        </div>
      </div>

      {/* Compact Single-Row 5-Column Performance Metrics */}
      <div className="session-metrics-grid">
        <div className="session-metric-cell">
          <div className="session-metric-label">{t('sessionRoundsSteps')}</div>
          <div className="session-metric-value tabular-nums">{roundsStepsText}</div>
        </div>
        <div className="session-metric-cell">
          <div className="session-metric-label">{t('sessionModelTime')}</div>
          <div className="session-metric-value tabular-nums">{formatDuration(modelDurationSec, lang)}</div>
        </div>
        <div className="session-metric-cell">
          <div className="session-metric-label">{t('sessionToolTime')}</div>
          <div className="session-metric-value tabular-nums">{formatDuration(toolDurationSec, lang)}</div>
        </div>
        <div className="session-metric-cell">
          <div className="session-metric-label">{t('sessionAvgTtft')}</div>
          <div className="session-metric-value tabular-nums">
            {ttftSec != null ? formatDuration(ttftSec, lang) : '--'}
          </div>
        </div>
        <div className="session-metric-cell">
          <div className="session-metric-label">{t('sessionOutputSpeed')}</div>
          <div className="session-metric-value tabular-nums">
            {tps != null ? `${tps} tok/s` : '--'}
          </div>
        </div>
      </div>

      {/* Session Token & Cache Overview Footer */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-2 border-t border-card-border/60 text-[11px] text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span title={`${totalTokens.toLocaleString()} tokens`}>
            {t('sessionTotalTokens')}: <strong className="font-semibold text-foreground tabular-nums">{formatCompactTokens(totalTokens)}</strong>
          </span>
          <span>
            {t('sessionCacheHitRate')}:{' '}
            <strong className="font-semibold text-[#34b8ac] tabular-nums">
              {cacheHitRatePct != null ? `${cacheHitRatePct}%` : '--'}
            </strong>
          </span>
          {typeof session.costUsd === 'number' && session.costUsd > 0 && (
            <span>
              {t('sessionEstCost')}: <strong className="font-semibold text-foreground tabular-nums">${session.costUsd.toFixed(2)}</strong>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums text-[11px]">
          <span>{t('rawInputLabel')} {formatCompactTokens(uncachedInput)}</span>
          <span>{t('cacheReadLabel')} {formatCompactTokens(cacheRead)}</span>
          <span>{t('outputChannelTitle')} {formatCompactTokens(outputTokens)}</span>
        </div>
      </div>
    </section>
  );
};
