import React, { useEffect, useRef, useState } from 'react';
import { TimeRange } from '../../domain/stats.types';
import type { AccountLedgerEntry } from '../../domain/pricing.types';
import { useLanguage } from '../../i18n/LanguageContext';

interface StatsHeaderProps {
  timeRange: TimeRange;
  onTimeRangeChange: (range: TimeRange) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  accounts?: AccountLedgerEntry[];
  activeAccountKey?: string | null;
  accountScope?: string;
  onAccountScopeChange?: (scope: string) => void;
  onSaveAccountAlias?: (accountKey: string, alias: string) => Promise<void>;
}

function formatAccountLabel(acc: AccountLedgerEntry): string {
  if (acc.alias && acc.alias.trim()) return acc.alias.trim();
  if (acc.maskedEmail && acc.maskedEmail.trim()) return acc.maskedEmail.trim();
  return `#${acc.accountKey.slice(0, 6)}`;
}

function formatPct(usedFraction: number | undefined): string {
  if (typeof usedFraction !== 'number' || !Number.isFinite(usedFraction)) return '—';
  return `${Math.round(usedFraction * 100)}%`;
}

function formatObservedTime(iso: string | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 1) return '<1m';
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

export const StatsHeader: React.FC<StatsHeaderProps> = ({
  timeRange,
  onTimeRangeChange,
  onRefresh,
  isRefreshing,
  accounts = [],
  activeAccountKey = null,
  accountScope = 'all',
  onAccountScopeChange,
  onSaveAccountAlias,
}) => {
  const { lang, toggleLang, canSwitchLang, t } = useLanguage();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
        setEditingKey(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPopoverOpen(false);
        setEditingKey(null);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  const hasAccounts = accounts.length > 0;
  const selectedAccount = accountScope !== 'all'
    ? accounts.find(a => a.accountKey === accountScope)
    : null;
  const activeAccount = activeAccountKey
    ? accounts.find(a => a.accountKey === activeAccountKey)
    : null;

  const scopeButtonText = selectedAccount
    ? formatAccountLabel(selectedAccount)
    : activeAccount
      ? `${t('accountScopeAll')} · ${formatAccountLabel(activeAccount)}`
      : t('accountScopeAll');

  const commitAlias = async (accountKey: string) => {
    if (onSaveAccountAlias) {
      await onSaveAccountAlias(accountKey, aliasDraft);
    }
    setEditingKey(null);
  };

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-card-border shrink-0">
      <div className="flex items-center gap-2">
        <h1 className="text-xl font-bold text-foreground">{t('statsTitle')}</h1>
        <span className="stats-detail" tabIndex={0} aria-label={t('periodBasis')}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8h.01" />
          </svg>
          <span role="tooltip">{t('periodBasis')}</span>
        </span>
      </div>
      <div className="flex flex-nowrap items-center gap-2 shrink-0 mr-9">
        {hasAccounts && onAccountScopeChange && (
          <div className="relative" ref={popoverRef}>
            <button
              id="stats-account-scope-btn"
              type="button"
              onClick={() => setPopoverOpen(prev => !prev)}
              aria-label={t('accountScopeLabel')}
              aria-expanded={popoverOpen}
              className="h-8 px-2.5 text-xs font-medium bg-card text-foreground border border-card-border rounded-lg outline-none cursor-pointer hover:border-foreground/20 transition-colors focus:ring-1 focus:ring-primary whitespace-nowrap flex items-center gap-1.5 max-w-[200px]"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[#10b981] shrink-0" />
              <span className="truncate">{scopeButtonText}</span>
            </button>
            {popoverOpen && (
              <div
                role="dialog"
                aria-label={t('accountSnapshotsTitle')}
                className="absolute right-0 mt-1.5 w-72 rounded-xl border border-card-border bg-card text-foreground shadow-lg p-2.5 z-50"
              >
                <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-card-border">
                  <span className="text-xs font-semibold">{t('accountSnapshotsTitle')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      onAccountScopeChange('all');
                      setPopoverOpen(false);
                    }}
                    className={`text-[11px] px-2 py-0.5 rounded-md border transition-colors cursor-pointer ${
                      accountScope === 'all'
                        ? 'border-primary text-primary bg-primary/10'
                        : 'border-card-border text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t('accountScopeAll')}
                  </button>
                </div>
                <div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
                  {accounts.map(acc => {
                    const isActive = acc.accountKey === activeAccountKey;
                    const isSelected = accountScope === acc.accountKey;
                    const isEditing = editingKey === acc.accountKey;
                    return (
                      <div
                        key={acc.accountKey}
                        className={`rounded-lg border p-2 transition-colors ${
                          isSelected
                            ? 'border-primary/60 bg-primary/5'
                            : 'border-card-border/70 hover:border-foreground/20'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onAccountScopeChange(acc.accountKey);
                              setPopoverOpen(false);
                            }}
                            className="text-left text-xs font-medium truncate flex-1 cursor-pointer flex items-center gap-1.5"
                          >
                            <span className="truncate">{formatAccountLabel(acc)}</span>
                            {isActive && (
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-[#10b981]/15 text-[#10b981] shrink-0">
                                {t('accountActiveTag')}
                              </span>
                            )}
                          </button>
                          {onSaveAccountAlias && !isEditing && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingKey(acc.accountKey);
                                setAliasDraft(acc.alias || '');
                              }}
                              className="text-[10px] text-muted-foreground hover:text-foreground cursor-pointer px-1"
                              title={t('accountAliasPlaceholder')}
                            >
                              ✎
                            </button>
                          )}
                        </div>
                        {isEditing && (
                          <div className="flex items-center gap-1 mt-1.5">
                            <input
                              type="text"
                              value={aliasDraft}
                              maxLength={32}
                              placeholder={t('accountAliasPlaceholder')}
                              onChange={e => setAliasDraft(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Enter') void commitAlias(acc.accountKey);
                                if (e.key === 'Escape') setEditingKey(null);
                              }}
                              className="flex-1 h-6 px-1.5 text-[11px] bg-background text-foreground border border-card-border rounded outline-none focus:border-primary"
                            />
                            <button
                              type="button"
                              onClick={() => void commitAlias(acc.accountKey)}
                              className="h-6 px-2 text-[11px] rounded bg-primary text-primary-foreground cursor-pointer"
                            >
                              {t('accountAliasSave')}
                            </button>
                          </div>
                        )}
                        <div className="flex items-center justify-between text-[10px] text-muted-foreground mt-1">
                          <span>
                            Gemini {formatPct(acc.weeklyGemini?.usedFraction)}
                            {acc.weeklyClaude ? ` · Claude ${formatPct(acc.weeklyClaude.usedFraction)}` : ''}
                          </span>
                          <span>{t('accountLastObserved')} {formatObservedTime(acc.lastObservedAt)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="text-[10px] text-muted-foreground pt-1.5 mt-1.5 border-t border-card-border/70">
                  {t('accountSnapshotsNote')}
                </div>
              </div>
            )}
          </div>
        )}
        <select
          aria-label={t('timeRangeLabel')}
          value={timeRange}
          onChange={event => onTimeRangeChange(event.target.value as TimeRange)}
          className="h-8 max-w-full px-2.5 text-xs font-medium bg-card text-foreground border border-card-border rounded-lg outline-none cursor-pointer hover:border-foreground/20 transition-colors focus:ring-1 focus:ring-primary"
        >
          {(['today', '1d', '7d', '30d', 'all'] as TimeRange[]).map(range => (
            <option key={range} value={range}>{t(`timeRange_${range}`)}</option>
          ))}
        </select>
        <div className="flex items-center gap-2 shrink-0">
          {canSwitchLang && (
            <button className="stats-icon-button" onClick={toggleLang} aria-label={t('switchLanguage')} title={lang === 'zh' ? 'Switch to English' : '切换为中文'}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
              </svg>
            </button>
          )}
          <button className="stats-icon-button" onClick={onRefresh} disabled={isRefreshing} aria-label={t('refreshTitle')} title={t('refreshTitle')}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={isRefreshing ? 'animate-spin' : ''} aria-hidden="true">
              <path d="M20 11a8 8 0 0 0-14.7-4L4 9" />
              <path d="M4 4v5h5M4 13a8 8 0 0 0 14.7 4L20 15" />
              <path d="M20 20v-5h-5" />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
};
