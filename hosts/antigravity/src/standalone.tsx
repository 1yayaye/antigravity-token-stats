import React from 'react';
import ReactDOM from 'react-dom/client';
import '../../../src/index.css';
import { StatsView } from '../../../src/components/stats/StatsView';
import { LanguageProvider } from '../../../src/i18n/LanguageContext';
import { syncThemeToElement } from '../../../src/services/stats-service';
import { antigravityI18n } from './i18n/antigravity-ui-i18n';
import { startQuotaUpdates } from './quota';
import {
  CONTAINER_POPOVER_ID,
  CONTAINER_STATUSBAR_ID,
  EVENT_LANGUAGE_CHANGED,
  EVENT_REQUEST_SYNC,
  EVENT_STATS_UPDATED,
  IPC_ACTION_SET_UI_LANG,
  IPC_REQUEST_SYNC,
  WINDOW_SYNC_BRIDGE,
} from '../../../src/injection-contract.cjs';
import type { SessionSummary } from '../../../src/domain/stats.types';

let activeContainer: HTMLElement | null = null;
let isMounting = false;

// Standalone injector for Antigravity 2.0 with debouncing & error guards
export function mountStats(container: HTMLElement) {
  if (!container) return;

  if (isMounting) return;
  isMounting = true;

  try {
    syncThemeToElement(container);
    const existingRoot = window.__ANTIGRAVITY_STATS_ROOT__;
    if (existingRoot && activeContainer === container) {
      existingRoot.render(
        <React.StrictMode>
          <LanguageProvider>
            <div className="w-full min-h-0">
              <StatsView />
            </div>
          </LanguageProvider>
        </React.StrictMode>
      );
      isMounting = false;
      return;
    }

    unmountStats();

    container.innerHTML = '';
    const root = ReactDOM.createRoot(container);
    window.__ANTIGRAVITY_STATS_ROOT__ = root;
    activeContainer = container;

    root.render(
      <React.StrictMode>
        <LanguageProvider>
          <div className="w-full min-h-0">
            <StatsView />
          </div>
        </LanguageProvider>
      </React.StrictMode>
    );
  } catch {
    // Silent fallback to avoid polluting host diagnostic logs
  } finally {
    isMounting = false;
  }
}

export function unmountStats() {
  if (window.__ANTIGRAVITY_STATS_ROOT__) {
    try {
      window.__ANTIGRAVITY_STATS_ROOT__.unmount();
    } catch {
      // Ignore unmount races during host teardown
    }
    window.__ANTIGRAVITY_STATS_ROOT__ = null;
  }
  activeContainer = null;

  // Clean up any stale misplaced containers or orphan elements
  document.querySelectorAll('#antigravity-stats-settings-content, .antigravity-stats-container').forEach(el => {
    try { el.innerHTML = ''; } catch {}
  });
}

export function getCurrentConversationId(): string | null {
  if (typeof window === 'undefined' || !window.location?.pathname) return null;
  const match = window.location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const forkMatch = window.location.pathname.match(/\/forked\/[a-zA-Z0-9_-]+\/([a-zA-Z0-9_-]+)/);
  return forkMatch ? forkMatch[1] : null;
}

function syncUiLangToHost(lang: 'en' | 'zh'): void {
  if (typeof window === 'undefined') return;
  const syncBridge = (window as unknown as Record<string, Window['__ANTIGRAVITY_SYNC_BRIDGE__']>)[WINDOW_SYNC_BRIDGE];
  if (syncBridge && typeof syncBridge.requestSync === 'function') {
    syncBridge.requestSync({ action: IPC_ACTION_SET_UI_LANG, lang }).catch(() => {});
    return;
  }
  if (typeof window.require === 'function') {
    try {
      const electron = window.require('electron');
      electron?.ipcRenderer?.invoke?.(IPC_REQUEST_SYNC, { action: IPC_ACTION_SET_UI_LANG, lang })?.catch(() => {});
    } catch {}
  }
}

const lastSyncRequestBySession = new Map<string, number>();
export function requestDataSync(sessionId?: string | null) {
  const targetSessionId = sessionId ?? null;
  if (targetSessionId) {
    const now = Date.now();
    const lastTime = lastSyncRequestBySession.get(targetSessionId) ?? 0;
    if (now - lastTime < 100) return; // 100ms per-session throttle
    lastSyncRequestBySession.set(targetSessionId, now);
  }

  // Tier 1: ContextBridge Preload bridge
  const syncBridge = typeof window !== 'undefined'
    ? (window as unknown as Record<string, Window['__ANTIGRAVITY_SYNC_BRIDGE__']>)[WINDOW_SYNC_BRIDGE]
    : undefined;
  if (syncBridge && typeof syncBridge.requestSync === 'function') {
    syncBridge.requestSync({ sessionId: targetSessionId }).catch(() => {});
  }
  // Tier 2: Direct Electron IPC if available
  else if (typeof window !== 'undefined' && typeof window.require === 'function') {
    try {
      const electron = window.require('electron');
      if (electron?.ipcRenderer) {
        electron.ipcRenderer.invoke(IPC_REQUEST_SYNC, { sessionId: targetSessionId }).catch(() => {});
      }
    } catch {}
  }
  // Tier 3: Event fallback
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(EVENT_REQUEST_SYNC, { detail: { sessionId: targetSessionId } }));
  }
}

if (typeof window !== 'undefined') {
  window.__ANTIGRAVITY_REQUEST_SYNC__ = (sessionId?: string | null) => requestDataSync(sessionId);
}

const CONTEXT_INSTRUCTIONS_LABELS = new Set(['Instructions and tools', '指令与工具', '指令和工具', '指令與工具']);
const CONTEXT_FREE_LABELS = new Set(['Free', '可用', '剩余空间', '剩餘']);
const NATIVE_CACHE_ROW_ATTR = 'data-ag-cache-hit-row';

function resolveActiveSessionId(): string | null {
  const routeId = getCurrentConversationId();
  if (routeId) return routeId;
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const viewEl = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
    const viewId = viewEl?.getAttribute('data-cascade-id')?.trim();
    if (viewId && viewId !== 'conversation') return viewId;
    const cascadeEl = document.querySelector('[data-cascade-id]:not([data-testid="conversation-row-sidebar"])');
    const cascadeId = cascadeEl?.getAttribute('data-cascade-id')?.trim();
    if (cascadeId && cascadeId !== 'conversation') return cascadeId;
  }
  return null;
}

function resolveSessionCacheHitRatePct(session: SessionSummary | null | undefined): number | null {
  if (!session) return null;
  if (session.telemetry?.token?.cacheHitRatePct != null) {
    return session.telemetry.token.cacheHitRatePct;
  }
  const cacheRead = Math.max(0, session.totalCacheReadTokens || 0);
  const uncached = Math.max(0, session.totalInputTokens || 0);
  const totalPrompt = cacheRead + uncached;
  if (totalPrompt <= 0) return null;
  return Math.round((cacheRead / totalPrompt) * 1000) / 10;
}

interface TextMatch {
  node: Node | null;
  element: HTMLElement;
  text: string;
}

function collectTextMatches(root: Element, excludeRoot?: Element | null): TextMatch[] {
  const matches: TextMatch[] = [];
  if (typeof document !== 'undefined' && typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current = walker.nextNode();
    while (current) {
      const parent = current.parentElement;
      if (parent && (!excludeRoot || !excludeRoot.contains(parent))) {
        const tag = parent.tagName;
        if (tag !== 'SCRIPT' && tag !== 'STYLE') {
          const text = (current.nodeValue || '').trim();
          if (text) matches.push({ node: current, element: parent, text });
        }
      }
      current = walker.nextNode();
    }
    return matches;
  }

  // Fallback for lightweight unit-test DOM stubs without createTreeWalker
  const walk = (el: Element) => {
    if (excludeRoot && el === excludeRoot) return;
    if (el.children.length === 0) {
      const text = (el.textContent || '').trim();
      if (text) matches.push({ node: null, element: el as HTMLElement, text });
      return;
    }
    for (const child of Array.from(el.children)) walk(child);
  };
  walk(root);
  return matches;
}

function setMatchText(match: TextMatch, nextText: string): void {
  if (match.node) {
    match.node.nodeValue = nextText;
  } else {
    match.element.textContent = nextText;
  }
}

function styleLeadingDot(container: Element): void {
  const candidates = container.querySelectorAll('span, div, svg');
  for (const node of Array.from(candidates)) {
    const el = node as HTMLElement;
    if (el.children.length === 0 && (el.textContent || '').trim() === '') {
      el.style.backgroundColor = '#34b8ac';
      el.style.opacity = '1';
      return;
    }
  }
  if (container.children.length === 0 && (container.textContent || '').trim() === '') {
    const el = container as HTMLElement;
    el.style.backgroundColor = '#34b8ac';
    el.style.opacity = '1';
  }
}

function findDirectChildContaining(parent: Element, target: Element): HTMLElement | null {
  let cur: Element | null = target;
  while (cur && cur.parentElement !== parent) {
    cur = cur.parentElement;
  }
  return cur && cur.parentElement === parent ? (cur as HTMLElement) : null;
}

function updateExistingCacheRow(container: Element, labelText: string, valueText: string): boolean {
  const existing = container.querySelectorAll(`[${NATIVE_CACHE_ROW_ATTR}="true"]`);
  if (existing.length === 0) return false;
  for (const el of Array.from(existing)) {
    const labelEl = (el.getAttribute('data-ag-cache-hit-label') === 'true'
      ? el
      : el.querySelector('[data-ag-cache-hit-label="true"]')) as HTMLElement | null;
    if (labelEl) {
      const matches = collectTextMatches(labelEl);
      if (matches.length > 0) setMatchText(matches[0], labelText);
      else labelEl.textContent = labelText;
    }
    const valueEl = (el.getAttribute('data-ag-cache-hit-value') === 'true'
      ? el
      : el.querySelector('[data-ag-cache-hit-value="true"]')) as HTMLElement | null;
    if (valueEl) {
      const matches = collectTextMatches(valueEl);
      if (matches.length > 0) setMatchText(matches[matches.length - 1], valueText);
      else valueEl.textContent = valueText;
    }
  }
  return true;
}

/**
 * Injects a native-styled "Cache hit rate" row directly under the "Free" row inside
 * Antigravity 2.38+'s built-in Context Window popover by cloning the host's own row/grid markup.
 */
export function injectNativeContextCacheHitRow(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;

  const sessionId = resolveActiveSessionId();
  const session = sessionId ? window.__ANTIGRAVITY_STATS__?.sessions?.[sessionId] : null;
  const cacheHitPct = resolveSessionCacheHitRatePct(session);
  const isZh = antigravityI18n.getLanguage() === 'zh';
  const labelText = isZh ? '缓存命中率' : 'Cache hit rate';
  const valueText = cacheHitPct != null ? `${cacheHitPct}%` : '--';

  const statsRoot = document.getElementById('antigravity-stats-settings-content');
  const allMatches = collectTextMatches(document.body, statsRoot);
  let injected = false;

  for (const instrMatch of allMatches) {
    if (!CONTEXT_INSTRUCTIONS_LABELS.has(instrMatch.text)) continue;

    // Walk up 1..5 levels to find the smallest common container holding both Instructions and Free.
    let listContainer: HTMLElement | null = null;
    let freeMatch: TextMatch | null = null;
    let cursor: HTMLElement | null = instrMatch.element;
    for (let depth = 0; depth < 5 && cursor && cursor !== document.body; depth++) {
      const parent: HTMLElement | null = cursor.parentElement;
      if (parent && parent !== document.body && parent.children.length >= 2) {
        const subMatches = collectTextMatches(parent, statsRoot);
        const foundFree = subMatches.find((m) => CONTEXT_FREE_LABELS.has(m.text));
        if (foundFree) {
          listContainer = parent;
          freeMatch = foundFree;
          break;
        }
      }
      cursor = parent;
    }

    if (!listContainer || !freeMatch) continue;

    if (sessionId && !session) {
      requestDataSync(sessionId);
    }

    if (updateExistingCacheRow(listContainer, labelText, valueText)) {
      injected = true;
      continue;
    }

    const freeDirectChild = findDirectChildContaining(listContainer, freeMatch.element);
    if (!freeDirectChild) continue;

    const freeRowMatches = collectTextMatches(freeDirectChild);
    const hasValueInsideRow = freeRowMatches.length >= 2;

    if (hasValueInsideRow) {
      // Layout A: Single wrapper element per row (e.g. flex justify-between).
      const cacheRow = freeDirectChild.cloneNode(true) as HTMLElement;
      cacheRow.setAttribute(NATIVE_CACHE_ROW_ATTR, 'true');
      styleLeadingDot(cacheRow);

      const clonedMatches = collectTextMatches(cacheRow);
      const labelMatch = clonedMatches.find((m) => CONTEXT_FREE_LABELS.has(m.text)) || clonedMatches[0];
      const valueMatch = clonedMatches[clonedMatches.length - 1];
      if (labelMatch) {
        labelMatch.element.setAttribute('data-ag-cache-hit-label', 'true');
        setMatchText(labelMatch, labelText);
      }
      if (valueMatch && valueMatch !== labelMatch) {
        valueMatch.element.setAttribute('data-ag-cache-hit-value', 'true');
        setMatchText(valueMatch, valueText);
      }
      freeDirectChild.after(cacheRow);
    } else {
      // Layout B: Flat CSS Grid where label and value (and optional leading dot) are sibling cells.
      const siblings = Array.from(listContainer.children) as HTMLElement[];
      const freeIdx = siblings.indexOf(freeDirectChild);
      if (freeIdx < 0) continue;

      const valCell = siblings[freeIdx + 1] || null;
      const prevCell = freeIdx > 0 ? siblings[freeIdx - 1] : null;
      const hasSeparateDotCell = Boolean(
        prevCell && prevCell.children.length <= 1 && (prevCell.textContent || '').trim() === ''
      );

      const cellsToClone: HTMLElement[] = [];
      if (hasSeparateDotCell && prevCell) cellsToClone.push(prevCell);
      cellsToClone.push(freeDirectChild);
      if (valCell) cellsToClone.push(valCell);

      const anchor = valCell || freeDirectChild;
      let insertAfter: HTMLElement = anchor;

      cellsToClone.forEach((origCell, idx) => {
        const clone = origCell.cloneNode(true) as HTMLElement;
        clone.setAttribute(NATIVE_CACHE_ROW_ATTR, 'true');

        if (hasSeparateDotCell && idx === 0) {
          styleLeadingDot(clone);
        } else if (origCell === freeDirectChild) {
          if (!hasSeparateDotCell) styleLeadingDot(clone);
          const clonedMatches = collectTextMatches(clone);
          const lbl = clonedMatches.find((m) => CONTEXT_FREE_LABELS.has(m.text)) || clonedMatches[0];
          if (lbl) {
            lbl.element.setAttribute('data-ag-cache-hit-label', 'true');
            setMatchText(lbl, labelText);
          } else {
            clone.setAttribute('data-ag-cache-hit-label', 'true');
            clone.textContent = labelText;
          }
        } else if (origCell === valCell) {
          const clonedMatches = collectTextMatches(clone);
          const val = clonedMatches[clonedMatches.length - 1];
          if (val) {
            val.element.setAttribute('data-ag-cache-hit-value', 'true');
            setMatchText(val, valueText);
          } else {
            clone.setAttribute('data-ag-cache-hit-value', 'true');
            clone.textContent = valueText;
          }
        }

        insertAfter.after(clone);
        insertAfter = clone;
      });
    }

    injected = true;
  }

  return injected;
}

let lastKnownConversationId: string | null = null;
export function checkConversationRoute() {
  const routeId = getCurrentConversationId();
  if (routeId !== lastKnownConversationId) {
    lastKnownConversationId = routeId;
    if (routeId) {
      requestDataSync(routeId);
    }
    injectNativeContextCacheHitRow();
  }
}

// One restore listener per host settings-nav button, keyed for rebinding: the scan block
// re-runs whenever the host re-renders the modal nav and drops our injected button, and
// re-adding blindly would stack closures over detached nodes. Disconnected buttons are
// pruned on each scan so closed modals do not accumulate.
const navRestoreListeners = new Map<Element, () => void>();

const HOST_PANEL_HIDE_STYLE_ID = 'antigravity-stats-host-rules';
const HOST_PANEL_HIDE_CSS = '[data-ag-stats-active="true"] > :not(#antigravity-stats-settings-content) { display: none !important; }';

function ensureHostPanelHideStyle(): void {
  if (typeof document === 'undefined' || !document.head) return;
  let styleEl = document.getElementById(HOST_PANEL_HIDE_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = HOST_PANEL_HIDE_STYLE_ID;
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== HOST_PANEL_HIDE_CSS) {
    styleEl.textContent = HOST_PANEL_HIDE_CSS;
  }
}

// Auto-injection DOM observer for Antigravity 2.0 Settings Modal & native Context Window popover
export function initAntigravitySettingsInjector() {
  ensureHostPanelHideStyle();
  if (window.__ANTIGRAVITY_OBSERVER__) {
    window.__ANTIGRAVITY_OBSERVER__.disconnect();
    window.__ANTIGRAVITY_OBSERVER__ = null;
  }
  if (window.__ANTIGRAVITY_SCAN_TIMER__) {
    clearTimeout(window.__ANTIGRAVITY_SCAN_TIMER__);
    window.__ANTIGRAVITY_SCAN_TIMER__ = null;
  }
  if (window.__ANTIGRAVITY_PILL_HEARTBEAT__) {
    clearInterval(window.__ANTIGRAVITY_PILL_HEARTBEAT__);
    window.__ANTIGRAVITY_PILL_HEARTBEAT__ = null;
  }
  unmountStats();

  // Clean up any stale containers from prior injections (including retired statusbar nodes)
  document.querySelectorAll(`#antigravity-stats-nav-item, #antigravity-stats-nav-btn, #antigravity-stats-sidebar-btn, #antigravity-stats-content, #antigravity-stats-settings-content, #antigravity-stats-modal-overlay, #antigravity-stats-toast, #antigravity-context-usage-pill, #${CONTAINER_STATUSBAR_ID}, [data-ag-statusbar="true"], #${CONTAINER_POPOVER_ID}, [${NATIVE_CACHE_ROW_ATTR}="true"]`).forEach(el => el.remove());
  document.querySelectorAll('[data-ag-stats-active="true"]').forEach(el => el.removeAttribute('data-ag-stats-active'));

  const setClassFlag = (el: Element | null, cls: string, enabled: boolean) => {
    if (!el?.classList) return;
    if (enabled) el.classList.add(cls);
    else el.classList.remove(cls);
  };

  const setStatsNavButtonActive = (statsBtn: HTMLElement, active: boolean) => {
    setClassFlag(statsBtn, 'bg-sidebar-secondary', active);
    setClassFlag(statsBtn, 'hover:bg-sidebar-muted', !active);
    const icon = statsBtn.querySelector('svg');
    const label = statsBtn.querySelector('span');
    for (const [el, inactiveColor] of [
      [icon, 'text-muted-foreground'],
      [label, 'text-secondary-foreground'],
    ] as const) {
      if (!el) continue;
      setClassFlag(el, 'text-foreground', active);
      setClassFlag(el, inactiveColor, !active);
      setClassFlag(el, 'group-hover/nav-item:text-foreground', !active);
      setClassFlag(el, 'group-hover:text-foreground', !active);
    }
  };

  const findSettingsSplit = (modal: HTMLElement, anchor: HTMLElement) => {
    let curr: HTMLElement | null = anchor.parentElement;
    while (curr && curr !== modal) {
      const p: HTMLElement | null = curr.parentElement;
      if (p && p.children.length === 2 && p.children[0].contains(anchor)) {
        if (p.offsetWidth > 400 || (p.children[1] as HTMLElement).offsetWidth > 300) {
          return { splitContainer: p, rightContentPanel: p.children[1] as HTMLElement };
        }
      }
      curr = p;
    }
    return { splitContainer: null as HTMLElement | null, rightContentPanel: null as HTMLElement | null };
  };

  const scanAndInject = () => {
    for (const btn of navRestoreListeners.keys()) {
      if (!btn.isConnected) navRestoreListeners.delete(btn);
    }

    // 1. Hook into Settings Modal tabs (prefer Usage in 2.43+, fallback to Models)
    const modal = document.querySelector('.settings-modal-container') as HTMLElement | null;
    if (modal) {
      const allButtons = Array.from(modal.querySelectorAll('button'));
      const scopedNavButtons = allButtons.filter((b) => b.closest?.('[class*="group/nav-item"]'));
      const fallbackButtons = scopedNavButtons.length > 0 ? scopedNavButtons : allButtons;
      const usageBtn =
        allButtons.find((b) => b.getAttribute('data-testid') === 'settings-nav-item-Usage') ||
        fallbackButtons.find((b) => {
          const text = (b.innerText || '').trim();
          return text === 'Usage' || text === '用量';
        });
      const modelsBtn =
        usageBtn ||
        allButtons.find((b) => b.getAttribute('data-testid') === 'settings-nav-item-Models') ||
        fallbackButtons.find((b) => {
          const text = (b.innerText || '').trim();
          return text === 'Models' || text === 'Models & Usage' || text === '模型' || text === '模型配置' || text === '模型与用量';
        });
      let statsBtn = modal.querySelector('#antigravity-stats-nav-btn') as HTMLElement | null;
      if (modelsBtn && !statsBtn) {
        // Antigravity 2.42+ wraps each desktop nav button in `div.group/nav-item.mx-2`;
        // insert as a sibling item in the section list so Usage Stats doesn't nest inside Models.
        const modelsItem = (modelsBtn.closest?.('[class*="group/nav-item"]') as HTMLElement | null) || modelsBtn;
        const parent = modelsItem.parentElement;
        if (!parent || !parent.contains(modelsBtn)) {
          return;
        }
        const isWrappedNav = modelsItem !== modelsBtn;

        statsBtn = document.createElement('button');
        statsBtn.id = 'antigravity-stats-nav-btn';
        statsBtn.type = 'button';
        statsBtn.className = 'flex items-center gap-1.5 group w-full px-2 py-1 rounded-lg cursor-pointer border-none text-left transition-all outline-none hover:bg-sidebar-muted';
        statsBtn.innerHTML = `
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-muted-foreground group-hover/nav-item:text-foreground group-hover:text-foreground shrink-0 transition-colors">
            <line x1="18" y1="20" x2="18" y2="10"></line>
            <line x1="12" y1="20" x2="12" y2="4"></line>
            <line x1="6" y1="20" x2="6" y2="14"></line>
          </svg>
          <span class="transition-colors select-none truncate flex-1 text-secondary-foreground group-hover/nav-item:text-foreground group-hover:text-foreground">Usage Stats</span>
        `;

        // Final verification before insertion (prevent async React re-renders)
        if (!parent.contains(modelsItem) || !parent.contains(modelsBtn) || modal.querySelector('#antigravity-stats-nav-btn')) {
          return;
        }

        if (isWrappedNav) {
          const statsItem = document.createElement('div');
          statsItem.id = 'antigravity-stats-nav-item';
          statsItem.className = 'relative group/nav-item mx-2';
          statsItem.appendChild(statsBtn);
          modelsItem.after(statsItem);
        } else {
          modelsBtn.after(statsBtn);
        }

        statsBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();

          // Mark active on Stats tab, de-activate others
          modal.querySelectorAll('button').forEach((btn) => {
            if (btn.classList.contains('bg-sidebar-secondary')) {
              btn.classList.remove('bg-sidebar-secondary');
              btn.classList.add('hover:bg-sidebar-muted');
              const icon = btn.querySelector('svg');
              if (icon) {
                icon.classList.remove('text-foreground');
                icon.classList.add('text-muted-foreground');
              }
              const span = btn.querySelector('span');
              if (span) {
                span.classList.remove('text-foreground');
                span.classList.add('text-secondary-foreground');
              }
            }
          });
          setStatsNavButtonActive(statsBtn!, true);

          // Resolve split container lazily so remounts in 2.43+ never leave stale closures
          const { splitContainer, rightContentPanel } = findSettingsSplit(modal, statsBtn!);
          if (rightContentPanel && splitContainer) {
            const overlayScrollbar = rightContentPanel.querySelector('[data-testid="overlay-scrollbar"]');
            const viewport = (overlayScrollbar
              ? overlayScrollbar.previousElementSibling
              : rightContentPanel.querySelector('.overflow-auto, .overflow-y-auto')) as HTMLElement | null;
            const panelsContainer = (viewport?.firstElementChild || rightContentPanel.querySelector('.grow.w-full')) as HTMLElement | null;

            if (panelsContainer) {
              // Primary path: reuse official ScrollArea & Viewport.
              // Hide sibling host panels via a container attribute + CSS rule so we never clobber React-managed inline display styles.
              rightContentPanel.style.display = '';
              panelsContainer.setAttribute('data-ag-stats-active', 'true');

              let statsContainer = document.getElementById('antigravity-stats-settings-content');
              if (!statsContainer) {
                statsContainer = document.createElement('div');
                statsContainer.id = 'antigravity-stats-settings-content';
                statsContainer.className = 'w-full min-h-0 bg-background text-foreground antialiased';
                panelsContainer.appendChild(statsContainer);
              } else if (statsContainer.parentElement !== panelsContainer) {
                panelsContainer.appendChild(statsContainer);
              }
              statsContainer.style.cssText = 'display: block; width: 100%;';
              syncThemeToElement(statsContainer);
              mountStats(statsContainer);
            } else {
              // Defensive fallback: mount into splitContainer if official viewport structure is absent
              rightContentPanel.style.display = 'none';

              let statsContainer = document.getElementById('antigravity-stats-settings-content');
              if (!statsContainer) {
                statsContainer = document.createElement('div');
                statsContainer.id = 'antigravity-stats-settings-content';
                statsContainer.className = 'flex-1 h-full min-h-0 overflow-y-auto bg-background text-foreground antialiased';
                statsContainer.style.cssText = 'flex: 1 1 0%; min-width: 0; height: 100%; overflow-y: auto;';
                splitContainer.appendChild(statsContainer);
              }
              syncThemeToElement(statsContainer);
              statsContainer.style.display = 'block';
              mountStats(statsContainer);
            }
          }
        });
      }

      // Bind restore listeners only to host nav buttons (never inside the Stats panel or
      // unrelated right-pane controls) on every scan so late-mounted tabs also restore cleanly.
      if (statsBtn) {
        const activeStatsBtn = statsBtn;
        // Avoid calling findSettingsSplit (which reads offsetWidth) when nav wrappers scope buttons directly.
        const rightContentPanel = scopedNavButtons.length > 0 ? null : findSettingsSplit(modal, activeStatsBtn).rightContentPanel;
        modal.querySelectorAll('button').forEach((btn) => {
          if (btn === activeStatsBtn || btn.id?.startsWith('antigravity-stats-')) return;
          if (btn.closest?.('#antigravity-stats-settings-content')) return;
          const isHostNavBtn = Boolean(btn.getAttribute('data-testid')?.startsWith('settings-nav-item-'));
          const inNavWrapper = Boolean(btn.closest?.('[class*="group/nav-item"]'));
          if (scopedNavButtons.length > 0) {
            if (!isHostNavBtn && !inNavWrapper) return;
          } else if (rightContentPanel?.contains(btn)) {
            return;
          }
          const previous = navRestoreListeners.get(btn);
          if (previous) btn.removeEventListener('click', previous);
          const restore = () => {
            setStatsNavButtonActive(activeStatsBtn, false);

            const { splitContainer, rightContentPanel: liveRightPanel } = findSettingsSplit(modal, activeStatsBtn);
            const statsContainer = document.getElementById('antigravity-stats-settings-content');
            if (statsContainer) {
              const hostPanelsParent = statsContainer.parentElement;
              statsContainer.style.display = 'none';
              unmountStats();
              if (hostPanelsParent && hostPanelsParent !== splitContainer) {
                hostPanelsParent.removeAttribute('data-ag-stats-active');
              }
            }
            if (liveRightPanel) {
              liveRightPanel.style.display = '';
            }
          };
          btn.addEventListener('click', restore);
          navRestoreListeners.set(btn, restore);
        });
      }
    }

    // Ensure any leftover sidebar button is removed
    const existingSidebarBtn = document.getElementById('antigravity-stats-sidebar-btn');
    if (existingSidebarBtn) {
      existingSidebarBtn.remove();
    }

    // 2. Inject cache hit rate row into Antigravity 2.38+ native Context Window popover
    injectNativeContextCacheHitRow();
  };

  const prevListeners = window.__ANTIGRAVITY_STATS_LISTENER__;
  if (prevListeners && typeof prevListeners === 'object') {
    window.removeEventListener(EVENT_STATS_UPDATED, prevListeners.onStatsUpdated);
    window.removeEventListener(EVENT_LANGUAGE_CHANGED, prevListeners.onLanguageChanged);
    window.removeEventListener('focus', prevListeners.onFocus);
    prevListeners.disposeQuotaUpdates?.();
  }

  const onStatsUpdated: EventListener = () => {
    injectNativeContextCacheHitRow();
  };
  // Host UI translation follows the stats UI language. The guard stops the echo
  // loop: antigravityI18n.setLanguage re-dispatches this same event.
  const onLanguageChanged: EventListener = (e) => {
    const detail = (e as CustomEvent<{ lang?: string }>).detail;
    if (detail?.lang && antigravityI18n.getLanguage() !== detail.lang) {
      antigravityI18n.setLanguage(detail.lang as 'en' | 'zh');
    }
    syncUiLangToHost(antigravityI18n.getLanguage());
    injectNativeContextCacheHitRow();
  };
  const onFocus: EventListener = () => {
    requestDataSync(getCurrentConversationId());
  };

  window.addEventListener(EVENT_STATS_UPDATED, onStatsUpdated);
  window.addEventListener(EVENT_LANGUAGE_CHANGED, onLanguageChanged);
  window.addEventListener('focus', onFocus);
  window.__ANTIGRAVITY_STATS_LISTENER__ = { onStatsUpdated, onLanguageChanged, onFocus, disposeQuotaUpdates: startQuotaUpdates() };

  const debouncedScanAndInject = () => {
    if (window.__ANTIGRAVITY_SCAN_TIMER__) clearTimeout(window.__ANTIGRAVITY_SCAN_TIMER__);
    window.__ANTIGRAVITY_SCAN_TIMER__ = setTimeout(() => {
      window.__ANTIGRAVITY_SCAN_TIMER__ = null;
      checkConversationRoute();
      scanAndInject();
    }, 60);
  };

  const observer = new MutationObserver(debouncedScanAndInject);
  window.__ANTIGRAVITY_OBSERVER__ = observer;
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind', 'data-state'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-vscode-theme-kind'] });

  // Start UI translation if Chinese is selected
  const initialLang = antigravityI18n.getLanguage();
  syncUiLangToHost(initialLang);
  if (initialLang === 'zh') {
    antigravityI18n.start();
  }

  // Run immediate scan on load
  scanAndInject();
}

export const mount = mountStats;
export const unmount = unmountStats;
export const init = initAntigravitySettingsInjector;
export const i18n = antigravityI18n;

// Automatically initialize when loaded into the renderer
if (typeof window !== 'undefined') {
  const api = {
    mount: mountStats,
    mountStats,
    unmount: unmountStats,
    unmountStats,
    init: initAntigravitySettingsInjector,
    initAntigravitySettingsInjector,
    i18n: antigravityI18n,
    injectNativeContextCacheHitRow,
  };
  window.AntigravityStats = api;
  // Delay assignment after module evaluation in case Rollup re-assigns global
  setTimeout(() => {
    if (window.AntigravityStats) {
      Object.assign(window.AntigravityStats, api);
    }
  }, 0);
  initAntigravitySettingsInjector();
}
