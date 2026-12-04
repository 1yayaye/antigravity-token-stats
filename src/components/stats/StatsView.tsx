import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { StatsHeader } from './StatsHeader';
import { TokenActivityHeatmap } from './TokenActivityHeatmap';
import { QuotaHeroCard } from './QuotaHeroCard';
import { TokenSummaryTile } from './TokenSummaryTile';
import { DailyTrendCard } from './DailyTrendCard';
import { ProxyStatusCard } from './ProxyStatusCard';
import { SessionStatsCard } from './SessionStatsCard';
import { AggregatedStats, TimeRange } from '../../domain/stats.types';
import type { AccountsStateSnapshot } from '../../domain/pricing.types';
import { fetchRawStats, filterStatsByRange, selectAccountStats, EMPTY_STATS, detectAntigravityTheme, syncThemeToElement } from '../../services/stats-service';
import {
  EVENT_ACCOUNTS_UPDATED,
  EVENT_STATS_UPDATED,
  IPC_ACTION_SET_ACCOUNT_ALIAS,
  WINDOW_ACCOUNTS,
  WINDOW_SYNC_BRIDGE,
} from '../../injection-contract.cjs';

export const StatsView: React.FC<{ className?: string }> = ({ className = '' }) => {
  const [rawStats, setRawStats] = useState<AggregatedStats>(EMPTY_STATS);
  const [timeRange, setTimeRange] = useState<TimeRange>('30d');
  const [accountScope, setAccountScope] = useState<string>('all');
  const [accountsState, setAccountsState] = useState<AccountsStateSnapshot | null>(() => {
    if (typeof window === 'undefined') return null;
    return (window as unknown as Record<string, AccountsStateSnapshot | null | undefined>)[WINDOW_ACCOUNTS] || null;
  });
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isDark, setIsDark] = useState<boolean>(() => detectAntigravityTheme() === 'dark');

  useEffect(() => {
    const handleAccountsUpdated = () => {
      setAccountsState((window as unknown as Record<string, AccountsStateSnapshot | null | undefined>)[WINDOW_ACCOUNTS] || null);
    };
    window.addEventListener(EVENT_ACCOUNTS_UPDATED, handleAccountsUpdated);
    handleAccountsUpdated();
    return () => window.removeEventListener(EVENT_ACCOUNTS_UPDATED, handleAccountsUpdated);
  }, []);

  const handleSaveAccountAlias = useCallback(async (accountKey: string, alias: string) => {
    if (typeof window === 'undefined') return;
    const bridge = (window as unknown as Record<string, any>)[WINDOW_SYNC_BRIDGE];
    if (!bridge || typeof bridge.requestSync !== 'function') return;
    try {
      const res = await bridge.requestSync({
        action: IPC_ACTION_SET_ACCOUNT_ALIAS,
        accountKey,
        alias,
      });
      if (res?.state) setAccountsState(res.state);
    } catch {}
  }, []);

  const scopedRawStats = useMemo(
    () => selectAccountStats(rawStats, accountScope),
    [rawStats, accountScope]
  );

  // Synchronously compute filtered stats whenever scopedRawStats or timeRange changes (instant, 0 latency)
  const stats = useMemo(() => filterStatsByRange(scopedRawStats, timeRange), [scopedRawStats, timeRange]);

  // Synchronize with Antigravity host dark/light mode dynamically
  useEffect(() => {
    const handleThemeChange = () => {
      const theme = detectAntigravityTheme();
      setIsDark(theme === 'dark');
      if (typeof document !== 'undefined') {
        syncThemeToElement(document.getElementById('antigravity-stats-settings-content'));
      }
    };
    handleThemeChange();

    const observer = new MutationObserver(handleThemeChange);
    if (typeof document !== 'undefined') {
      if (document.body) {
        observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'] });
      }
      if (document.documentElement) {
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'] });
      }
    }

    const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener('change', handleThemeChange);

    return () => {
      observer.disconnect();
      media?.removeEventListener('change', handleThemeChange);
    };
  }, []);

  const loadData = useCallback(async (showIndicator = false) => {
    if (showIndicator) setIsRefreshing(true);
    try {
      const data = await fetchRawStats();
      setRawStats(data);
    } catch (err) {
      console.error('Failed to load stats:', err);
    } finally {
      if (showIndicator) {
        setTimeout(() => setIsRefreshing(false), 600);
      }
    }
  }, []);

  // Initial load on mount and proactive background sync request
  useEffect(() => {
    if (typeof window !== 'undefined' && typeof window.__ANTIGRAVITY_REQUEST_SYNC__ === 'function') {
      try {
        window.__ANTIGRAVITY_REQUEST_SYNC__();
      } catch (err) {
        console.warn('[TokenStats] Request sync on mount error:', err);
      }
    }
    loadData(false);
  }, [loadData]);

  // Listen for real-time live sync events from main process loader watcher
  useEffect(() => {
    const handleStatsUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<AggregatedStats>;
      const freshRaw = customEvent.detail || (typeof window !== 'undefined' ? window.__ANTIGRAVITY_STATS__ : undefined);
      if (freshRaw) {
        setRawStats(freshRaw);
      } else {
        loadData(false);
      }
    };

    window.addEventListener(EVENT_STATS_UPDATED, handleStatsUpdated);
    return () => {
      window.removeEventListener(EVENT_STATS_UPDATED, handleStatsUpdated);
    };
  }, [loadData]);

  // Manual refresh button triggers both CDP background sync and local reload
  const handleManualRefresh = useCallback(() => {
    if (typeof window !== 'undefined' && typeof window.__ANTIGRAVITY_REQUEST_SYNC__ === 'function') {
      try {
        window.__ANTIGRAVITY_REQUEST_SYNC__();
      } catch (err) {
        console.warn('[TokenStats] Request sync error:', err);
      }
    }
    loadData(true);
  }, [loadData]);

  return (
    <div
      className={`stats-view antigravity-stats-container ${isDark ? 'dark' : 'light'} flex flex-col min-w-0 px-4 sm:px-6 pt-4 pb-5 bg-background text-foreground antialiased ${className}`}
    >
      <div className="w-full max-w-5xl mx-auto min-w-0 flex flex-col">
        {/* Header */}
        <StatsHeader
          timeRange={timeRange}
          onTimeRangeChange={(range) => setTimeRange(range)}
          onRefresh={handleManualRefresh}
          isRefreshing={isRefreshing}
          accounts={accountsState?.accounts || []}
          activeAccountKey={accountsState?.activeAccountKey ?? null}
          accountScope={accountScope}
          onAccountScopeChange={setAccountScope}
          onSaveAccountAlias={handleSaveAccountAlias}
        />

        <div className="bento-container bento-grid flex flex-col gap-3.5 w-full pt-4">
          <QuotaHeroCard stats={rawStats} />
          <SessionStatsCard sessions={rawStats.sessions} />
          <TokenSummaryTile stats={stats} />
          <DailyTrendCard cells={scopedRawStats.activity.heatmap} timeRange={timeRange} />
          <TokenActivityHeatmap cells={scopedRawStats.activity.heatmap} dailyStats={scopedRawStats.activity.dailyStats} />
          {rawStats.proxy && <ProxyStatusCard proxy={rawStats.proxy} />}
        </div>
      </div>
    </div>
  );
};
