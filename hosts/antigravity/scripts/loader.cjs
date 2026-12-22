/**
 * Antigravity Token Stats — Main Process Scheduler & Lifecycle Loader
 * Injected into Antigravity Electron main process via dist/main.js
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { getDevBundlePathFile, readPreferences, updateUiPreference } = require('./paths.cjs');
const debugWarn = (...args) => { if (process.env.ANTITOKEN_DEBUG) console.warn(...args); };

let electron;
try {
  electron = require('electron');
} catch (e) {
  electron = null;
}

// Runs flat inside the patched asar (dist/antigravity-stats/) and from the repo
// checkout (hosts/antigravity/scripts -> scripts/ and src/), so try both layouts.
function loadModuleRelative(candidates) {
  for (const p of candidates) {
    try {
      return require(p);
    } catch (e) {}
  }
  throw new Error(`None of these modules could be loaded: ${candidates.join(', ')}`);
}

// The contract is required to hook anything; the aggregation engine degrades to
// null so the UI/i18n bundle still injects when it is missing, and the null
// guards below keep the rest of the loader inert.
let aggregate = null;
try {
  let devCandidates = [];
  try {
    const redirectFile = getDevBundlePathFile();
    if (fs.existsSync(redirectFile)) {
      const devPath = fs.readFileSync(redirectFile, 'utf8').trim();
      if (devPath) {
        devCandidates.push(path.resolve(path.dirname(devPath), '..', 'scripts', 'aggregate-stats.cjs'));
        devCandidates.push(path.resolve(path.dirname(devPath), 'aggregate-stats.cjs'));
      }
    }
  } catch (e) {}

  aggregate = loadModuleRelative([...devCandidates, './aggregate-stats.cjs', '../../../scripts/aggregate-stats.cjs']);
} catch (e) {
  debugWarn('[TokenStats Loader] aggregate-stats.cjs unavailable, stats aggregation disabled:', e.message);
}
const computeStats = aggregate?.computeStats ?? null;
const readSingleSession = aggregate?.readSingleSession ?? null;
const recordAccountObservation = aggregate?.recordAccountObservation ?? null;
const setAccountAlias = aggregate?.setAccountAlias ?? null;
const getAccountsStateSnapshot = aggregate?.getAccountsStateSnapshot ?? null;
const flushAttributionStores = aggregate?.flushAttributionStores ?? null;
const contract = loadModuleRelative(['./injection-contract.cjs', '../../../src/injection-contract.cjs']);

const { app, BrowserWindow, webContents, ipcMain } = electron || {};

let lastStats = null;
let debounceTimer = null;
let retryBusyTimer = null;
let pushInFlight = false;
let pendingAfterFlight = false;
let pendingReason = null;
let watchers = [];
let lastFullScanAt = 0;
const FULL_SCAN_MIN_GAP_MS = 2000;
const pendingSessionIds = new Set();
let sessionTimer = null;
const hookedWindows = new WeakSet();
const injectedSwarmFrames = new WeakSet();
let quitHookRegistered = false;
let currentUiLanguage = (() => {
  try {
    const saved = readPreferences()?.ui?.language;
    return saved === 'zh' || saved === 'en' ? saved : null;
  } catch {
    return null;
  }
})();
// Keep on-demand historical sessions across full-scan broadcasts so viewing a >24h
// idle conversation does not flicker to zero whenever computeStats trims sessions.
const pinnedSessionIds = new Set();
const MAX_PINNED_SESSIONS = 8;

function pinSessionId(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return;
  if (pinnedSessionIds.has(sessionId)) {
    pinnedSessionIds.delete(sessionId);
  }
  pinnedSessionIds.add(sessionId);
  while (pinnedSessionIds.size > MAX_PINNED_SESSIONS) {
    const oldest = pinnedSessionIds.values().next().value;
    pinnedSessionIds.delete(oldest);
  }
}

function attachPinnedSessions(stats) {
  if (!stats || typeof stats !== 'object' || pinnedSessionIds.size === 0) return;
  if (!stats.sessions) stats.sessions = {};
  for (const sId of Array.from(pinnedSessionIds)) {
    if (stats.sessions[sId]) continue;
    let summary = null;
    if (readSingleSession) {
      try {
        summary = readSingleSession(sId);
      } catch (e) {}
    }
    if (!summary && lastStats && lastStats.sessions && lastStats.sessions[sId]) {
      summary = lastStats.sessions[sId];
    }
    if (summary) {
      stats.sessions[sId] = summary;
    } else {
      pinnedSessionIds.delete(sId);
    }
  }
}

// Bundle injection re-runs on every window load and navigation; sources are cached
// keyed by file identity so repeats serve from memory while a rebuilt bundle
// (dev-bundle.path redirect) still invalidates through its mtime/size change.
let bundleCodeCache = { path: null, mtimeMs: 0, size: 0, code: null };
let zhPackCodeCache = { path: null, mtimeMs: 0, size: 0, code: null };

function resolveBundleCandidatePaths() {
  const candidates = [];
  try {
    const redirectFile = getDevBundlePathFile();
    if (fs.existsSync(redirectFile)) {
      const devPath = fs.readFileSync(redirectFile, 'utf8').trim();
      if (devPath && fs.existsSync(devPath)) candidates.push(devPath);
    }
  } catch (e) {}
  candidates.push(path.join(__dirname, 'antigravity-stats-bundle.js'));
  return candidates;
}

// The zh-pack rides in the same directory as whichever main bundle resolves (dev
// redirect target or the patched asar layout), falling back to this script's dir.
function resolveZhPackCandidatePaths() {
  const candidates = [];
  for (const mainPath of resolveBundleCandidatePaths()) {
    try {
      if (fs.statSync(mainPath).isFile()) {
        candidates.push(path.join(path.dirname(mainPath), contract.ZH_PACK_FILE));
        break;
      }
    } catch (e) {}
  }
  candidates.push(path.join(__dirname, contract.ZH_PACK_FILE));
  return candidates;
}

function readInjectableCode(candidates, cache) {
  for (const filePath of candidates) {
    try {
      const stat = fs.statSync(filePath);
      if (cache.path === filePath && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
        return cache.code;
      }
      const code = fs.readFileSync(filePath, 'utf8');
      if (!code || code.length <= 50) continue;
      Object.assign(cache, { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, code });
      return code;
    } catch (e) {}
  }
  return null;
}

function getBundleCode() {
  return readInjectableCode(resolveBundleCandidatePaths(), bundleCodeCache);
}

function getZhPackCode() {
  return readInjectableCode(resolveZhPackCandidatePaths(), zhPackCodeCache);
}

function resolveWebContents(target) {
  if (!target || typeof target !== 'object') return null;
  if (typeof target.isDestroyed === 'function' && target.isDestroyed()) return null;
  // Antigravity 2.31.2+ hosts the Hub UI in a WebContentsView inside BaseWindow,
  // while older builds used BrowserWindow. Accept either WebContents or BrowserWindow.
  const wc = typeof target.getURL === 'function' ? target : target.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return null;
  if (typeof wc.getURL !== 'function') return null;
  return wc;
}

function isAntigravityMainWindow(target) {
  const wc = resolveWebContents(target);
  if (!wc) return false;
  if (typeof wc.getType === 'function' && wc.getType() === 'webview') return false;
  const url = wc.getURL() || '';
  return url.startsWith('https://127.0.0.1:') || url.startsWith('http://127.0.0.1:') ||
         url.startsWith('https://localhost:') || url.startsWith('http://localhost:');
}

function getAllCandidateWebContents() {
  const seen = new Set();
  const list = [];
  if (webContents && typeof webContents.getAllWebContents === 'function') {
    for (const wc of webContents.getAllWebContents()) {
      const resolved = resolveWebContents(wc);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        list.push(resolved);
      }
    }
  }
  if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
    for (const win of BrowserWindow.getAllWindows()) {
      const resolved = resolveWebContents(win);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        list.push(resolved);
      }
    }
  }
  return list;
}

async function injectStatsIntoWindow(target) {
  const wc = resolveWebContents(target);
  if (!wc || !isAntigravityMainWindow(wc)) return;
  try {
    const bundleCode = getBundleCode();
    if (!bundleCode) return;
    // Optional Chinese pack must run before the bundle so its globals are in place
    // when the UI's i18n fallback chain first reads them. Missing file = English UI.
    const zhPackCode = getZhPackCode();

    if (!lastStats && computeStats) {
      try {
        lastStats = computeStats(true);
      } catch (e) {
        debugWarn('[TokenStats Loader] Initial computeStats error:', e);
      }
    }

    let injectedFeatures = {};
    try {
      injectedFeatures = require('./contract.json').features || {};
    } catch (e) {}

    const rawPrefs = typeof readPreferences === 'function' ? readPreferences() : {};
    const uiPrefs = rawPrefs && rawPrefs.ui && typeof rawPrefs.ui === 'object' && !Array.isArray(rawPrefs.ui)
      ? rawPrefs.ui
      : {};

    const accountsState = typeof getAccountsStateSnapshot === 'function'
      ? getAccountsStateSnapshot()
      : { activeAccountKey: null, accounts: [] };

    const statsPayload = (lastStats && lastStats.kpis) ? JSON.stringify(lastStats) : 'null';
    const setupScript = `
      (() => {
        const stats = ${statsPayload};
        if (stats) {
          window.${contract.WINDOW_STATS} = stats;
        }
        window.${contract.WINDOW_STATS_FEATURES} = ${JSON.stringify(injectedFeatures)};
        window.${contract.WINDOW_PREFS} = ${JSON.stringify(uiPrefs)};
        window.${contract.WINDOW_ACCOUNTS} = ${JSON.stringify(accountsState)};
        window.${contract.WINDOW_REQUEST_SYNC} = (sessionId) => {
          if (window.${contract.WINDOW_SYNC_BRIDGE} && typeof window.${contract.WINDOW_SYNC_BRIDGE}.requestSync === 'function') {
            window.${contract.WINDOW_SYNC_BRIDGE}.requestSync(sessionId).catch(() => {});
          }
          window.dispatchEvent(new CustomEvent('${contract.EVENT_REQUEST_SYNC}', { detail: { sessionId } }));
        };
        return true;
      })()
    `;
    await wc.executeJavaScript(setupScript);
    if (zhPackCode) {
      await wc.executeJavaScript(zhPackCode);
    }
    await wc.executeJavaScript(bundleCode);

    const postScript = `
      (() => {
        if (window.${contract.WINDOW_STATS}) {
          window.dispatchEvent(new CustomEvent('${contract.EVENT_STATS_UPDATED}', { detail: window.${contract.WINDOW_STATS} }));
        }
        return true;
      })()
    `;
    await wc.executeJavaScript(postScript);
    try {
      const { version } = require('./contract.json');
      const effectiveVersion = process.env.ANTITOKEN_TEST_CURRENT_VERSION || version;
      require('./update-checker.cjs').startUpdateChecks(electron, effectiveVersion);
    } catch (error) {
      debugWarn('[TokenStats Update] Could not start update checks:', error.message);
    }
  } catch (err) {
    // Window may have navigated, reloaded, or closed
  }
}

function isSwarmBoardFrame(frame) {
  if (!frame || typeof frame.url !== 'string') return false;
  if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return false;
  return frame.url.startsWith('plugin://swarm--swarm_board');
}

function getSwarmBoardFrames(wc) {
  const frames = wc?.mainFrame?.framesInSubtree;
  if (!Array.isArray(frames)) return [];
  return frames.filter(isSwarmBoardFrame);
}

async function injectI18nIntoSwarmFrame(frame) {
  if (!isSwarmBoardFrame(frame)) return;
  try {
    const zhPackCode = getZhPackCode();
    if (!zhPackCode) return;
    if (injectedSwarmFrames.has(frame)) {
      if (currentUiLanguage) {
        await frame.executeJavaScript(`window.${contract.WINDOW_FRAME_I18N}?.setLanguage(${JSON.stringify(currentUiLanguage)})`);
      }
      return;
    }
    injectedSwarmFrames.add(frame);
    if (currentUiLanguage) {
      await frame.executeJavaScript(`window.${contract.WINDOW_FRAME_LANG} = ${JSON.stringify(currentUiLanguage)};`);
    }
    await frame.executeJavaScript(zhPackCode);
  } catch (err) {
    debugWarn('[TokenStats Loader] Swarm frame i18n inject error:', err?.message || err);
  }
}

function broadcastUiLanguageToFrames(lang) {
  if (lang !== 'zh' && lang !== 'en') return;
  currentUiLanguage = lang;
  for (const wc of getAllCandidateWebContents()) {
    if (!isAntigravityMainWindow(wc)) continue;
    for (const frame of getSwarmBoardFrames(wc)) {
      if (injectedSwarmFrames.has(frame)) {
        frame.executeJavaScript(`window.${contract.WINDOW_FRAME_I18N}?.setLanguage(${JSON.stringify(lang)})`).catch(() => {});
      } else {
        injectI18nIntoSwarmFrame(frame);
      }
    }
  }
}

function hookWindow(target) {
  const wc = resolveWebContents(target);
  if (!wc || hookedWindows.has(wc)) return;
  if (typeof wc.getType === 'function' && wc.getType() === 'webview') return;
  hookedWindows.add(wc);

  if (typeof wc.on === 'function') {
    wc.on('did-finish-load', () => {
      injectStatsIntoWindow(wc);
      for (const frame of getSwarmBoardFrames(wc)) {
        injectI18nIntoSwarmFrame(frame);
      }
    });
    wc.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame) return;
      try {
        const frame = electron?.webFrameMain?.fromId?.(frameProcessId, frameRoutingId);
        if (frame && isSwarmBoardFrame(frame)) {
          injectI18nIntoSwarmFrame(frame);
        } else {
          for (const f of getSwarmBoardFrames(wc)) injectI18nIntoSwarmFrame(f);
        }
      } catch {}
    });

    if (isAntigravityMainWindow(wc) && typeof wc.isLoading === 'function' && !wc.isLoading()) {
      injectStatsIntoWindow(wc);
      for (const frame of getSwarmBoardFrames(wc)) {
        injectI18nIntoSwarmFrame(frame);
      }
    }
  }
}

function broadcastUiPrefs(uiPrefs) {
  const safePrefs = uiPrefs && typeof uiPrefs === 'object' && !Array.isArray(uiPrefs) ? uiPrefs : {};
  const script = `
    (() => {
      window.${contract.WINDOW_PREFS} = ${JSON.stringify(safePrefs)};
      window.dispatchEvent(new CustomEvent('${contract.EVENT_PREFS_UPDATED}', { detail: window.${contract.WINDOW_PREFS} }));
      return true;
    })()
  `;
  for (const wc of getAllCandidateWebContents()) {
    if (isAntigravityMainWindow(wc)) {
      try {
        wc.executeJavaScript(script).catch(() => {});
      } catch (e) {}
    }
  }
}

function broadcastAccountsState(accountsState) {
  const safeState = accountsState && typeof accountsState === 'object'
    ? accountsState
    : { activeAccountKey: null, accounts: [] };
  const script = `
    (() => {
      window.${contract.WINDOW_ACCOUNTS} = ${JSON.stringify(safeState)};
      window.dispatchEvent(new CustomEvent('${contract.EVENT_ACCOUNTS_UPDATED}', { detail: window.${contract.WINDOW_ACCOUNTS} }));
      return true;
    })()
  `;
  for (const wc of getAllCandidateWebContents()) {
    if (isAntigravityMainWindow(wc)) {
      try {
        wc.executeJavaScript(script).catch(() => {});
      } catch (e) {}
    }
  }
}

function broadcastStats(stats) {
  if (!stats || !stats.kpis) return;
  attachPinnedSessions(stats);
  lastStats = stats;
  const script = `
    (() => {
      const nextStats = ${JSON.stringify(stats)};
      const prevSessions = window.${contract.WINDOW_STATS} && window.${contract.WINDOW_STATS}.sessions;
      const pathname = typeof window !== 'undefined' && window.location && window.location.pathname
        ? window.location.pathname
        : '';
      const match = pathname.match(/\\/c\\/([a-zA-Z0-9_-]+)/) || pathname.match(/\\/forked\\/[a-zA-Z0-9_-]+\\/([a-zA-Z0-9_-]+)/);
      const activeIds = new Set();
      if (match && match[1]) activeIds.add(match[1]);
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]').forEach((el) => {
          const cid = el.getAttribute('data-cascade-id');
          if (cid && cid !== 'conversation') activeIds.add(cid);
        });
      }
      if (prevSessions) {
        for (const activeId of activeIds) {
          if (prevSessions[activeId] && (!nextStats.sessions || !nextStats.sessions[activeId])) {
            if (!nextStats.sessions) nextStats.sessions = {};
            nextStats.sessions[activeId] = prevSessions[activeId];
          }
        }
      }
      window.${contract.WINDOW_STATS} = nextStats;
      window.dispatchEvent(new CustomEvent('${contract.EVENT_STATS_UPDATED}', { detail: window.${contract.WINDOW_STATS} }));
      return true;
    })()
  `;
  for (const wc of getAllCandidateWebContents()) {
    if (isAntigravityMainWindow(wc)) {
      try {
        wc.executeJavaScript(script).catch(() => {});
      } catch (e) {}
    }
  }
}

function broadcastSessionUpdate(sessionId, sessionData) {
  if (!sessionId || !sessionData) return;
  const script = `
    (() => {
      if (!window.${contract.WINDOW_STATS}) window.${contract.WINDOW_STATS} = { sessions: {} };
      if (!window.${contract.WINDOW_STATS}.sessions) window.${contract.WINDOW_STATS}.sessions = {};
      window.${contract.WINDOW_STATS}.sessions[${JSON.stringify(sessionId)}] = ${JSON.stringify(sessionData)};
      window.dispatchEvent(new CustomEvent('${contract.EVENT_STATS_UPDATED}', { detail: window.${contract.WINDOW_STATS} }));
      return true;
    })()
  `;
  for (const wc of getAllCandidateWebContents()) {
    if (isAntigravityMainWindow(wc)) {
      try {
        wc.executeJavaScript(script).catch(() => {});
      } catch (e) {}
    }
  }
}

// Single-session reads are cheap (~25ms); the full 400+ DB rescan is not, so a running task must
// never trigger one per model call. Full scans are throttled, the pill is fed by pushSessionUpdate.
function pushSessionUpdate(sessionId, visited) {
  const seen = visited instanceof Set ? visited : new Set();
  if (!readSingleSession || !sessionId || seen.has(sessionId)) return;
  seen.add(sessionId);
  try {
    const single = readSingleSession(sessionId);
    if (!single) return;
    pinSessionId(sessionId);
    if (!lastStats) lastStats = { kpis: {}, sessions: {} };
    if (!lastStats.sessions) lastStats.sessions = {};
    lastStats.sessions[sessionId] = single;
    broadcastSessionUpdate(sessionId, single);
    const rootId = single.swarmRootId || single.parentSessionId;
    if (rootId && !seen.has(rootId)) {
      pushSessionUpdate(rootId, seen);
    }
  } catch (e) {}
}

function scheduleSessionPush(sessionId) {
  pendingSessionIds.add(sessionId);
  if (sessionTimer) return;
  sessionTimer = setTimeout(() => {
    sessionTimer = null;
    const ids = Array.from(pendingSessionIds);
    pendingSessionIds.clear();
    for (const id of ids) {
      pushSessionUpdate(id);
    }
  }, 150);
}

function schedulePush(reason) {
  pendingReason = pendingReason || reason;
  if (pushInFlight) pendingAfterFlight = true;
  if (debounceTimer) return;
  const sinceLastScan = Date.now() - lastFullScanAt;
  debounceTimer = setTimeout(() => flush('debounce'), Math.max(400, FULL_SCAN_MIN_GAP_MS - sinceLastScan));
}

function flush(trigger = 'scheduled') {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (!pendingReason && !pendingAfterFlight && trigger !== 'ipc-request' && trigger !== 'flush' && trigger !== 'init') return;
  if (pushInFlight) {
    pendingAfterFlight = true;
    return;
  }

  const reason = pendingReason || trigger;
  pendingReason = null;
  pendingAfterFlight = false;
  pushInFlight = true;

  try {
    if (!computeStats) return;
    const freshStats = computeStats(true);
    lastFullScanAt = Date.now();
    if (freshStats && freshStats.kpis) {
      lastStats = freshStats;
      broadcastStats(freshStats);

      if (freshStats.meta?.hasStaleSessions) {
        if (retryBusyTimer) clearTimeout(retryBusyTimer);
        retryBusyTimer = setTimeout(() => {
          retryBusyTimer = null;
          schedulePush('retry-after-busy');
        }, 2500);
      } else if (retryBusyTimer) {
        clearTimeout(retryBusyTimer);
        retryBusyTimer = null;
      }
    }
  } catch (err) {
    debugWarn('[TokenStats Loader] computeStats error:', err);
  } finally {
    pushInFlight = false;
    if (pendingAfterFlight || pendingReason) {
      pendingAfterFlight = false;
      flush('after-flight');
    }
  }
}

function setupWatchers() {
  for (const w of watchers) {
    try { w.close(); } catch (e) {}
  }
  watchers = [];

  const agDir = process.env.ANTIGRAVITY_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const convDir = path.join(agDir, 'conversations');
  const brainDir = path.join(agDir, 'brain');

  if (fs.existsSync(convDir)) {
    try {
      const convWatcher = fs.watch(convDir, (eventType, filename) => {
        if (!filename || filename.endsWith('.db') || filename.endsWith('.db-wal') || filename.endsWith('.db-shm')) {
          // The changed file names the session, so the pill updates within ~150ms of every
          // completed model call instead of waiting for the throttled full rescan.
          const match = /^(.+?)\.db(?:-(?:wal|shm))?$/.exec(filename || '');
          if (match) scheduleSessionPush(match[1]);
          schedulePush(`conv:${filename || eventType}`);
        }
      });
      watchers.push(convWatcher);
    } catch (e) {
      debugWarn('[TokenStats Loader] Failed to watch conversations dir:', e.message);
    }
  }

  if (fs.existsSync(brainDir)) {
    try {
      const brainWatcher = fs.watch(brainDir, { recursive: true }, (eventType, filename) => {
        if (!filename || filename.includes('transcript.jsonl') || filename.endsWith('members.json')) {
          if (filename && filename.endsWith('members.json')) {
            const rootId = filename.split(/[\\/]/)[0];
            if (rootId) scheduleSessionPush(rootId);
          }
          schedulePush(`brain:${filename || eventType}`);
        }
      });
      watchers.push(brainWatcher);
    } catch (e) {}
  }
}

function init() {
  if (!ipcMain || !app) return;

  try {
    ipcMain.removeHandler(contract.IPC_REQUEST_SYNC);
  } catch (e) {}
  try {
    ipcMain.handle(contract.IPC_REQUEST_SYNC, async (event, payload) => {
      if (payload && typeof payload === 'object' && payload.action === contract.IPC_ACTION_ACCOUNT_OBSERVE) {
        if (event && event.sender && !isAntigravityMainWindow(event.sender)) {
          return { success: false, error: 'Unauthorized sender' };
        }
        if (typeof recordAccountObservation !== 'function') {
          return { success: false, error: 'Attribution unavailable' };
        }
        try {
          const res = recordAccountObservation(payload.observation);
          if (!res.ignored && res.state && (res.changed || res.snapshotChanged !== false)) {
            broadcastAccountsState(res.state);
          }
          if (res.changed) {
            schedulePush('account-changed');
          }
          return { success: true, ...res };
        } catch (err) {
          return { success: false, error: err?.message || String(err) };
        }
      }

      if (payload && typeof payload === 'object' && payload.action === contract.IPC_ACTION_SET_ACCOUNT_ALIAS) {
        if (event && event.sender && !isAntigravityMainWindow(event.sender)) {
          return { success: false, error: 'Unauthorized sender' };
        }
        if (typeof setAccountAlias !== 'function') {
          return { success: false, error: 'Attribution unavailable' };
        }
        try {
          const state = setAccountAlias(payload.accountKey, payload.alias);
          if (!state) return { success: false, error: 'Account not found' };
          broadcastAccountsState(state);
          return { success: true, state };
        } catch (err) {
          return { success: false, error: err?.message || String(err) };
        }
      }

      if (payload && typeof payload === 'object' && payload.action === contract.IPC_ACTION_SET_UI_LANG) {
        if (event && event.sender && !isAntigravityMainWindow(event.sender)) {
          return { success: false, error: 'Unauthorized sender' };
        }
        const lang = payload.lang;
        if (lang !== 'zh' && lang !== 'en') {
          return { success: false, error: 'Invalid language' };
        }
        try {
          if (typeof updateUiPreference === 'function') {
            updateUiPreference('language', lang);
          }
        } catch {}
        broadcastUiLanguageToFrames(lang);
        return { success: true, lang };
      }

      if (payload && typeof payload === 'object' && payload.action === 'open-proxy-logs') {
        try {
          let pm = null;
          for (const p of ['./proxy-manager.cjs', '../../../scripts/proxy-manager.cjs']) {
            try { pm = require(p); break; } catch {}
          }
          if (pm && electron?.shell && typeof electron.shell.openPath === 'function') {
            const desktopStatus = pm.getTargetStatus('desktop', undefined, { nonBlocking: true });
            const logDir = desktopStatus?.logDir || pm.resolveProxyLogDir(desktopStatus?.dir, desktopStatus?.installed);
            if (logDir && fs.existsSync(logDir)) {
              const openErr = await electron.shell.openPath(logDir);
              return { success: !openErr, logDir, error: openErr || undefined };
            }
          }
        } catch (err) {
          return { success: false, error: err?.message || String(err) };
        }
        return { success: false };
      }

      const sessionId = payload?.sessionId || (typeof payload === 'string' ? payload : null);
      // Session-scoped requests keep their promise: one DB read, no full rescan. Only the
      // dashboard (no sessionId) needs the whole aggregate refreshed.
      if (sessionId) {
        pinSessionId(sessionId);
        pushSessionUpdate(sessionId);
        return { success: true };
      }
      if (!lastStats || Date.now() - lastFullScanAt >= FULL_SCAN_MIN_GAP_MS) {
        flush('ipc-request');
      } else {
        schedulePush('ipc-request');
      }
      return { success: true };
    });
  } catch (e) {
    debugWarn('[TokenStats Loader] ipcMain.handle error:', e);
  }

  app.on('web-contents-created', (_event, contents) => {
    hookWindow(contents);
  });

  app.on('browser-window-created', (_event, win) => {
    hookWindow(win);
  });

  if (typeof app.isReady === 'function' && app.isReady()) {
    getAllCandidateWebContents().forEach(hookWindow);
  } else if (typeof app.whenReady === 'function') {
    app.whenReady().then(() => {
      getAllCandidateWebContents().forEach(hookWindow);
    });
  }

  if (!quitHookRegistered && typeof app.on === 'function') {
    quitHookRegistered = true;
    app.on('before-quit', () => {
      try { flushAttributionStores?.(); } catch {}
    });
  }

  setupWatchers();
  schedulePush('init');
}

if (electron && electron.app) {
  init();
}

module.exports = {
  init,
  isAntigravityMainWindow,
  schedulePush,
  broadcastUiPrefs,
  broadcastStats,
  broadcastSessionUpdate,
  pushSessionUpdate,
  getBundleCode,
  getZhPackCode,
  resolveZhPackCandidatePaths,
  setupWatchers,
  flush,
  getDevBundlePathFile,
  injectStatsIntoWindow,
  hookWindow,
};
