import React, { useState, useRef, useEffect } from 'react';
import ReactDOM from 'react-dom';
import type { SessionTelemetry } from '../../types/telemetry';
import { formatCompactTokens } from '../../utils/telemetry-format';
import { CONTAINER_POPOVER_ID, EVENT_PREFS_UPDATED, IPC_REQUEST_SYNC, WINDOW_PREFS, WINDOW_SYNC_BRIDGE } from '../../injection-contract.cjs';
import { SessionStatsPopover } from './SessionStatsPopover';
import { TokenUsagePopover } from './TokenUsagePopover';
import { ContextUsagePopover } from './ContextUsagePopover';

// Visual style overrides probed from the host client at injection time so the pills
// match the surrounding Antigravity controls. Every field is optional: when probing
// fails the component falls back to its own --ag-sb-* tokens from index.css.
export interface StatusBarHostStyle {
  textColor?: string;
  fontSize?: string;
  fontWeight?: string;
  accentColor?: string;
}

export type StatusBarDisplayMode = 'detailed' | 'standard' | 'compact';
export const STATUSBAR_DISPLAY_MODE_STORAGE_KEY = 'antigravity-statusbar-display-mode';

const DISPLAY_MODE_ORDER: readonly StatusBarDisplayMode[] = ['detailed', 'standard', 'compact'];
const displayModeListeners = new Set<(mode: StatusBarDisplayMode) => void>();

function normalizeStatusBarDisplayMode(raw: string | null | undefined): StatusBarDisplayMode {
  return raw === 'standard' || raw === 'compact' ? raw : 'detailed';
}

function readHostStatusBarDisplayMode(): StatusBarDisplayMode | null {
  if (typeof window === 'undefined') return null;
  const prefs = (window as unknown as Record<string, { statusBarDisplayMode?: unknown } | undefined>)[WINDOW_PREFS];
  const raw = prefs?.statusBarDisplayMode;
  return raw === 'detailed' || raw === 'standard' || raw === 'compact' ? raw : null;
}

export function getStatusBarDisplayMode(): StatusBarDisplayMode {
  const hostMode = readHostStatusBarDisplayMode();
  if (hostMode) return hostMode;
  if (typeof localStorage === 'undefined') return 'detailed';
  try {
    return normalizeStatusBarDisplayMode(localStorage.getItem(STATUSBAR_DISPLAY_MODE_STORAGE_KEY));
  } catch {
    return 'detailed';
  }
}

export function setStatusBarDisplayMode(mode: StatusBarDisplayMode): void {
  const normalized = normalizeStatusBarDisplayMode(mode);
  if (typeof window !== 'undefined') {
    const win = window as unknown as Record<string, any>;
    const syncBridge = win[WINDOW_SYNC_BRIDGE];
    if ((win[WINDOW_PREFS] && typeof win[WINDOW_PREFS] === 'object') || syncBridge) {
      const prevPrefs = win[WINDOW_PREFS] && typeof win[WINDOW_PREFS] === 'object' ? win[WINDOW_PREFS] : {};
      win[WINDOW_PREFS] = { ...prevPrefs, statusBarDisplayMode: normalized };
    }
    const payload = { action: 'set-ui-pref', key: 'statusBarDisplayMode', value: normalized };
    if (syncBridge && typeof syncBridge.requestSync === 'function') {
      Promise.resolve(syncBridge.requestSync(payload)).catch(() => {});
    } else if (typeof win.require === 'function') {
      try {
        const electron = win.require('electron');
        electron?.ipcRenderer?.invoke(IPC_REQUEST_SYNC, payload)?.catch?.(() => {});
      } catch {}
    }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STATUSBAR_DISPLAY_MODE_STORAGE_KEY, normalized);
    } catch {}
  }
  displayModeListeners.forEach((listener) => listener(normalized));
}

export function useStatusBarDisplayMode(overrideMode?: StatusBarDisplayMode): {
  displayMode: StatusBarDisplayMode;
  setDisplayMode: (mode: StatusBarDisplayMode) => void;
  toggleDisplayMode: () => void;
} {
  const [storedMode, setStoredMode] = useState<StatusBarDisplayMode>(getStatusBarDisplayMode);

  useEffect(() => {
    setStoredMode(getStatusBarDisplayMode());
    const listener = (next: StatusBarDisplayMode) => setStoredMode(next);
    displayModeListeners.add(listener);
    const onPrefsUpdated = () => setStoredMode(getStatusBarDisplayMode());
    const canListenWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (canListenWindow) {
      window.addEventListener(EVENT_PREFS_UPDATED, onPrefsUpdated);
    }
    return () => {
      displayModeListeners.delete(listener);
      if (canListenWindow) {
        window.removeEventListener(EVENT_PREFS_UPDATED, onPrefsUpdated);
      }
    };
  }, []);

  const effectiveMode = overrideMode ?? storedMode;
  const toggleDisplayMode = () => {
    const nextIndex = (DISPLAY_MODE_ORDER.indexOf(effectiveMode) + 1) % DISPLAY_MODE_ORDER.length;
    setStatusBarDisplayMode(DISPLAY_MODE_ORDER[nextIndex]);
  };

  return {
    displayMode: effectiveMode,
    setDisplayMode: setStatusBarDisplayMode,
    toggleDisplayMode,
  };
}

export interface StatusBarProps {
  telemetry: SessionTelemetry;
  lang?: 'zh' | 'en';
  theme?: 'dark' | 'light';
  liveTps?: number | null;
  hostStyle?: StatusBarHostStyle;
  displayMode?: StatusBarDisplayMode;
}

type PopoverKind = 'session' | 'token' | 'context';

// The popover sits POPOVER_GAP_PX above the pill, and an equally deep transparent
// strip below the card (the "bridge") keeps the pointer inside the portal while it
// crosses that gap — so the card can neither flicker mid-handoff nor stay pinned
// when the cursor has clearly left both pill and card.
const POPOVER_GAP_PX = 2;
const POPOVER_BRIDGE_PX = 6;
const POPOVER_HIDE_DELAY_MS = 150;

export const StatusBar: React.FC<StatusBarProps> = ({
  telemetry,
  lang = 'zh',
  theme = 'dark',
  liveTps = null,
  hostStyle,
  displayMode,
}) => {
  const isZh = lang === 'zh';
  const { session, token, context, isStreaming } = telemetry;
  const { displayMode: effectiveMode, toggleDisplayMode } = useStatusBarDisplayMode(displayMode);
  const isCompact = effectiveMode === 'compact';
  const isStandard = effectiveMode === 'standard';

  const [activePopover, setActivePopover] = useState<PopoverKind | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ bottom: number; left?: number; right?: number }>({ bottom: 40 });
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);

  const perfBtnRef = useRef<HTMLButtonElement>(null);
  const usageBtnRef = useRef<HTMLButtonElement>(null);
  const contextBtnRef = useRef<HTMLButtonElement>(null);

  const cancelHide = () => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    setPortalVisible(true);
  };

  // Hide/show the card imperatively: when the host's event loop is congested a
  // React state commit can land hundreds of ms late, which reads as "sticky".
  const setPortalVisible = (visible: boolean) => {
    const portal = portalRef.current;
    if (portal) {
      portal.style.opacity = visible ? '1' : '0';
      portal.style.pointerEvents = visible ? '' : 'none';
    }
  };

  const scheduleHide = () => {
    cancelHide();
    setPortalVisible(false);
    hideTimerRef.current = setTimeout(() => {
      setActivePopover(null);
    }, POPOVER_HIDE_DELAY_MS);
  };

  const openPopover = (type: PopoverKind, btn: HTMLElement | null) => {
    cancelHide();
    if (btn) {
      const rect = btn.getBoundingClientRect();
      const bottom = Math.max(4, window.innerHeight - rect.top + POPOVER_GAP_PX);
      const cardWidth = 320;
      if (rect.left + cardWidth > window.innerWidth - 16) {
        setPopoverPos({
          bottom,
          right: Math.max(16, window.innerWidth - rect.right),
        });
      } else {
        setPopoverPos({
          bottom,
          left: Math.max(16, rect.left),
        });
      }
    }
    setActivePopover(type);
  };

  // Hover is preview-only: entering a pill always shows its card. mouseenter (not
  // mouseover) keeps child-element bubbling from re-arming a card the cursor left.
  const handlePillEnter = (type: PopoverKind, btn: HTMLElement | null) => {
    if (activePopover === type) {
      cancelHide();
      return;
    }
    openPopover(type, btn);
  };

  // Click is the explicit pin/unpin: it closes even while hovering, and switching
  // pills by click keeps a card open without further hovering.
  const handlePillClick = (type: PopoverKind) => {
    cancelHide();
    setActivePopover((cur) => (cur === type ? null : type));
  };

  // Fallback dismissal for every path the 150ms hover timer can miss: pointer-down
  // outside the pills and card, Escape, scrolling away, or losing the window.
  useEffect(() => {
    if (!activePopover) return;
    const isInsideInjected = (target: EventTarget | null) =>
      rootRef.current?.contains(target as Node) || portalRef.current?.contains(target as Node);
    const close = () => {
      setPortalVisible(false);
      setActivePopover(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!isInsideInjected(e.target)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    const onScroll = (e: Event) => {
      if (!portalRef.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', close);
    };
  }, [activePopover]);

  useEffect(() => {
    if (isCompact && (activePopover === 'session' || activePopover === 'token')) {
      setPortalVisible(false);
      setActivePopover(null);
    }
  }, [isCompact, activePopover]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  // Performance Text
  const roundsStepsText = `${session.rounds} ${isZh ? '轮' : 'rounds'} ${session.steps} ${isZh ? '步' : 'steps'}`;
  const currentTps = liveTps !== null ? liveTps : session.tps;
  const standardPerfText = currentTps !== null ? `${currentTps} tok/s` : '-- tok/s';
  const perfText = isStandard
    ? standardPerfText
    : currentTps !== null
      ? `${roundsStepsText} · ${currentTps} tok/s`
      : roundsStepsText;

  // Usage Text
  const compactTotal = formatCompactTokens(token.totalTokens);
  const standardUsageText = token.cacheHitRatePct !== null ? `${token.cacheHitRatePct}%` : '--%';
  const usageText = isStandard
    ? standardUsageText
    : token.cacheHitRatePct !== null
      ? `${compactTotal} tok · ${isZh ? '缓存命中' : 'Cache'} ${token.cacheHitRatePct}%`
      : `${compactTotal} tok`;

  // Token settle micro-animation on count update
  const [isTokenSettling, setIsTokenSettling] = useState(false);
  const prevTokensRef = useRef(token.totalTokens);

  useEffect(() => {
    if (prevTokensRef.current !== token.totalTokens) {
      prevTokensRef.current = token.totalTokens;
      setIsTokenSettling(true);
      const timer = setTimeout(() => setIsTokenSettling(false), 400);
      return () => clearTimeout(timer);
    }
  }, [token.totalTokens]);

  // Context Donut Calculations & Threshold Styling
  const radius = 6;
  const circumference = 2 * Math.PI * radius; // 37.6991
  const offset = circumference - (Math.min(100, Math.max(0, context.usedPct)) / 100) * circumference;

  const usedPct = Math.min(100, Math.max(0, context.usedPct));
  let donutStroke = isStreaming ? 'var(--primary, var(--ag-sb-accent, #2F71E3))' : 'var(--ag-sb-donut-fill, #e4e4e7)';
  let donutAnimClass = isStreaming ? 'sb-donut-pulse' : '';
  if (usedPct >= 85) {
    donutStroke = '#ef4444';
    donutAnimClass = 'sb-donut-danger-pulse';
  } else if (usedPct >= 70) {
    donutStroke = '#f59e0b';
    if (isStreaming) donutAnimClass = 'sb-donut-pulse';
  }

  const probeVars = {
    ...(hostStyle?.textColor ? { '--ag-sb-text-secondary': hostStyle.textColor } : {}),
    ...(hostStyle?.accentColor ? { '--ag-sb-accent': hostStyle.accentColor } : {}),
  } as React.CSSProperties;
  const rootStyle: React.CSSProperties = {
    ...probeVars,
    color: 'var(--ag-sb-text-secondary, #a1a1aa)',
    ...(hostStyle?.fontSize ? { fontSize: hostStyle.fontSize } : {}),
  };
  const pillTextStyle: React.CSSProperties = hostStyle?.fontWeight
    ? { fontWeight: hostStyle.fontWeight }
    : {};

  return (
    <div
      ref={rootRef}
      id="antigravity-statusbar-inner"
      data-display-mode={effectiveMode}
      className={`antigravity-statusbar inline-flex items-center gap-2 h-7 text-xs font-sans select-none bg-transparent transition-colors${isCompact ? ' statusbar-compact' : isStandard ? ' statusbar-standard' : ''}`}
      style={rootStyle}
    >
      {/* 1. Performance Pill */}
      <button
        id="statusbar-pill-performance"
        ref={perfBtnRef}
        type="button"
        onMouseEnter={() => handlePillEnter('session', perfBtnRef.current)}
        onMouseLeave={scheduleHide}
        onClick={() => handlePillClick('session')}
        className="sb-pill sb-pill-secondary flex items-center gap-1.5 h-7 px-2.5 py-0.5 rounded-full transition-all outline-none border border-transparent active:scale-[0.98] bg-transparent cursor-pointer"
        aria-label={`${isZh ? '性能统计' : 'Session stats'}: ${perfText}`}
        aria-hidden={isCompact ? true : undefined}
        tabIndex={isCompact ? -1 : undefined}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={isStreaming ? 'sb-icon-pulse shrink-0' : 'shrink-0 opacity-80'}
          style={{ color: isStreaming ? 'var(--primary, var(--ag-sb-accent, #2F71E3))' : undefined }}
        >
          <path d="m12 14 4-4" />
          <path d="M3.34 19a10 10 0 1 1 17.32 0" />
        </svg>
        {isStandard ? (
          <span className="sb-pill-compact-keep font-medium whitespace-nowrap text-xs" style={pillTextStyle}>
            {standardPerfText}
          </span>
        ) : currentTps !== null ? (
          <span className="font-medium whitespace-nowrap text-xs" style={pillTextStyle}>
            <span className="sb-pill-full-only">{`${roundsStepsText} · `}</span>
            <span className="sb-pill-compact-keep">{`${currentTps} tok/s`}</span>
          </span>
        ) : (
          <span className="sb-pill-full-only font-medium whitespace-nowrap text-xs" style={pillTextStyle}>
            {roundsStepsText}
          </span>
        )}
      </button>

      {/* 2. Usage Pill */}
      <button
        id="statusbar-pill-usage"
        ref={usageBtnRef}
        type="button"
        onMouseEnter={() => handlePillEnter('token', usageBtnRef.current)}
        onMouseLeave={scheduleHide}
        onClick={() => handlePillClick('token')}
        className="sb-pill sb-pill-secondary flex items-center gap-1.5 h-7 px-2.5 py-0.5 rounded-full transition-all outline-none border border-transparent active:scale-[0.98] bg-transparent cursor-pointer"
        aria-label={`${isZh ? '用量统计' : 'Token usage'}: ${usageText}`}
        aria-hidden={isCompact ? true : undefined}
        tabIndex={isCompact ? -1 : undefined}
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={isStreaming ? 'sb-icon-pulse shrink-0' : 'shrink-0 opacity-80'}
          style={{ color: isStreaming ? 'var(--primary, var(--ag-sb-accent, #2F71E3))' : undefined }}
        >
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
          <path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
        </svg>
        {isStandard ? (
          <span
            className={`sb-pill-compact-keep font-medium whitespace-nowrap text-xs ${isTokenSettling ? 'sb-token-settle' : ''}`}
            style={pillTextStyle}
          >
            {standardUsageText}
          </span>
        ) : token.cacheHitRatePct !== null ? (
          <span
            className={`font-medium whitespace-nowrap text-xs ${isTokenSettling ? 'sb-token-settle' : ''}`}
            style={pillTextStyle}
          >
            <span className="sb-pill-full-only">{`${compactTotal} tok · ${isZh ? '缓存命中 ' : 'Cache '}`}</span>
            <span className="sb-pill-compact-keep">{`${token.cacheHitRatePct}%`}</span>
          </span>
        ) : (
          <span
            className={`sb-pill-full-only font-medium whitespace-nowrap text-xs ${isTokenSettling ? 'sb-token-settle' : ''}`}
            style={pillTextStyle}
          >
            {`${compactTotal} tok`}
          </span>
        )}
      </button>

      {/* 3. Context Donut Pill */}
      <div id="antigravity-context-usage-pill" className="inline-flex items-center">
        <button
          id="statusbar-pill-context"
          ref={contextBtnRef}
          type="button"
          onMouseEnter={() => handlePillEnter('context', contextBtnRef.current)}
          onMouseLeave={scheduleHide}
          onClick={() => handlePillClick('context')}
          className="sb-pill flex items-center gap-1.5 h-7 px-2.5 py-0.5 rounded-full transition-all outline-none border border-transparent active:scale-[0.98] bg-transparent cursor-pointer"
          aria-label={`${isZh ? '上下文已用' : 'Context used'}: ${context.usedPct}%`}
        >
          <div className="relative w-[13px] h-[13px] flex items-center justify-center shrink-0">
            <svg width="13" height="13" viewBox="0 0 16 16" style={{ transform: 'rotate(-90deg)', transformOrigin: 'center' }}>
              <circle
                cx="8"
                cy="8"
                r="6"
                stroke="var(--ag-sb-donut-track, rgba(255, 255, 255, 0.12))"
                strokeWidth="2"
                fill="none"
              />
              <circle
                className={donutAnimClass}
                cx="8"
                cy="8"
                r="6"
                stroke={donutStroke}
                strokeWidth="2"
                strokeLinecap="round"
                fill="none"
                strokeDasharray={circumference.toFixed(1)}
                strokeDashoffset={offset.toFixed(1)}
                style={{
                  transition: 'stroke-dashoffset 0.5s cubic-bezier(0.16, 1, 0.3, 1), stroke 0.35s ease',
                }}
              />
            </svg>
          </div>
          <span
            className="font-mono text-xs font-semibold whitespace-nowrap"
            style={pillTextStyle}
          >
            {`${context.usedPct}%`}
          </span>
        </button>
      </div>

      {/* Render Popover Portal into document.body */}
      {typeof document !== 'undefined' && activePopover && ReactDOM.createPortal(
        <div
          ref={portalRef}
          id={CONTAINER_POPOVER_ID}
          className={`antigravity-statusbar-container ${theme}`}
          style={{
            position: 'fixed',
            bottom: `${popoverPos.bottom}px`,
            left: popoverPos.left != null ? `${popoverPos.left}px` : undefined,
            right: popoverPos.right != null ? `${popoverPos.right}px` : undefined,
            zIndex: 9999999,
            paddingBottom: POPOVER_BRIDGE_PX,
            transition: 'opacity 80ms linear',
          }}
          onMouseEnter={cancelHide}
          onMouseLeave={scheduleHide}
        >
          {activePopover === 'session' && (
            <SessionStatsPopover
              metrics={{
                ...session,
                tps: currentTps,
              }}
              lang={lang}
            />
          )}
          {activePopover === 'token' && <TokenUsagePopover metrics={token} lang={lang} />}
          {activePopover === 'context' && (
            <ContextUsagePopover
              metrics={context}
              lang={lang}
              displayMode={effectiveMode}
              onToggleDisplayMode={toggleDisplayMode}
            />
          )}
        </div>,
        document.body
      )}
    </div>
  );
};
