import React, { useState } from 'react';
import { AggregatedStats } from '../../domain/stats.types';
import { QuotaPoolId, SubscriptionTierId } from '../../domain/pricing.types';
import { useLanguage } from '../../i18n/LanguageContext';
import { formatCompactTokens } from '../../utils/telemetry-format';
import { useQuotaMetrics } from './useQuotaMetrics';

const RING_SIZE = 60;
const RING_RADIUS = 26.5;
const RING_STROKE = 4.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS; // ~166.504

interface RadialRingProps {
  fraction: number;
  label: string;
  gradientId: string;
  startColor: string;
  endColor: string;
  pctText: string;
}

const RadialRing: React.FC<RadialRingProps> = ({ fraction, label, gradientId, startColor, endColor, pctText }) => {
  const clampedFraction = Math.min(1, Math.max(0, fraction));
  const dash = clampedFraction * RING_CIRCUMFERENCE;
  return (
    <div className="ring-svg-wrap">
      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
        role="img"
        aria-label={`${label} ${pctText}`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={startColor} />
            <stop offset="100%" stopColor={endColor} />
          </linearGradient>
        </defs>
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RING_RADIUS}
          fill="none"
          stroke="var(--ring-track)"
          strokeWidth={RING_STROKE}
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RING_RADIUS}
          fill="none"
          stroke={`url(#${gradientId})`}
          strokeWidth={RING_STROKE}
          strokeLinecap={dash > 0.5 ? 'round' : 'butt'}
          strokeDasharray={`${dash.toFixed(1)} ${RING_CIRCUMFERENCE.toFixed(1)}`}
          transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
          style={{ transition: 'stroke-dasharray 350ms cubic-bezier(0.16, 1, 0.3, 1)' }}
        />
      </svg>
      <div className="ring-inner-stat" aria-hidden="true">
        <span className="ring-inner-num tabular-nums">{pctText}</span>
      </div>
    </div>
  );
};

interface WeeklyPoolRenderConfig {
  pool: QuotaPoolId;
  titleKey: 'weeklyGeminiTitle' | 'weeklyClaudeTitle';
  gradientId: string;
  startColor: string;
  endColor: string;
  usedId: string;
  capId: string;
}

const WEEKLY_POOL_CONFIGS: WeeklyPoolRenderConfig[] = [
  {
    pool: 'gemini',
    titleKey: 'weeklyGeminiTitle',
    gradientId: 'ringWeekGrad',
    startColor: '#10b981',
    endColor: '#3b82f6',
    usedId: 'ringWeekUsed',
    capId: 'ringWeekCap',
  },
  {
    pool: 'claude',
    titleKey: 'weeklyClaudeTitle',
    gradientId: 'ringClaudeGrad',
    startColor: '#f59e0b',
    endColor: '#ea580c',
    usedId: 'ringClaudeWeekUsed',
    capId: 'ringClaudeWeekCap',
  },
];

export const QuotaHeroCard: React.FC<{ stats: AggregatedStats }> = ({ stats }) => {
  const { t } = useLanguage();
  const { liveQuota, selectedTier, detectedTier, isAutoSelected, setTier, resetToAuto, metrics, plan } = useQuotaMetrics(stats);
  const [expandedPools, setExpandedPools] = useState<Record<QuotaPoolId, boolean>>({
    gemini: false,
    claude: false,
  });

  const togglePoolModels = (pool: QuotaPoolId) => {
    setExpandedPools(prev => ({ ...prev, [pool]: !prev[pool] }));
  };

  const visibleWeeklyPools = WEEKLY_POOL_CONFIGS.filter(cfg => Boolean(metrics.pools[cfg.pool].bucket));

  // User specification: If online quota is NOT captured (or no visible pool remains), do NOT show concrete content
  if (!liveQuota || visibleWeeklyPools.length === 0) {
    return null;
  }

  const monthlyCost = metrics.cappedMonthlyCostUsd ?? metrics.monthlyCostUsd;
  const monthlyCap = metrics.totalMonthlyCapUsd;
  const hasMonthlyCap = monthlyCap !== null && monthlyCap > 0;
  const monthlyFraction =
    monthlyCost !== null && hasMonthlyCap
      ? Math.min(1, Math.max(0, monthlyCost / monthlyCap))
      : 0;
  const monthlyPctVal =
    monthlyCost !== null && hasMonthlyCap
      ? Math.min(100, Math.round((monthlyCost / monthlyCap) * 1000) / 10)
      : null;
  const monthlyPctText = monthlyPctVal !== null
    ? `${monthlyPctVal % 1 === 0 ? monthlyPctVal : monthlyPctVal.toFixed(1)}%`
    : '—';

  const roiMultiplier =
    metrics.monthlyCostUsd === null
      ? null
      : plan.monthlyFeeUsd > 0
        ? (metrics.monthlyCostUsd / plan.monthlyFeeUsd).toFixed(1) + 'x'
        : '∞';

  const hasLiveUnexpiredPool = visibleWeeklyPools.some(cfg => metrics.pools[cfg.pool].weeklyCostUsd !== null);
  const hasUnattributedInCycle = visibleWeeklyPools.some(cfg => Boolean(metrics.pools[cfg.pool].hasUnattributedInCycle));

  return (
    <section className="bento-tile quota-card-row" aria-label={t('subscriptionQuotaTitle')}>
      <div className="quota-top-meta">
        <div className="ring-info-title-row">
          <span className="ring-col-title">{t('weeklyQuota')}</span>
          {hasLiveUnexpiredPool && (
            <span
              className="w-1.5 h-1.5 rounded-full bg-[#10b981] animate-pulse"
              title={t('liveQuotaDetected')}
              aria-label={t('liveQuotaDetected')}
            />
          )}
          {hasUnattributedInCycle && (
            <span
              className="text-[10px] text-muted-foreground ml-1.5 truncate max-w-[260px]"
              title={t('accountUnattributedHint')}
            >
              {t('accountUnattributedHint')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {detectedTier && isAutoSelected && (
            <span
              id="quota-tier-auto-badge"
              className="track-pill-badge opacity-80"
              title={detectedTier.isUltraAmbiguous ? t('tierAutoUltraTooltip') : t('tierAutoTooltip')}
            >
              {t('tierAutoBadge')}
            </span>
          )}
          {detectedTier && !isAutoSelected && (
            <button
              id="quota-tier-reset-auto"
              type="button"
              onClick={resetToAuto}
              className="track-pill-badge cursor-pointer transition-colors hover:opacity-90"
              title={detectedTier.isUltraAmbiguous ? t('tierAutoUltraTooltip') : t('tierResetAutoTooltip')}
            >
              {t('tierResetAuto')}
            </button>
          )}
          <select
            id="quota-tier-select"
            value={selectedTier}
            onChange={e => setTier(e.target.value as SubscriptionTierId)}
            className="track-pill-badge cursor-pointer outline-none transition-colors"
            aria-label={t('selectPlan')}
          >
            <option value="pro">{t('tierPro')}</option>
            <option value="ultra_5x">{t('tierUltra5x')}</option>
            <option value="ultra_20x">{t('tierUltra20x')}</option>
            <option value="free">{t('tierFree')}</option>
          </select>
        </div>
      </div>

      <div className="view-dual-rings" role="region" aria-label={t('quotaRingsRegionLabel')}>
        {visibleWeeklyPools.map(cfg => {
          const poolMetrics = metrics.pools[cfg.pool];
          const fraction = Math.min(1, Math.max(0, poolMetrics.usedFraction));
          const pct = Math.min(100, Math.round(fraction * 100));
          const title = t(cfg.titleKey);
          const hasModels = poolMetrics.weeklyModelTokens.length > 0;
          const isExpanded = hasModels && expandedPools[cfg.pool];
          const panelId = `pool-models-panel-${cfg.pool}`;
          return (
            <div key={cfg.pool} className="ring-col ring-col-pool">
              <div className="ring-col-main">
                <RadialRing
                  fraction={fraction}
                  label={title}
                  gradientId={cfg.gradientId}
                  startColor={cfg.startColor}
                  endColor={cfg.endColor}
                  pctText={`${pct}%`}
                />
                <div className="ring-col-info">
                  <div className="ring-info-title-row">
                    <span className="ring-col-title truncate">{title}</span>
                  </div>
                  <div className="ring-col-amount tabular-nums">
                    <strong id={cfg.usedId}>
                      {poolMetrics.weeklyCostUsd === null ? '—' : `$${poolMetrics.weeklyCostUsd.toFixed(2)}`}
                    </strong>
                    {' / '}
                    <span className="text-muted-foreground" id={cfg.capId}>
                      {poolMetrics.totalWeeklyCapUsd === null ? '~' : `~$${poolMetrics.totalWeeklyCapUsd.toFixed(2)}`}
                    </span>
                  </div>
                  {hasModels && (
                    <button
                      id={`pool-models-toggle-${cfg.pool}`}
                      type="button"
                      className="pool-models-toggle"
                      aria-expanded={isExpanded}
                      aria-controls={panelId}
                      onClick={() => togglePoolModels(cfg.pool)}
                    >
                      <span className="tabular-nums">
                        {t('weeklyModelTokens')} · {formatCompactTokens(poolMetrics.weeklyTotalTokens)}
                      </span>
                      <svg
                        className={`pool-models-chevron${isExpanded ? ' is-open' : ''}`}
                        width="10"
                        height="10"
                        viewBox="0 0 10 10"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M2.5 3.75L5 6.25L7.5 3.75"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                </div>
              </div>
              {isExpanded && (
                <div
                  id={panelId}
                  className="pool-model-list"
                  role="region"
                  aria-label={`${title} ${t('weeklyModelTokensAria')}`}
                >
                  {poolMetrics.weeklyModelTokens.map(entry => (
                    <div key={entry.model} className="pool-model-row">
                      <span className="pool-model-name truncate" title={entry.model}>
                        {entry.model}
                      </span>
                      <span
                        className="pool-model-tokens tabular-nums"
                        title={`${entry.tokens.toLocaleString()} tokens`}
                      >
                        {formatCompactTokens(entry.tokens)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {/* Subtle divider between weekly model pools and 4-week aggregate */}
        <div className="ring-vertical-divider" aria-hidden="true" />

        {/* Right column: Monthly Extrapolated Capacity */}
        <div className="ring-col ring-col-summary">
          <RadialRing
            fraction={monthlyFraction}
            label={t('monthlyQuotaShort')}
            gradientId="ringMonthGrad"
            startColor="#3b82f6"
            endColor="#8b5cf6"
            pctText={monthlyPctText}
          />
          <div className="ring-col-info">
            <div className="ring-info-title-row">
              <span className="ring-col-title truncate">{t('monthlyCapacityTitle')}</span>
              <span className="track-pill-badge badge-primary tabular-nums shrink-0" id="ringRoiBadge">
                {roiMultiplier !== null ? `${roiMultiplier} ROI` : '—'}
              </span>
            </div>
            <div className="ring-col-amount tabular-nums">
              <strong id="ringMonthUsed">
                {metrics.monthlyCostUsd === null
                  ? '—'
                  : `${metrics.isMonthlyExtrapolated ? '~' : ''}$${metrics.monthlyCostUsd.toFixed(2)}`}
              </strong>
              {' / '}
              <span className="text-muted-foreground" id="ringMonthCap">
                {metrics.totalMonthlyCapUsd === null ? '~' : `~$${metrics.totalMonthlyCapUsd.toFixed(2)}`}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
