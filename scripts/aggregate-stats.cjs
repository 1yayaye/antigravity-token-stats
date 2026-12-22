const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// Data root resolution order: explicit argument > ANTIGRAVITY_DATA_DIR > %USERPROFILE%/.gemini/antigravity,
// falling back to the repo mock-data tree only when the default directory does not exist yet.
function resolveAntigravityDir(explicitDir) {
  if (explicitDir) return explicitDir;
  if (process.env.ANTIGRAVITY_DATA_DIR) return process.env.ANTIGRAVITY_DATA_DIR;
  const defaultDir = path.join(os.homedir(), '.gemini', 'antigravity');
  if (!fs.existsSync(defaultDir)) {
    const localMock = path.join(__dirname, '..', 'mock-data');
    if (fs.existsSync(localMock)) return localMock;
  }
  return defaultDir;
}

// Run state is owned by the host's summaries DB; the UI uses the same field. Unknown => idle,
// so a schema change can only lose the "generating" hint, never fabricate token numbers.
//
// The 1s pill heartbeat re-reads the active session, and every read used to re-open and scan
// this DB. A fingerprint-guarded snapshot (db + wal, so any host write invalidates) reduces
// the repeat cost to one statSync; the short TTL is a safety net for coarse-mtime filesystems.
// A failed read is not cached: a transient lock must not pin a stale run state.
const RUNNING_SNAPSHOT_TTL_MS = 1500;
let summariesSnapshot = null; // { path, fingerprint, running, titles, parents, agentNames, childrenByRoot, swarmRosters, at }

function normalizeSummaryTitle(title, preview) {
  const raw = (typeof title === 'string' && title.trim())
    ? title
    : (typeof preview === 'string' && preview.trim() ? preview : '');
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return collapsed.length > 120 ? `${collapsed.slice(0, 119)}…` : collapsed;
}

function resolveHierarchyRoot(sessionId, parents) {
  let cur = sessionId;
  const visited = new Set();
  for (let depth = 0; depth < 12; depth++) {
    if (!cur || visited.has(cur)) break;
    visited.add(cur);
    const parent = parents.get(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return cur;
}

function readSwarmRosters(dataDir, parents, agentNames) {
  const swarmRosters = new Map();
  const brainDir = path.join(dataDir, 'brain');
  if (!fs.existsSync(brainDir)) return swarmRosters;
  let folders = [];
  try {
    folders = fs.readdirSync(brainDir);
  } catch {
    return swarmRosters;
  }
  for (const folder of folders) {
    const membersPath = path.join(brainDir, folder, '.system_generated', 'swarm', 'members.json');
    if (!fs.existsSync(membersPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
      const rawMembers = parsed && typeof parsed.members === 'object' && parsed.members ? parsed.members : {};
      const membersBySessionId = new Map();
      for (const [memberName, info] of Object.entries(rawMembers)) {
        const mId = typeof info?.conversation_id === 'string' ? info.conversation_id.trim() : '';
        if (!mId) continue;
        const role = info.role === 'coordinator' || mId === folder ? 'coordinator' : 'worker';
        membersBySessionId.set(mId, {
          name: memberName,
          role,
          killed: Boolean(info.killed),
          modelName: typeof info.model === 'string' ? info.model : '',
        });
        if (mId !== folder && !parents.has(mId)) {
          parents.set(mId, folder);
        }
        if (role !== 'coordinator' && !agentNames.has(mId)) {
          agentNames.set(mId, memberName);
        }
      }
      const title = typeof parsed?.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null;
      swarmRosters.set(folder, { title, membersBySessionId });
    } catch {}
  }
  return swarmRosters;
}

function buildHierarchyIndex(parents, swarmRosters) {
  const childrenByRoot = new Map();
  const allIds = new Set([...parents.keys(), ...swarmRosters.keys()]);
  for (const id of allIds) {
    const rootId = resolveHierarchyRoot(id, parents);
    if (!rootId || rootId === id) continue;
    let set = childrenByRoot.get(rootId);
    if (!set) {
      set = new Set();
      childrenByRoot.set(rootId, set);
    }
    set.add(id);
  }
  return childrenByRoot;
}

function readConversationSummaries(dataDir) {
  const empty = {
    running: new Set(),
    titles: new Map(),
    parents: new Map(),
    agentNames: new Map(),
    childrenByRoot: new Map(),
    swarmRosters: new Map(),
  };
  const summaryPath = path.join(dataDir, 'conversation_summaries.db');
  const hasSummaryDb = fs.existsSync(summaryPath);

  let fingerprint = null;
  if (hasSummaryDb) {
    try {
      fingerprint = getFileFingerprint(summaryPath, true);
    } catch {
      return empty;
    }
  }
  const cached = summariesSnapshot;
  if (cached && cached.dataDir === dataDir
    && ((!hasSummaryDb && !cached.hasSummaryDb) || (hasSummaryDb && cached.hasSummaryDb && fingerprintsEqual(cached.fingerprint, fingerprint)))
    && Date.now() - cached.at < RUNNING_SNAPSHOT_TTL_MS) {
    return {
      running: cached.running,
      titles: cached.titles,
      parents: cached.parents,
      agentNames: cached.agentNames,
      childrenByRoot: cached.childrenByRoot,
      swarmRosters: cached.swarmRosters,
    };
  }

  const running = new Set();
  const titles = new Map();
  const parents = new Map();
  const agentNames = new Map();

  let db = null;
  try {
    if (hasSummaryDb) {
      db = new DatabaseSync(summaryPath, { readOnly: true });
      const columns = new Set(
        db.prepare('PRAGMA table_info(conversation_summaries)').all().map(col => col.name)
      );
      const selectCols = ['conversation_id', 'status', 'not_fully_idle'];
      const hasTitle = columns.has('title');
      const hasPreview = columns.has('preview');
      const hasParent = columns.has('parent_conversation_id');
      const hasAgentName = columns.has('agent_name');
      if (hasTitle) selectCols.push('title');
      if (hasPreview) selectCols.push('preview');
      if (hasParent) selectCols.push('parent_conversation_id');
      if (hasAgentName) selectCols.push('agent_name');

      for (const row of db.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`).all()) {
        if (row.status !== 'CASCADE_RUN_STATUS_IDLE' || Number(row.not_fully_idle) === 1) {
          running.add(row.conversation_id);
        }
        if (hasTitle || hasPreview) {
          const normalized = normalizeSummaryTitle(row.title, row.preview);
          if (normalized) titles.set(row.conversation_id, normalized);
        }
        if (hasParent && typeof row.parent_conversation_id === 'string') {
          const pId = row.parent_conversation_id.trim();
          if (pId && pId !== row.conversation_id) parents.set(row.conversation_id, pId);
        }
        if (hasAgentName && typeof row.agent_name === 'string') {
          const aName = row.agent_name.trim();
          if (aName) agentNames.set(row.conversation_id, aName);
        }
      }

      const hasParentsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_parents'").get();
      if (hasParentsTable) {
        for (const row of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) {
          if (row.conversation_id && row.parent_id && row.conversation_id !== row.parent_id && !parents.has(row.conversation_id)) {
            parents.set(row.conversation_id, row.parent_id);
          }
        }
      }
    }

    const swarmRosters = readSwarmRosters(dataDir, parents, agentNames);
    const childrenByRoot = buildHierarchyIndex(parents, swarmRosters);
    summariesSnapshot = {
      dataDir,
      hasSummaryDb,
      path: summaryPath,
      fingerprint,
      running,
      titles,
      parents,
      agentNames,
      childrenByRoot,
      swarmRosters,
      at: Date.now(),
    };
    return { running, titles, parents, agentNames, childrenByRoot, swarmRosters };
  } catch (err) {
    // Summaries DB busy/locked while the host writes: treat everything as idle. Keep the
    // previous snapshot so a lock does not turn every heartbeat tick into a fresh open.
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  const swarmRosters = readSwarmRosters(dataDir, parents, agentNames);
  const childrenByRoot = buildHierarchyIndex(parents, swarmRosters);
  return { running, titles, parents, agentNames, childrenByRoot, swarmRosters };
}

function readSessionTitle(sessionId, dataDir) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) return null;
  return readConversationSummaries(resolveAntigravityDir(dataDir)).titles.get(sessionId) || null;
}

// In-memory incremental cache for unmodified databases
const dbCache = new Map();
const transcriptCache = new Map();
let lastScanTime = 0;
let lastAggregatedStats = null;
let lastAggregatedDir = null;
const FAST_SCAN_TTL = 300; // 300ms throttle for back-to-back incremental calls
const PERSIST_CACHE_VERSION = 15;
const CACHE_FLUSH_DELAY_MS = 50;
const CACHE_LOCK_MAX_AGE_MS = 10000;
let cacheDirty = false;
let cacheFlushTimer = null;
let cacheWarningLogged = false;

// --- Account Attribution Fact Store (independent of rebuildable stats-cache) ---
const ATTRIBUTION_STORE_VERSION = 2;
const ATTRIBUTION_FLUSH_DELAY_MS = 150;
const MAX_ATTRIBUTION_TIMELINE_SEGMENTS = 2000;
const MAX_ATTRIBUTION_TIMELINE_AGE_MS = 180 * 86400000;
const MAX_OBSERVATION_FUTURE_SKEW_MS = 5 * 60_000;
const VALID_TIERS = new Set(['free', 'pro', 'ultra_5x', 'ultra_20x']);
const attributionStores = new Map(); // filePath -> { data, dirty, flushTimer }
let activeAccountState = { accountKey: null, confirmedAtMs: 0, lastObservedAtMs: 0, segmentIndex: -1 };

function getAttributionFilePath(dataDir) {
  if (process.env.ANTIGRAVITY_ATTRIBUTION_PATH) return process.env.ANTIGRAVITY_ATTRIBUTION_PATH;
  const stateDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'AntiToken')
    : path.join(os.homedir(), '.antigravity-token-stats');
  const normalized = normalizePath(dataDir ?? resolveAntigravityDir());
  const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 8);
  const slug = normalized.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'root';
  return path.join(stateDir, `account-attribution-${slug}-${hash}.json`);
}

function createEmptyAttributionData() {
  return {
    version: ATTRIBUTION_STORE_VERSION,
    salt: crypto.randomBytes(16).toString('hex'),
    accounts: {},
    generations: {},
    timeline: [],
  };
}

function normalizeTimeline(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = [];
  for (const seg of raw) {
    if (!seg || typeof seg !== 'object') continue;
    const accountKey = seg.accountKey === null
      ? null
      : (typeof seg.accountKey === 'string' && seg.accountKey.trim() ? seg.accountKey.trim() : undefined);
    if (accountKey === undefined) continue;
    const startMs = Number(seg.startMs);
    const endMs = Number(seg.endMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) continue;
    valid.push({ accountKey, startMs, endMs });
  }
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const nonOverlapping = [];
  for (const seg of valid) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (prev && prev.endMs > seg.startMs) {
      prev.endMs = Math.max(prev.startMs, seg.startMs);
    }
    nonOverlapping.push(seg);
  }
  return nonOverlapping;
}

function appendOrExtendTimelineSegment(data, accountKey, observedAtMs) {
  if (!Array.isArray(data.timeline)) data.timeline = [];
  const idx = activeAccountState.segmentIndex;
  const current = idx >= 0 && idx < data.timeline.length ? data.timeline[idx] : null;
  if (current && current.accountKey === accountKey && observedAtMs >= current.startMs) {
    if (observedAtMs > current.endMs) current.endMs = observedAtMs;
    return idx;
  }
  // Align a fresh segment to the observed SQLite whole-second bucket so a single
  // observation without a follow-up heartbeat still matches its own second.
  const segStart = Math.floor(observedAtMs / 1000) * 1000;
  const segEnd = segStart + 1000;
  const last = data.timeline[data.timeline.length - 1];
  if (last && last.endMs > segStart) {
    last.endMs = Math.max(last.startMs, segStart);
  }
  data.timeline.push({ accountKey, startMs: segStart, endMs: segEnd });
  return data.timeline.length - 1;
}

function pruneAttributionTimeline(data, nowMs) {
  if (!Array.isArray(data.timeline) || data.timeline.length === 0) {
    activeAccountState.segmentIndex = -1;
    return;
  }
  const cutoffMs = nowMs - MAX_ATTRIBUTION_TIMELINE_AGE_MS;
  let dropCount = 0;
  while (
    dropCount < data.timeline.length - 1 &&
    (data.timeline.length - dropCount > MAX_ATTRIBUTION_TIMELINE_SEGMENTS || data.timeline[dropCount].endMs < cutoffMs)
  ) {
    dropCount++;
  }
  if (dropCount > 0) {
    data.timeline.splice(0, dropCount);
    activeAccountState.segmentIndex = activeAccountState.segmentIndex >= dropCount
      ? activeAccountState.segmentIndex - dropCount
      : -1;
  }
}

function lookupTimeline(timeline, tsMs) {
  if (!Array.isArray(timeline) || timeline.length === 0) return { matched: false };
  for (let i = timeline.length - 1; i >= 0; i--) {
    const seg = timeline[i];
    if (seg.startMs <= tsMs && tsMs < seg.endMs) {
      return { matched: true, accountKey: seg.accountKey };
    }
  }
  return { matched: false };
}

function sameQuotaBucket(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.displayName === b.displayName &&
    a.bucketId === b.bucketId &&
    a.remainingFraction === b.remainingFraction &&
    a.usedFraction === b.usedFraction &&
    a.resetTime === b.resetTime
  );
}

function sanitizeQuotaBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return undefined;
  const remainingFraction = Number(bucket.remainingFraction);
  const usedFraction = Number(bucket.usedFraction);
  if (!Number.isFinite(remainingFraction) || !Number.isFinite(usedFraction)) return undefined;
  return {
    displayName: typeof bucket.displayName === 'string' ? bucket.displayName.slice(0, 80) : '',
    bucketId: typeof bucket.bucketId === 'string' ? bucket.bucketId.slice(0, 80) : '',
    remainingFraction: Math.min(1, Math.max(0, remainingFraction)),
    usedFraction: Math.min(1, Math.max(0, usedFraction)),
    resetTime: typeof bucket.resetTime === 'string' ? bucket.resetTime : null,
  };
}

function maskEmailAddress(email) {
  const raw = typeof email === 'string' ? email.trim() : '';
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0) return undefined;
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1);
  if (!domain) return undefined;
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

function loadAttributionStore(dataDir) {
  const filePath = getAttributionFilePath(dataDir);
  const existing = attributionStores.get(filePath);
  if (existing) return { filePath, entry: existing };

  let data = null;
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const isSupportedVersion = parsed && (parsed.version === 1 || parsed.version === ATTRIBUTION_STORE_VERSION);
      if (isSupportedVersion && typeof parsed.salt === 'string' && parsed.salt.length >= 16) {
        data = {
          version: ATTRIBUTION_STORE_VERSION,
          salt: parsed.salt,
          accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
          generations: parsed.generations && typeof parsed.generations === 'object' ? parsed.generations : {},
          timeline: parsed.version >= 2 ? normalizeTimeline(parsed.timeline) : [],
        };
      }
    }
  } catch {}

  if (!data) data = createEmptyAttributionData();
  const entry = { data, dirty: false, flushTimer: null };
  attributionStores.set(filePath, entry);
  return { filePath, entry };
}

function flushAttributionStoreSync(filePath, entry) {
  if (!entry || !entry.dirty) return;
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const serialized = JSON.stringify(entry.data);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      fs.writeFileSync(filePath, serialized, 'utf8');
    }
    entry.dirty = false;
  } catch {}
}

function scheduleAttributionFlush(filePath, entry) {
  entry.dirty = true;
  if (process.env.ANTIGRAVITY_DISABLE_ATTRIBUTION_PERSIST === '1') return;
  if (entry.flushTimer) return;
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    flushAttributionStoreSync(filePath, entry);
  }, ATTRIBUTION_FLUSH_DELAY_MS);
  if (typeof entry.flushTimer.unref === 'function') entry.flushTimer.unref();
}

function hashAccountIdentity(identity, dataDir) {
  const normalized = typeof identity === 'string' ? identity.trim().toLowerCase() : '';
  if (!normalized) return null;
  const { entry } = loadAttributionStore(dataDir);
  return crypto.createHmac('sha256', entry.data.salt).update(normalized).digest('hex').slice(0, 12);
}

function getAccountsStateSnapshot(dataDir) {
  const { entry } = loadAttributionStore(dataDir);
  const accounts = Object.values(entry.data.accounts)
    .filter(a => a && typeof a.accountKey === 'string')
    .sort((a, b) => String(b.lastObservedAt || '').localeCompare(String(a.lastObservedAt || '')));
  return {
    activeAccountKey: activeAccountState.accountKey,
    accounts,
  };
}

function flushAttributionStores() {
  for (const [fp, entry] of attributionStores.entries()) {
    flushAttributionStoreSync(fp, entry);
  }
}

function recordAccountObservation(obs, dataDir) {
  const { filePath, entry } = loadAttributionStore(dataDir);
  const nowMs = Date.now();
  const observedAtMs = (obs && typeof obs.observedAtMs === 'number' && Number.isFinite(obs.observedAtMs))
    ? obs.observedAtMs
    : nowMs;

  // Reject future-skewed or out-of-order observations so stale multi-renderer events cannot roll back state.
  if (
    observedAtMs > nowMs + MAX_OBSERVATION_FUTURE_SKEW_MS ||
    (activeAccountState.lastObservedAtMs > 0 && observedAtMs < activeAccountState.lastObservedAtMs)
  ) {
    return {
      accountKey: activeAccountState.accountKey,
      changed: false,
      snapshotChanged: false,
      ignored: true,
      state: getAccountsStateSnapshot(dataDir),
    };
  }

  if (!obs || obs.loggedOut === true) {
    const changed = activeAccountState.accountKey !== null;
    const segIdx = appendOrExtendTimelineSegment(entry.data, null, observedAtMs);
    activeAccountState = { accountKey: null, confirmedAtMs: 0, lastObservedAtMs: observedAtMs, segmentIndex: segIdx };
    pruneAttributionTimeline(entry.data, nowMs);
    entry.dirty = true;
    flushAttributionStoreSync(filePath, entry);
    return { accountKey: null, changed, snapshotChanged: changed, state: getAccountsStateSnapshot(dataDir) };
  }

  // Prefer main-process salted HMAC from email over caller-supplied accountKey.
  let accountKey = null;
  if (typeof obs.email === 'string' && obs.email.trim()) {
    accountKey = hashAccountIdentity(obs.email, dataDir);
  } else if (typeof obs.accountKey === 'string' && obs.accountKey.trim()) {
    accountKey = obs.accountKey.trim();
  }
  if (!accountKey) {
    return { accountKey: activeAccountState.accountKey, changed: false, snapshotChanged: false, state: getAccountsStateSnapshot(dataDir) };
  }

  const changed = activeAccountState.accountKey !== accountKey;
  const segIdx = appendOrExtendTimelineSegment(entry.data, accountKey, observedAtMs);
  activeAccountState = {
    accountKey,
    confirmedAtMs: changed ? observedAtMs : activeAccountState.confirmedAtMs,
    lastObservedAtMs: observedAtMs,
    segmentIndex: segIdx,
  };
  pruneAttributionTimeline(entry.data, nowMs);

  // Whitelist-only persistence: never persist raw email, description, or credentials.
  const prev = entry.data.accounts[accountKey] || { accountKey };
  const maskedEmail = (typeof obs.maskedEmail === 'string' && obs.maskedEmail.trim())
    ? obs.maskedEmail.trim().slice(0, 80)
    : (typeof obs.email === 'string' ? maskEmailAddress(obs.email) : prev.maskedEmail);
  const nextGemini = obs.weeklyGemini ? sanitizeQuotaBucket(obs.weeklyGemini) : prev.weeklyGemini;
  const nextClaude = obs.weeklyClaude ? sanitizeQuotaBucket(obs.weeklyClaude) : prev.weeklyClaude;
  const nextRecord = {
    accountKey,
    ...(prev.alias ? { alias: prev.alias } : {}),
    ...(maskedEmail ? { maskedEmail } : {}),
    ...(obs.tier && VALID_TIERS.has(obs.tier) ? { tier: obs.tier } : (prev.tier ? { tier: prev.tier } : {})),
    ...(typeof obs.rawTierName === 'string' && obs.rawTierName.trim()
      ? { rawTierName: obs.rawTierName.trim().slice(0, 64) }
      : (prev.rawTierName ? { rawTierName: prev.rawTierName } : {})),
    lastObservedAt: new Date(observedAtMs).toISOString(),
    ...(nextGemini ? { weeklyGemini: nextGemini } : {}),
    ...(nextClaude ? { weeklyClaude: nextClaude } : {}),
  };
  const snapshotChanged = changed ||
    prev.maskedEmail !== nextRecord.maskedEmail ||
    prev.tier !== nextRecord.tier ||
    prev.rawTierName !== nextRecord.rawTierName ||
    !sameQuotaBucket(prev.weeklyGemini, nextRecord.weeklyGemini) ||
    !sameQuotaBucket(prev.weeklyClaude, nextRecord.weeklyClaude);
  entry.data.accounts[accountKey] = nextRecord;
  entry.dirty = true;

  if (changed || snapshotChanged) {
    flushAttributionStoreSync(filePath, entry);
  } else {
    scheduleAttributionFlush(filePath, entry);
  }

  return { accountKey, changed, snapshotChanged, state: getAccountsStateSnapshot(dataDir) };
}

function setAccountAlias(accountKey, alias, dataDir) {
  if (!accountKey || typeof accountKey !== 'string') return null;
  const { filePath, entry } = loadAttributionStore(dataDir);
  const record = entry.data.accounts[accountKey];
  if (!record) return null;
  const cleaned = typeof alias === 'string' ? alias.trim().slice(0, 32) : '';
  if (cleaned) {
    record.alias = cleaned;
  } else {
    delete record.alias;
  }
  scheduleAttributionFlush(filePath, entry);
  return getAccountsStateSnapshot(dataDir);
}

function resolveGenerationAccountKey(sessionId, usage, tsMs, isExactTs, storeCtx) {
  const idxKey = typeof usage?.idx === 'number' && Number.isFinite(usage.idx) ? String(usage.idx) : null;
  if (!idxKey) return undefined;

  const { filePath, entry } = storeCtx;
  const sessionMap = entry.data.generations[sessionId];
  if (sessionMap && typeof sessionMap[idxKey] === 'string') {
    return sessionMap[idxKey];
  }

  if (isExactTs && typeof tsMs === 'number' && Number.isFinite(tsMs)) {
    const timelineHit = lookupTimeline(entry.data.timeline, tsMs);
    if (timelineHit.matched) {
      // Three-state match: a confirmed logged-out segment must block active-account fallback.
      if (timelineHit.accountKey === null) return undefined;
      if (!entry.data.generations[sessionId]) entry.data.generations[sessionId] = {};
      entry.data.generations[sessionId][idxKey] = timelineHit.accountKey;
      scheduleAttributionFlush(filePath, entry);
      return timelineHit.accountKey;
    }
  }

  // Conservative attribution: freeze only when an active account is confirmed and the
  // generation has an exact timestamp at or after that account's confirmation time.
  if (
    activeAccountState.accountKey &&
    isExactTs &&
    typeof tsMs === 'number' &&
    Number.isFinite(tsMs) &&
    tsMs >= activeAccountState.confirmedAtMs
  ) {
    if (!entry.data.generations[sessionId]) entry.data.generations[sessionId] = {};
    entry.data.generations[sessionId][idxKey] = activeAccountState.accountKey;
    scheduleAttributionFlush(filePath, entry);
    return activeAccountState.accountKey;
  }

  return undefined;
}

function resetAttributionRuntimeState() {
  for (const [fp, entry] of attributionStores.entries()) {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    flushAttributionStoreSync(fp, entry);
  }
  attributionStores.clear();
  activeAccountState = { accountKey: null, confirmedAtMs: 0, lastObservedAtMs: 0, segmentIndex: -1 };
}

function isPersistentCacheDisabled() {
  return process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE === '1';
}

// One cache file per data root: the desktop client (~/.gemini/antigravity) and the
// IDE extension (~/.gemini/antigravity-ide) run in separate processes and must never
// overwrite each other's snapshots. ANTIGRAVITY_STATS_CACHE_PATH is an explicit user
// override and stays a single exact path across roots.
function getCacheFilePath(dataDir) {
  if (process.env.ANTIGRAVITY_STATS_CACHE_PATH) return process.env.ANTIGRAVITY_STATS_CACHE_PATH;
  const stateDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'AntiToken')
    : path.join(os.homedir(), '.antigravity-token-stats');
  const normalized = normalizePath(dataDir ?? resolveAntigravityDir());
  const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 8);
  const slug = normalized.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'root';
  return path.join(stateDir, `stats-cache-${slug}-${hash}.json`);
}

function normalizePath(value) {
  return path.normalize(path.resolve(value));
}

function getFileFingerprint(filePath, includeWal = false) {
  const stat = fs.statSync(filePath);
  if (!includeWal) {
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  }

  let wal = null;
  try {
    const walStat = fs.statSync(`${filePath}-wal`);
    wal = { mtimeMs: walStat.mtimeMs, size: walStat.size };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { db: { mtimeMs: stat.mtimeMs, size: stat.size }, wal };
}

function fingerprintsEqual(left, right) {
  return Boolean(left && right) &&
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size &&
    (!left.db || (
      left.db.mtimeMs === right.db?.mtimeMs &&
      left.db.size === right.db?.size &&
      (left.wal?.mtimeMs || null) === (right.wal?.mtimeMs || null) &&
      (left.wal?.size || null) === (right.wal?.size || null)
    ));
}

function markCacheDirty() {
  if (isPersistentCacheDisabled()) return;
  cacheDirty = true;
  scheduleCacheFlush();
}

// Persistent-cache hydration happens once per data root, lazily on first use —
// a process that serves two roots (e.g. tests, multi-host tooling) must not mix
// snapshots.
const hydratedRoots = new Set();

function hydrateCacheFromDisk(dataDir) {
  if (isPersistentCacheDisabled()) return;
  if (hydratedRoots.has(normalizePath(dataDir))) return;
  hydratedRoots.add(normalizePath(dataDir));

  const cachePath = getCacheFilePath(dataDir);
  try {
    if (!fs.existsSync(cachePath)) return;
    const snapshot = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (snapshot.version !== PERSIST_CACHE_VERSION || normalizePath(snapshot.dataRoot) !== normalizePath(dataDir)) {
      return;
    }

    const conversationsDir = path.join(dataDir, 'conversations');
    for (const entry of Object.values(snapshot.dbs || {})) {
      if (!entry?.file || !entry.fingerprint || !entry.metrics) continue;
      const filePath = path.resolve(conversationsDir, entry.file);
      if (path.relative(conversationsDir, filePath).startsWith('..') || !filePath.endsWith('.db')) continue;
      dbCache.set(filePath, {
        ...entry.metrics,
        generationDates: entry.metrics.generationDates || [],
        generationTimestampsMs: entry.metrics.generationTimestampsMs || [],
        dailyTasks: new Map(entry.metrics.dailyTasks || []),
        duration: entry.metrics.duration || 0,
        fingerprint: entry.fingerprint,
        mtimeMs: entry.fingerprint.db?.mtimeMs,
      });
    }

    const brainDir = path.join(dataDir, 'brain');
    for (const entry of Object.values(snapshot.transcripts || {})) {
      if (!entry?.sessionId || !entry.fingerprint || !entry.metrics) continue;
      const transcriptPath = path.resolve(brainDir, entry.sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      if (path.relative(brainDir, transcriptPath).startsWith('..')) continue;
      const metrics = entry.metrics;
      transcriptCache.set(transcriptPath, {
        fingerprint: entry.fingerprint,
        mtimeMs: entry.fingerprint.mtimeMs,
        dailyMap: new Map(metrics.dailyMap || []),
        skills: new Set(metrics.skills || []),
        generationDates: metrics.generationDates || [],
        generationTimestampsMs: metrics.generationTimestampsMs || [],
        duration: metrics.duration || 0,
      });
    }
  } catch (err) {
    if (!cacheWarningLogged) {
      cacheWarningLogged = true;
      console.warn(`[Stats] Ignoring invalid persistent cache at ${cachePath}: ${err.message}`);
    }
  }
}

function serializeCache(dataDir) {
  const conversationsDir = path.join(dataDir, 'conversations');
  const brainDir = path.join(dataDir, 'brain');
  const dbs = {};
  const transcripts = {};

  for (const [filePath, entry] of dbCache) {
    if (!entry.fingerprint) continue;
    const file = path.relative(conversationsDir, filePath);
    if (!file || file.startsWith('..')) continue;
    const { fingerprint, mtimeMs, ...metrics } = entry;
    dbs[path.basename(file, '.db')] = {
      file,
      fingerprint,
      metrics: { ...metrics, dailyTasks: Array.from(metrics.dailyTasks) },
    };
  }

  for (const [transcriptPath, entry] of transcriptCache) {
    if (!entry.fingerprint) continue;
    const relative = path.relative(brainDir, transcriptPath);
    // Entries from another data root must never leak into this root's snapshot,
    // even when a flush lands mid-scan while the cache still holds both roots.
    if (!relative || relative.startsWith('..')) continue;
    const parts = relative.split(path.sep);
    if (parts.length < 4) continue;
    transcripts[parts[0]] = {
      sessionId: parts[0],
      fingerprint: entry.fingerprint,
      metrics: {
        dailyMap: Array.from(entry.dailyMap.entries()),
        skills: Array.from(entry.skills),
        generationDates: entry.generationDates,
        generationTimestampsMs: entry.generationTimestampsMs || [],
        duration: entry.duration,
      },
    };
  }

  return {
    version: PERSIST_CACHE_VERSION,
    dataRoot: normalizePath(dataDir),
    updatedAt: new Date().toISOString(),
    dbs,
    transcripts,
  };
}

function persistCacheToDisk() {
  if (isPersistentCacheDisabled() || !cacheDirty) return;
  // Serialize the root the cache entries actually belong to, resolved at flush
  // time — not whatever root happened to schedule this flush.
  const dataDir = lastAggregatedDir;
  if (!dataDir) return;

  const cachePath = getCacheFilePath(dataDir);
  const lockPath = `${cachePath}.lock`;
  // ponytail: one cache-wide lock; split per session only if concurrent writers become measurable.
  let lockFd = null;
  let tempPath = null;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    try {
      lockFd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') {
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > CACHE_LOCK_MAX_AGE_MS) fs.unlinkSync(lockPath);
          lockFd = fs.openSync(lockPath, 'wx');
        } catch {}
      }
      if (lockFd === null) return;
    }

    const serialized = JSON.stringify(serializeCache(dataDir));
    tempPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, serialized, 'utf8');

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tempPath, cachePath);
        tempPath = null;
        cacheDirty = false;
        return;
      } catch (err) {
        if (!['EEXIST', 'EPERM', 'EBUSY'].includes(err.code) || attempt === 2) throw err;
        try { fs.unlinkSync(cachePath); } catch {}
      }
    }
  } catch (err) {
    if (!cacheWarningLogged) {
      cacheWarningLogged = true;
      console.warn(`[Stats] Persistent cache write failed: ${err.message}`);
    }
  } finally {
    if (tempPath) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function scheduleCacheFlush() {
  if (isPersistentCacheDisabled() || cacheFlushTimer || !cacheDirty) return;
  cacheFlushTimer = setTimeout(() => {
    cacheFlushTimer = null;
    persistCacheToDisk();
  }, CACHE_FLUSH_DELAY_MS);
}

// Pure JS zero-dependency Protobuf decoder for SQLite gen_metadata BLOBs
function decodeVarint(buf, offset) {
  let res = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    res |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if ((b & 0x80) === 0 || shift >= 70n) break;
  }
  return { val: Number(res), nextOffset: pos };
}

function parseProtoFields(buf) {
  const fields = new Map();
  let offset = 0;
  while (offset < buf.length) {
    const { val: tagVal, nextOffset } = decodeVarint(buf, offset);
    if (nextOffset <= offset) break;
    offset = nextOffset;
    const wireType = tagVal & 7;
    const fieldNum = tagVal >> 3;
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const { val, nextOffset: no } = decodeVarint(buf, offset);
      offset = no;
      fields.set(fieldNum, val);
    } else if (wireType === 2) {
      const { val: len, nextOffset: no } = decodeVarint(buf, offset);
      offset = no;
      const sub = buf.subarray(offset, offset + Math.max(0, len));
      offset += Math.max(0, len);
      if (!Array.isArray(fields.get(fieldNum))) fields.set(fieldNum, []);
      fields.get(fieldNum).push(sub);
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

// Tag 1.4: ModelUsageStats (input_tokens 1.4.2, cache_read_tokens 1.4.5, output_tokens 1.4.3, thinking_output_tokens 1.4.9, response_output_tokens 1.4.10)
// Tag 1.19: Model Name (e.g. gemini-3.8-flash)
function decodeGenMetadata(buf) {
  try {
    const top = parseProtoFields(buf);
    const msg1 = top.get(1);
    if (!msg1 || !msg1[0]) return null;

    const f1 = parseProtoFields(msg1[0]);
    let modelName = '';
    const m19 = f1.get(19);
    if (m19 && m19[0]) {
      modelName = m19[0].toString('utf8');
    }

    const msg1_4 = f1.get(4);
    if (!msg1_4 || !msg1_4[0]) {
      return { modelName, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, responseTokens: 0 };
    }

    const usage = parseProtoFields(msg1_4[0]);
    const inputTokens = usage.get(2) ?? 0;
    const outputTokens = usage.get(3) ?? 0;
    const cacheReadTokens = usage.get(5) ?? 0;
    const thinkingTokens = usage.get(9) ?? 0;
    const responseTokens = Math.max(0, usage.get(10) ?? (outputTokens - thinkingTokens));

    return {
      modelName,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      thinkingTokens,
      responseTokens,
    };
  } catch {
    return null;
  }
}

const OFFICIAL_MODEL_PRICING = {
  'gemini-4-carbon': {
    inputPerM: 4.00,
    cacheReadPerM: 0.20,
    outputPerM: 20.00,
    pool: 'gemini',
  },
  'gemini-4-neon': {
    inputPerM: 3.00,
    cacheReadPerM: 0.15,
    outputPerM: 15.00,
    pool: 'gemini',
  },
  'gemini-4-hydrogen': {
    inputPerM: 1.50,
    cacheReadPerM: 0.075,
    outputPerM: 7.50,
    pool: 'gemini',
  },
  'gemini-4-helium': {
    inputPerM: 1.50,
    cacheReadPerM: 0.075,
    outputPerM: 7.50,
    pool: 'gemini',
  },
  'gemini-3.8-flash': {
    inputPerM: 0.75,
    cacheReadPerM: 0.075,
    outputPerM: 3.75,
    pool: 'gemini',
  },
  'gemini-3.7-flash': {
    inputPerM: 0.75,
    cacheReadPerM: 0.075,
    outputPerM: 3.75,
    pool: 'gemini',
  },
  'gemini-3.6-flash': {
    inputPerM: 0.75,
    cacheReadPerM: 0.075,
    outputPerM: 3.75,
    pool: 'gemini',
  },
  'gemini-3.1-pro': {
    pool: 'gemini',
    promptTierThreshold: 200_000,
    standard: { inputPerM: 2.00, cacheReadPerM: 0.20, outputPerM: 12.00 },
    longContext: { inputPerM: 4.00, cacheReadPerM: 0.40, outputPerM: 18.00 },
  },
  'claude-opus-5-5': {
    inputPerM: 4.00,
    cacheReadPerM: 0.20,
    outputPerM: 20.00,
    pool: 'claude',
  },
  'claude-sonnet-5-5': {
    inputPerM: 2.00,
    cacheReadPerM: 0.10,
    outputPerM: 10.00,
    pool: 'claude',
  },
  'claude-opus-4-6': {
    inputPerM: 5.00,
    cacheReadPerM: 0.50,
    outputPerM: 25.00,
    pool: 'claude',
  },
  'claude-sonnet-4-6': {
    inputPerM: 3.00,
    cacheReadPerM: 0.30,
    outputPerM: 15.00,
    pool: 'claude',
  },
  'gpt-oss-120b': {
    inputPerM: 0,
    cacheReadPerM: 0,
    outputPerM: 0,
    pool: 'claude',
  },
};

function hasModelVersion(m, major, minor) {
  return new RegExp(`(?:^|[^0-9])${major}[._-]${minor}(?:[^0-9]|$)`).test(m);
}

function hasModelKeyword(m, keyword) {
  return new RegExp(`(?:^|[^a-z])${keyword}(?:$|[^a-z])`).test(m);
}

function resolveOfficialModelId(modelName) {
  const m = String(modelName || '').trim().toLowerCase();
  if (!m) return null;

  if (m.includes('gpt-oss') || hasModelKeyword(m, 'gpt')) {
    return 'gpt-oss-120b';
  }
  if (m.includes('carbon')) return 'gemini-4-carbon';
  if (m.includes('neon')) return 'gemini-4-neon';
  if (m.includes('helium')) return 'gemini-4-helium';
  // worker must match before orchestrator and flash
  if (
    m.includes('hydrogen') ||
    m.includes('worker') ||
    /(?:^|[^a-z0-9])gemini[-_.]?4[-_.](?:low|medium|high|xhigh)(?:$|[^a-z0-9])/.test(m)
  ) {
    return 'gemini-4-hydrogen';
  }

  if (hasModelKeyword(m, 'pro') && hasModelVersion(m, 3, 1)) {
    return 'gemini-3.1-pro';
  }
  if (hasModelKeyword(m, 'flash')) {
    if (hasModelVersion(m, 3, 8)) return 'gemini-3.8-flash';
    if (hasModelVersion(m, 3, 7)) return 'gemini-3.7-flash';
    if (hasModelVersion(m, 3, 6)) return 'gemini-3.6-flash';
  }
  if (hasModelKeyword(m, 'opus')) {
    if (hasModelVersion(m, 5, 5)) return 'claude-opus-5-5';
    if (hasModelVersion(m, 4, 6)) return 'claude-opus-4-6';
  }
  if (hasModelKeyword(m, 'sonnet')) {
    if (hasModelVersion(m, 5, 5)) return 'claude-sonnet-5-5';
    if (hasModelVersion(m, 4, 6)) return 'claude-sonnet-4-6';
  }
  if (m.includes('orchestrator')) return 'gemini-4-carbon';

  return null;
}

function getModelPricing(modelName, inputTokens = 0, cacheReadTokens = 0) {
  const modelId = resolveOfficialModelId(modelName);
  if (!modelId) return null;
  const spec = OFFICIAL_MODEL_PRICING[modelId];
  if (!spec) return null;
  if (spec.promptTierThreshold) {
    const promptTokens = Math.max(0, inputTokens || 0) + Math.max(0, cacheReadTokens || 0);
    return promptTokens > spec.promptTierThreshold ? spec.longContext : spec.standard;
  }
  return spec;
}

function computeGenerationCostUsd(modelName, inputTokens, cacheReadTokens, outputTokens) {
  const rate = getModelPricing(modelName, inputTokens, cacheReadTokens);
  if (!rate) return 0;
  return (
    (Math.max(0, inputTokens || 0) / 1e6) * rate.inputPerM +
    (Math.max(0, cacheReadTokens || 0) / 1e6) * rate.cacheReadPerM +
    (Math.max(0, outputTokens || 0) / 1e6) * rate.outputPerM
  );
}

function decodeStepTimestamp(buf) {
  if (!buf || buf.length < 4) return null;
  try {
    const top = parseProtoFields(buf);
    const msg1 = top.get(1);
    if (!msg1 || !msg1[0]) return null;
    const inner = parseProtoFields(msg1[0]);
    const seconds = inner.get(1);
    if (typeof seconds === 'number' && seconds > 1.6e9 && seconds < 2.5e9) {
      return new Date(seconds * 1000);
    }
  } catch {}
  return null;
}

function classifyQuotaPool(modelName) {
  const modelId = resolveOfficialModelId(modelName);
  if (modelId && OFFICIAL_MODEL_PRICING[modelId]) {
    return OFFICIAL_MODEL_PRICING[modelId].pool;
  }
  const m = String(modelName || '').toLowerCase();
  if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('gpt') || m.includes('o1') || m.includes('o3')) {
    return 'claude';
  }
  return 'gemini';
}

function pairGenerationDates(generationUsages, generationDates, fallbackDateKey, generationTimestampsMs = [], fallbackTimestampMs = null) {
  if (!generationUsages || generationUsages.length === 0) {
    return [];
  }

  const hasDates = Array.isArray(generationDates) && generationDates.length > 0;
  const lastDate = hasDates ? generationDates[generationDates.length - 1] : fallbackDateKey;
  const hasTimestamps = Array.isArray(generationTimestampsMs) && generationTimestampsMs.length > 0;
  const lastTimestamp = hasTimestamps ? generationTimestampsMs[generationTimestampsMs.length - 1] : fallbackTimestampMs;
  return generationUsages.map((usage, index) => {
    const isExactTs = Boolean(
      hasTimestamps &&
      index < generationTimestampsMs.length &&
      typeof generationTimestampsMs[index] === 'number' &&
      Number.isFinite(generationTimestampsMs[index])
    );
    return {
      usage,
      date: (hasDates && index < generationDates.length)
        ? generationDates[index]
        : (lastDate || fallbackDateKey),
      tsMs: isExactTs
        ? generationTimestampsMs[index]
        : (lastTimestamp || fallbackTimestampMs),
      isExactTs,
    };
  });
}

function toLocalDateKey(input) {
  const d = input instanceof Date ? input : new Date(input);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function createEmptyStats() {
  return {
    kpis: {
      lifetimeTokens: '0',
      lifetimeTokensRaw: 0,
    },
    activity: { heatmap: [], activeDaysCount: 0, totalTasks: 0 },
    tokenBreakdown: {
      inputTokens: 0,
      inputTokensFormatted: '0',
      cacheReadTokens: 0,
      cacheReadTokensFormatted: '0',
      totalPromptTokens: 0,
      totalPromptTokensFormatted: '0',
      cacheHitRate: '0%',
      outputTokens: 0,
      outputTokensFormatted: '0',
      thinkingTokens: 0,
      thinkingTokensFormatted: '0',
      responseTokens: 0,
      responseTokensFormatted: '0',
      reasoningPct: 0,
    },
    sessions: {},
    meta: { scannedConversations: 0, updatedAt: new Date().toISOString(), hasStaleSessions: false },
  };
}

// Immutable usage snapshots are shared by full scans and session heartbeats; run state stays separate.
function readSessionSnapshot(filePath) {
  const fingerprint = getFileFingerprint(filePath, true);
  const mtimeMs = fingerprint.db.mtimeMs;
  const cached = dbCache.get(filePath);
  if (cached && fingerprintsEqual(cached.fingerprint, fingerprint) && typeof cached.perf?.samplesCount === 'number') {
    return { metrics: cached, stale: false, mtimeMs };
  }

  let db = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    let modelCalls = 0;
    let toolCalls = 0;
    let fastModeCalls = 0;
    let sessionInputTokens = 0;
    let sessionOutputTokens = 0;
    let sessionCacheReadTokens = 0;
    let sessionThinkingTokens = 0;
    let sessionResponseTokens = 0;
    let sessionSkills = new Set();
    let sessionSkillsCount = 0;
    let sessionModels = new Map();
    let sessionGenerationUsages = [];
    let sessionGenerationDates = [];
    let sessionGenerationTimestampsMs = [];
    let sessionDailyTasks = new Map();
    let sessionStepDuration = 0;
    let sessionTurnCalls = 0;
    let sessionTurnStartedAt = null;
    let sessionPerf = null;
    let sessionCostUsd = 0;
    // Step 1.1: Exact ModelUsageStats from gen_metadata protobuf BLOBs
    const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
    for (const row of genRows) {
      if (!row.data) continue;
      const usage = decodeGenMetadata(Buffer.from(row.data));
      if (!usage) continue;

      modelCalls++;
      sessionInputTokens += usage.inputTokens;
      sessionOutputTokens += usage.outputTokens;
      sessionCacheReadTokens += usage.cacheReadTokens;
      sessionThinkingTokens += usage.thinkingTokens;
      sessionResponseTokens += usage.responseTokens;
      const costUsd = computeGenerationCostUsd(usage.modelName, usage.inputTokens, usage.cacheReadTokens, usage.outputTokens);
      sessionCostUsd += costUsd;
      sessionGenerationUsages.push({
        idx: typeof row.idx === 'number' ? row.idx : undefined,
        modelName: usage.modelName,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        responseTokens: usage.responseTokens,
        totalTokens: usage.inputTokens + usage.cacheReadTokens + usage.outputTokens,
        costUsd,
      });

      if (usage.thinkingTokens === 0) {
        fastModeCalls++;
      }

      if (usage.modelName) {
        sessionModels.set(usage.modelName, (sessionModels.get(usage.modelName) || 0) + 1);
      }
    }

    // Step 1.2: Tool execution steps, Skill distinction & native step timestamps from steps table
    let steps = [];
    try {
      steps = db.prepare('SELECT idx, step_type, step_payload, metadata FROM steps ORDER BY idx').all();
    } catch (e) {
      if (e.message && e.message.includes('no such column: metadata')) {
        steps = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx').all();
      } else {
        throw e;
      }
    }
    let firstStepTime = null;
    let lastStepTime = null;

    for (const step of steps) {
      if (step.step_type === 132) { // Tool execution primitive
        toolCalls++;
        if (step.step_payload) {
          const payloadStr = Buffer.from(step.step_payload).toString('utf8');
          const match = payloadStr.match(/[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md/i);
          if (match) {
            const skillName = match[1];
            sessionSkills.add(skillName);
            sessionSkillsCount++;
          }
        }
      }

      const stepDate = step.metadata ? decodeStepTimestamp(Buffer.from(step.metadata)) : null;
      if (stepDate) {
        const t = stepDate.getTime();
        if (!firstStepTime || t < firstStepTime) firstStepTime = t;
        if (!lastStepTime || t > lastStepTime) lastStepTime = t;
        const dKey = toLocalDateKey(stepDate);
        if (step.step_type === 14) {
          sessionDailyTasks.set(dKey, (sessionDailyTasks.get(dKey) || 0) + 1);
        }
        if (step.step_type === 15) {
          sessionGenerationDates.push(dKey);
          sessionGenerationTimestampsMs.push(t);
        }
      }

      // Turn boundary: a user input step (14) resets the counter, so the tally is
      // "model calls since the last user message" (i.e. the run currently on screen).
      if (step.step_type === 14) {
        sessionTurnCalls = 0;
        sessionTurnStartedAt = stepDate ? stepDate.getTime() : null;
      } else if (step.step_type === 15) {
        sessionTurnCalls++;
      }
    }
    sessionStepDuration = firstStepTime && lastStepTime ? lastStepTime - firstStepTime : 0;
    sessionPerf = extractSessionPerformanceMetrics(steps);

    let topModel = '';
    let topModelCalls = 0;
    for (const [name, count] of sessionModels) {
      if (count > topModelCalls) { topModel = name; topModelCalls = count; }
    }
    const turnUsages = sessionGenerationUsages.slice(Math.max(0, sessionGenerationUsages.length - sessionTurnCalls));
    const metrics = {
      fingerprint,
      mtimeMs,
      modelCalls,
      toolCalls,
      fastModeCalls,
      inputTokens: sessionInputTokens,
      outputTokens: sessionOutputTokens,
      cacheReadTokens: sessionCacheReadTokens,
      thinkingTokens: sessionThinkingTokens,
      responseTokens: sessionResponseTokens,
      skillsInvoked: sessionSkillsCount,
      skillNames: Array.from(sessionSkills),
      modelCounts: Array.from(sessionModels),
      tokensFromDb: sessionInputTokens + sessionCacheReadTokens + sessionOutputTokens,
      generationUsages: sessionGenerationUsages,
      generationRowCount: genRows.length,
      generationDates: sessionGenerationDates,
      generationTimestampsMs: sessionGenerationTimestampsMs,
      dailyTasks: sessionDailyTasks,
      duration: sessionStepDuration,
      turnCalls: sessionTurnCalls,
      turnStartedAt: sessionTurnStartedAt,
      turnTokens: turnUsages.reduce((sum, usage) => sum + usage.totalTokens, 0),
      turnOutputTokens: turnUsages.reduce((sum, usage) => sum + usage.outputTokens, 0),
      perf: sessionPerf,
      costUsd: Math.round(sessionCostUsd * 10000) / 10000,
      topModel,
    };
    if (fingerprintsEqual(fingerprint, getFileFingerprint(filePath, true))) {
      dbCache.set(filePath, metrics);
      markCacheDirty();
    }
    return { metrics, stale: false, mtimeMs };
  } catch (error) {
    const isTemporaryLock = error.code === 'SQLITE_BUSY' || error.message?.includes('database is locked') || error.message?.includes('SQLITE_BUSY');
    if (isTemporaryLock) return { metrics: cached || null, stale: true, mtimeMs };
    throw error;
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

function computeStats(force = false, dataDir) {
  const nowMs = Date.now();
  const agDir = resolveAntigravityDir(dataDir);
  // The in-memory snapshot is only valid for the data root that produced it; switching
  // dataDir must never serve another root's numbers through the fast-scan TTL.
  if (!force && lastAggregatedStats && lastAggregatedDir === agDir && nowMs - lastScanTime < FAST_SCAN_TTL) {
    return lastAggregatedStats;
  }

  // Self-check #1: Data directory existence
  if (!fs.existsSync(agDir)) {
    console.error(`[Stats] ERROR: Antigravity data directory not found at: ${agDir}`);
    console.error(`[Stats] Have you used Antigravity 2.0 yet? The directory is created on first use.`);
    return createEmptyStats();
  }

  const convDir = path.join(agDir, 'conversations');
  const brainDir = path.join(agDir, 'brain');

  // Load this root's persistent cache before the eviction loop below prunes
  // entries not belonging to the current root.
  hydrateCacheFromDisk(agDir);

  const dbFiles = fs.existsSync(convDir)
    ? fs.readdirSync(convDir).filter(f => f.endsWith('.db'))
    : [];
  const brainFolders = fs.existsSync(brainDir) ? fs.readdirSync(brainDir) : [];
  const currentDbPaths = new Set(dbFiles.map(file => path.join(convDir, file)));
  const currentTranscriptPaths = new Set(
    brainFolders.map(folder => path.join(brainDir, folder, '.system_generated', 'logs', 'transcript.jsonl'))
  );

  for (const filePath of dbCache.keys()) {
    if (!currentDbPaths.has(filePath)) {
      dbCache.delete(filePath);
      markCacheDirty();
    }
  }
  for (const transcriptPath of transcriptCache.keys()) {
    if (!currentTranscriptPaths.has(transcriptPath)) {
      transcriptCache.delete(transcriptPath);
      markCacheDirty();
    }
  }

  // Self-check #2: At least one data source exists
  const hasConversations = dbFiles.length > 0;
  const hasBrain = brainFolders.length > 0;

  if (!hasConversations && !hasBrain) {
    console.warn(`[Stats] No conversation data found. Using empty baseline.`);
    scheduleCacheFlush();
    return createEmptyStats();
  }

  // Session-level metrics to prevent double-counting
  const sessionMetrics = new Map();

  let totalModelCalls = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalThinkingTokens = 0;
  let totalResponseTokens = 0;

  const realDailyMap = new Map();
  const realCostTimelineMap = new Map();
  const realActiveDates = new Set();
  const modelFrequency = new Map();
  const accountBuckets = new Map(); // accountKey -> { dailyMap, activeDates, inputTokens, cacheReadTokens, outputTokens, thinkingTokens, responseTokens, totalTokens }
  const attributionCtx = loadAttributionStore(agDir);
  let hasStaleSessions = false;

  function getOrCreateAccountBucket(accountKey) {
    let bucket = accountBuckets.get(accountKey);
    if (!bucket) {
      bucket = {
        dailyMap: new Map(),
        activeDates: new Set(),
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        totalTokens: 0,
      };
      accountBuckets.set(accountKey, bucket);
    }
    return bucket;
  }

  function accumulateGenerations(sessionId, pairs) {
    for (const { usage, date: dKey, tsMs, isExactTs } of pairs) {
      if (!realDailyMap.has(dKey)) realDailyMap.set(dKey, { tokens: 0, tasks: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, costUsd: 0 });
      const e = realDailyMap.get(dKey);
      const genCost = typeof usage.costUsd === 'number'
        ? usage.costUsd
        : computeGenerationCostUsd(usage.modelName, usage.inputTokens, usage.cacheReadTokens, usage.outputTokens);
      e.tokens += usage.totalTokens;
      e.inputTokens = (e.inputTokens || 0) + usage.inputTokens;
      e.cacheReadTokens = (e.cacheReadTokens || 0) + usage.cacheReadTokens;
      e.outputTokens = (e.outputTokens || 0) + usage.outputTokens;
      e.thinkingTokens = (e.thinkingTokens || 0) + usage.thinkingTokens;
      e.responseTokens = (e.responseTokens || 0) + usage.responseTokens;
      e.costUsd = (e.costUsd || 0) + genCost;

      const accountKey = resolveGenerationAccountKey(sessionId, usage, tsMs, isExactTs, attributionCtx);
      if (accountKey) {
        const ab = getOrCreateAccountBucket(accountKey);
        ab.activeDates.add(dKey);
        ab.totalTokens += usage.totalTokens;
        ab.inputTokens += usage.inputTokens;
        ab.cacheReadTokens += usage.cacheReadTokens;
        ab.outputTokens += usage.outputTokens;
        ab.thinkingTokens += usage.thinkingTokens;
        ab.responseTokens += usage.responseTokens;
        if (!ab.dailyMap.has(dKey)) {
          ab.dailyMap.set(dKey, { tokens: 0, tasks: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, costUsd: 0 });
        }
        const ae = ab.dailyMap.get(dKey);
        ae.tokens += usage.totalTokens;
        ae.inputTokens += usage.inputTokens;
        ae.cacheReadTokens += usage.cacheReadTokens;
        ae.outputTokens += usage.outputTokens;
        ae.thinkingTokens += usage.thinkingTokens;
        ae.responseTokens += usage.responseTokens;
        ae.costUsd += genCost;
      }

      if (genCost > 0 && typeof tsMs === 'number' && !isNaN(tsMs)) {
        const bucketTs = Math.floor(tsMs / 60000) * 60000;
        const pool = classifyQuotaPool(usage.modelName);
        const genTokens = Math.max(0, usage.totalTokens || 0);
        const modelKey = resolveOfficialModelId(usage.modelName) || String(usage.modelName || '').trim() || null;
        const key = accountKey ? `${bucketTs}:${pool}:${accountKey}` : `${bucketTs}:${pool}`;
        let existing = realCostTimelineMap.get(key);
        if (!existing) {
          existing = { ts: bucketTs, costUsd: 0, pool, ...(accountKey ? { accountKey } : {}) };
          realCostTimelineMap.set(key, existing);
        }
        existing.costUsd += genCost;
        if (genTokens > 0 && modelKey) {
          if (!existing.modelTokens) existing.modelTokens = {};
          existing.modelTokens[modelKey] = (existing.modelTokens[modelKey] || 0) + genTokens;
        }
      }
    }
  }

  // Phase 1: Scan SQLite databases (metadata & exact ModelUsageStats)
  for (const file of dbFiles) {
    const sessionId = path.basename(file, '.db');
    try {
      const { metrics, stale, mtimeMs } = readSessionSnapshot(path.join(convDir, file));
      if (stale) hasStaleSessions = true;
      if (!metrics) continue;
      sessionMetrics.set(sessionId, stale ? { ...metrics, mtimeMs } : metrics);
      totalModelCalls += metrics.modelCalls;
      totalInputTokens += metrics.inputTokens;
      totalOutputTokens += metrics.outputTokens;
      totalCacheReadTokens += metrics.cacheReadTokens;
      totalThinkingTokens += metrics.thinkingTokens;
      totalResponseTokens += metrics.responseTokens;
      for (const [name, count] of metrics.modelCounts) {
        modelFrequency.set(name, (modelFrequency.get(name) || 0) + count);
      }
    } catch (error) {
      console.warn(`[Stats] Failed to read ${file}: ${error.message}`);
    }
  }

  // Phase 2: Scan transcript logs for timestamps, calendar distribution, and task durations
  const processedSessions = new Set();
  if (brainFolders.length > 0) {
    for (const folder of brainFolders) {
      const sessionId = folder; // brain folder name is session ID
      const transcriptPath = path.join(brainDir, folder, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const fingerprint = getFileFingerprint(transcriptPath);
        const cached = transcriptCache.get(transcriptPath);

          let fileDailyMap = new Map();
          let generationDates = [];
          let generationTimestampsMs = [];

          if (cached && fingerprintsEqual(cached.fingerprint, fingerprint)) {
            fileDailyMap = cached.dailyMap;
            generationDates = cached.generationDates || [];
            generationTimestampsMs = cached.generationTimestampsMs || [];
          } else {
            const content = fs.readFileSync(transcriptPath, 'utf8');
            const lines = content.split('\n');

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const item = JSON.parse(line);
                if (item.created_at) {
                  const dt = new Date(item.created_at);
                  const t = dt.getTime();
                  if (Number.isFinite(t)) {
                    const dateKey = toLocalDateKey(dt);

                    if (!fileDailyMap.has(dateKey)) {
                      fileDailyMap.set(dateKey, { tasks: 0 });
                    }
                    const entry = fileDailyMap.get(dateKey);
                    if (item.source === 'USER_EXPLICIT' || item.type === 'USER_INPUT') {
                      entry.tasks += 1;
                    }

                    if (item.type === 'PLANNER_RESPONSE') {
                      generationDates.push(dateKey);
                      generationTimestampsMs.push(t);
                    }
                  }
                }
              } catch (e) {}
            }

            const parsedTranscriptEntry = {
              mtimeMs: fingerprint.mtimeMs,
              fingerprint,
              dailyMap: fileDailyMap,
              skills: new Set(),
              generationDates,
              generationTimestampsMs,
              duration: 0,
            };
            const afterFingerprint = getFileFingerprint(transcriptPath);
            if (fingerprintsEqual(fingerprint, afterFingerprint)) {
              transcriptCache.set(transcriptPath, parsedTranscriptEntry);
              markCacheDirty();
            }
          }

          // Pair SQLite usage rows with transcript planner responses, falling back
          // to the latest known date or the session's database modification date.
          const sessionData = sessionMetrics.get(sessionId);
          let dbComplete = false;
          if (sessionData) {
            const fallbackTs = sessionData.mtimeMs || Date.now();
            const fallbackDateKey = toLocalDateKey(fallbackTs);
            const dbDates = sessionData.generationDates || [];
            const dbTimestamps = sessionData.generationTimestampsMs || [];
            // Exact per-generation step timestamps win whenever they cover every usage row; a
            // transcript trimmed by the auto-cleaner only knows its own tail and would clamp the rest.
            dbComplete = dbDates.length >= sessionData.generationUsages.length && dbTimestamps.length >= sessionData.generationUsages.length;
            const effectiveDates = dbComplete ? dbDates : generationDates.length > 0 ? generationDates : dbDates;
            const effectiveTimestamps = dbComplete ? dbTimestamps : generationTimestampsMs.length > 0 ? generationTimestampsMs : dbTimestamps;
            const pairs = pairGenerationDates(sessionData.generationUsages, effectiveDates, fallbackDateKey, effectiveTimestamps, fallbackTs);
            for (const { date } of pairs) realActiveDates.add(date);
            accumulateGenerations(sessionId, pairs);
          }

          // Merge per-day task counts taking the higher count between SQLite and transcript:
          // preserves full history when auto-cleaner trims/empties transcripts while still
          // reflecting newly appended transcript entries before SQLite flushes.
          const mergedTaskDates = new Set(fileDailyMap.keys());
          if (sessionData?.dailyTasks) {
            for (const dKey of sessionData.dailyTasks.keys()) mergedTaskDates.add(dKey);
          }
          for (const dKey of mergedTaskDates) {
            const fileTasks = fileDailyMap.get(dKey)?.tasks || 0;
            const dbTasks = sessionData?.dailyTasks?.get(dKey) || 0;
            if (!realDailyMap.has(dKey)) realDailyMap.set(dKey, { tokens: 0, tasks: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, costUsd: 0 });
            realDailyMap.get(dKey).tasks += Math.max(fileTasks, dbTasks);
            realActiveDates.add(dKey);
          }
          processedSessions.add(sessionId);

        } catch (err) {
          const isTemporaryLock =
            err.code === 'EBUSY' ||
            err.message?.includes('EBUSY');

          if (!isTemporaryLock && err.code !== 'ENOENT') {
            console.warn(`[Stats] Failed to read transcript ${folder}: ${err.message}`);
          }
        }
      }
    }

  // Phase 2.5: Resilient fallback for sessions whose transcript logs were cleared by auto-cleaner
  for (const [sessionId, sessionData] of sessionMetrics) {
    if (processedSessions.has(sessionId)) continue;

    const fallbackTs = sessionData.mtimeMs || Date.now();
    const fallbackDateKey = toLocalDateKey(fallbackTs);
    const finalDates = (sessionData.generationDates && sessionData.generationDates.length > 0)
      ? sessionData.generationDates
      : [fallbackDateKey];
    const finalTimestamps = (sessionData.generationTimestampsMs && sessionData.generationTimestampsMs.length > 0)
      ? sessionData.generationTimestampsMs
      : [];

    if (sessionData.dailyTasks) {
      for (const [dKey, count] of sessionData.dailyTasks) {
        realActiveDates.add(dKey);
        if (!realDailyMap.has(dKey)) realDailyMap.set(dKey, { tokens: 0, tasks: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, costUsd: 0 });
        realDailyMap.get(dKey).tasks += count;
      }
    }

    const pairs = pairGenerationDates(sessionData.generationUsages, finalDates, fallbackDateKey, finalTimestamps, fallbackTs);
    for (const { date } of pairs) realActiveDates.add(date);
    accumulateGenerations(sessionId, pairs);
  }

  // Phase 3: Aggregate final lifetime metrics from SQLite usage rows.
  let realTotalTokens = 0;
  const sessionsSummary = {};
  const summaries = readConversationSummaries(agDir);
  // Full live detail is only needed where a pill or IDE status bar can still point at it:
  // running sessions, anything touched in the last day, and the single newest session (so
  // "the last conversation" survives even after days idle).
  const SESSION_LIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
  let newestSessionId = null;
  let newestSessionAt = -1;
  let newestSessionSummary = null;

  for (const [sId, metrics] of sessionMetrics) {
    const finalTokens = metrics.tokensFromDb || 0;
    realTotalTokens += finalTokens;

    const sessionCostRounded = metrics.costUsd;
    const isRunning = summaries.running.has(sId);
    const title = summaries.titles.get(sId) || summaries.swarmRosters.get(sId)?.title || null;
    const lastActiveAt = metrics.mtimeMs || null;
    const parentSessionId = summaries.parents.get(sId) || null;
    const resolvedRootId = parentSessionId ? resolveHierarchyRoot(sId, summaries.parents) : null;
    const swarmRootId = resolvedRootId && resolvedRootId !== sId ? resolvedRootId : null;
    const agentName = summaries.agentNames.get(sId) || null;

    const summary = {
      ...buildSessionSummary(sId, metrics, isRunning, title),
      costUsd: sessionCostRounded,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(swarmRootId ? { swarmRootId } : {}),
      ...(agentName ? { agentName } : {}),
    };
    if (isRunning || (lastActiveAt !== null && nowMs - lastActiveAt < SESSION_LIVE_WINDOW_MS)) {
      sessionsSummary[sId] = summary;
    }
    if (lastActiveAt !== null && lastActiveAt > newestSessionAt) {
      newestSessionAt = lastActiveAt;
      newestSessionId = sId;
      newestSessionSummary = summary;
    }
  }
  if (newestSessionSummary && newestSessionId && !sessionsSummary[newestSessionId]) {
    sessionsSummary[newestSessionId] = newestSessionSummary;
  }

  // Ensure any root session whose family is visible in sessionsSummary gets its Swarm rollup attached.
  const swarmRootIds = new Set();
  for (const sId of Object.keys(sessionsSummary)) {
    const rootId = resolveHierarchyRoot(sId, summaries.parents);
    if (summaries.childrenByRoot.has(rootId) || summaries.swarmRosters.has(rootId)) {
      swarmRootIds.add(rootId);
    }
  }
  for (const rootId of swarmRootIds) {
    if (!sessionsSummary[rootId]) {
      const rootMetrics = sessionMetrics.get(rootId);
      if (rootMetrics) {
        const rootTitle = summaries.titles.get(rootId) || summaries.swarmRosters.get(rootId)?.title || null;
        sessionsSummary[rootId] = {
          ...buildSessionSummary(rootId, rootMetrics, summaries.running.has(rootId), rootTitle),
          costUsd: rootMetrics.costUsd,
        };
      }
    }
    if (sessionsSummary[rootId]) {
      const rollup = buildSwarmRollup(rootId, mId => sessionMetrics.get(mId) || null, summaries);
      if (rollup) sessionsSummary[rootId].swarm = rollup;
    }
  }

  // 1. Format tokens helper (B, M, K)
  function formatTokens(t) {
    if (t >= 1e9) return (t / 1e9).toFixed(2) + 'B';
    if (t >= 1e6) return (t / 1e6).toFixed(1) + 'M';
    if (t >= 1e3) return (t / 1e3).toFixed(1) + 'K';
    return String(Math.round(t));
  }

  // 2. Construct 39-Week Real Heatmap (273 days leading up to today)
  const today = new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const calendarCells = [];
  const totalWeeks = 39;
  const totalDays = totalWeeks * 7;

  for (let w = 0; w < totalWeeks; w++) {
    for (let dayIdx = 0; dayIdx < 7; dayIdx++) {
      const overallDayIdx = w * 7 + dayIdx;
      const daysFromEnd = (totalDays - 1) - overallDayIdx;
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysFromEnd);
      const dKey = toLocalDateKey(d);
      const monthName = months[d.getMonth()];

      const dayData = realDailyMap.get(dKey);
      const tokens = dayData ? dayData.tokens : 0;
      const tasks = dayData ? dayData.tasks : 0;

      calendarCells.push({
        date: dKey,
        month: monthName,
        dayOfWeek: d.getDay(),
        tokens,
        tasks,
        level: 0,
      });
    }
  }

  // 5-Tier Quantile Distribution calculated from real non-zero days
  const activeTokenValues = calendarCells
    .map(c => c.tokens)
    .filter(t => t > 0)
    .sort((a, b) => a - b);

  if (activeTokenValues.length > 0) {
    const n = activeTokenValues.length;
    const q1 = activeTokenValues[Math.floor(n * 0.25)] || 50000;
    const q2 = activeTokenValues[Math.floor(n * 0.50)] || 200000;
    const q3 = activeTokenValues[Math.floor(n * 0.75)] || 500000;

    for (const cell of calendarCells) {
      if (cell.tokens === 0) {
        cell.level = 0;
      } else if (cell.tokens <= q1) {
        cell.level = 1;
      } else if (cell.tokens <= q2) {
        cell.level = 2;
      } else if (cell.tokens <= q3) {
        cell.level = 3;
      } else {
        cell.level = 4;
      }
    }
  }

  // 3. Prompt Cache Hit Rate (~94%)
  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const promptCacheHitRatePct = totalPromptTokens > 0
    ? ((totalCacheReadTokens / totalPromptTokens) * 100).toFixed(1) + '%'
    : '0%';
  // 4. Thinking vs Response Token breakdown
  const reasoningPct = totalOutputTokens > 0
    ? Number(((totalThinkingTokens / totalOutputTokens) * 100).toFixed(1))
    : 0;

  // 5. Model Call Breakdown
  const sortedModels = Array.from(modelFrequency.entries()).sort((a, b) => b[1] - a[1]);
  const modelBreakdown = {};
  for (const [mName, cnt] of sortedModels) {
    modelBreakdown[mName] = {
      count: cnt,
      pct: totalModelCalls > 0 ? Number(((cnt / totalModelCalls) * 100).toFixed(1)) : 0,
    };
  }

  // Daily stats record for frontend range filtering
  const dailyStatsObj = {};
  for (const [d, val] of realDailyMap) {
    dailyStatsObj[d] = {
      tokens: val.tokens,
      tasks: val.tasks,
      inputTokens: val.inputTokens || 0,
      cacheReadTokens: val.cacheReadTokens || 0,
      outputTokens: val.outputTokens || 0,
      thinkingTokens: val.thinkingTokens || 0,
      responseTokens: val.responseTokens || 0,
      costUsd: Math.round(((val.costUsd || 0) + Number.EPSILON) * 100) / 100,
    };
  }

  const costTimeline = Array.from(realCostTimelineMap.values())
    .map(item => ({
      ts: item.ts,
      costUsd: Math.round((item.costUsd + Number.EPSILON) * 10000) / 10000,
      pool: item.pool,
      ...(item.accountKey ? { accountKey: item.accountKey } : {}),
      ...(item.modelTokens ? { modelTokens: item.modelTokens } : {}),
    }))
    .sort((a, b) => a.ts - b.ts);
  // shortcut: deleted conversation files are invisible; add per-source coverage markers if that becomes a supported case.
  const earliestActivityDate = Array.from(realActiveDates).sort()[0];
  const costTimelineCoverageStartMs = earliestActivityDate
    ? new Date(`${earliestActivityDate}T00:00:00`).getTime() + 86400000
    : null;

  let accountsSlices = undefined;
  if (accountBuckets.size > 0) {
    accountsSlices = {};
    for (const [accKey, ab] of accountBuckets.entries()) {
      const accDailyStats = {};
      for (const [dateKey, val] of ab.dailyMap.entries()) {
        accDailyStats[dateKey] = {
          tokens: val.tokens,
          tasks: 0,
          inputTokens: val.inputTokens || 0,
          cacheReadTokens: val.cacheReadTokens || 0,
          outputTokens: val.outputTokens || 0,
          thinkingTokens: val.thinkingTokens || 0,
          responseTokens: val.responseTokens || 0,
          costUsd: Math.round(((val.costUsd || 0) + Number.EPSILON) * 100) / 100,
        };
      }
      const accTotalPrompt = ab.inputTokens + ab.cacheReadTokens;
      const accCacheHitRate = accTotalPrompt > 0
        ? `${((ab.cacheReadTokens / accTotalPrompt) * 100).toFixed(1)}%`
        : '0%';
      const accReasoningPct = ab.outputTokens > 0
        ? Math.round((ab.thinkingTokens / ab.outputTokens) * 100)
        : 0;
      const accEarliestDate = Array.from(ab.activeDates).sort()[0];
      const accCoverageStartMs = accEarliestDate
        ? new Date(`${accEarliestDate}T00:00:00`).getTime() + 86400000
        : null;
      accountsSlices[accKey] = {
        kpis: {
          lifetimeTokens: formatTokens(ab.totalTokens),
          lifetimeTokensRaw: ab.totalTokens,
        },
        activeDaysCount: ab.activeDates.size,
        dailyStats: accDailyStats,
        tokenBreakdown: {
          inputTokens: ab.inputTokens,
          inputTokensFormatted: formatTokens(ab.inputTokens),
          cacheReadTokens: ab.cacheReadTokens,
          cacheReadTokensFormatted: formatTokens(ab.cacheReadTokens),
          totalPromptTokens: accTotalPrompt,
          totalPromptTokensFormatted: formatTokens(accTotalPrompt),
          cacheHitRate: accCacheHitRate,
          outputTokens: ab.outputTokens,
          outputTokensFormatted: formatTokens(ab.outputTokens),
          thinkingTokens: ab.thinkingTokens,
          thinkingTokensFormatted: formatTokens(ab.thinkingTokens),
          responseTokens: ab.responseTokens,
          responseTokensFormatted: formatTokens(ab.responseTokens),
          reasoningPct: accReasoningPct,
        },
        costTimelineCoverageStartMs: accCoverageStartMs,
      };
    }
  }

  const result = {
    kpis: {
      lifetimeTokens: formatTokens(realTotalTokens),
      lifetimeTokensRaw: realTotalTokens,
    },
    activity: {
      heatmap: calendarCells,
      activeDaysCount: realActiveDates.size,
      totalTasks: Object.values(dailyStatsObj).reduce((sum, entry) => sum + entry.tasks, 0),
      dailyStats: dailyStatsObj,
      costTimeline,
      costTimelineCoverageStartMs,
    },
    tokenBreakdown: {
      inputTokens: totalInputTokens,
      inputTokensFormatted: formatTokens(totalInputTokens),
      cacheReadTokens: totalCacheReadTokens,
      cacheReadTokensFormatted: formatTokens(totalCacheReadTokens),
      totalPromptTokens: totalPromptTokens,
      totalPromptTokensFormatted: formatTokens(totalPromptTokens),
      cacheHitRate: promptCacheHitRatePct,
      outputTokens: totalOutputTokens,
      outputTokensFormatted: formatTokens(totalOutputTokens),
      thinkingTokens: totalThinkingTokens,
      thinkingTokensFormatted: formatTokens(totalThinkingTokens),
      responseTokens: totalResponseTokens,
      responseTokensFormatted: formatTokens(totalResponseTokens),
      reasoningPct,
    },
    ...(accountsSlices ? { accounts: accountsSlices } : {}),
    sessions: sessionsSummary,
    proxy: (function() {
      try {
        const pm = require('./proxy-manager.cjs');
        const status = pm.getAllStatus({ nonBlocking: true });
        let pluginVersion = null;
        for (const candidate of [
          path.join(__dirname, 'contract.json'),
          path.join(__dirname, '..', 'package.json'),
        ]) {
          try {
            if (fs.existsSync(candidate)) {
              const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
              if (typeof parsed?.version === 'string' && parsed.version.trim()) {
                pluginVersion = parsed.version.trim();
                break;
              }
            }
          } catch {}
        }
        return pluginVersion ? { ...status, pluginVersion } : status;
      } catch {
        return undefined;
      }
    })(),
    meta: {
      scannedConversations: dbFiles.length,
      updatedAt: new Date().toISOString(),
      models: modelBreakdown,
      hasStaleSessions,
    },
  };

  lastScanTime = Date.now();
  lastAggregatedStats = result;
  lastAggregatedDir = agDir;
  return result;
}

function extractSessionPerformanceMetrics(dbOrSteps) {
  let modelTimeMs = 0;
  let toolTimeMs = 0;
  let ttftSumMs = 0;
  let ttftStepsCount = 0;
  let roundsCount = 0;
  let stepsCount = 0;
  let responseMs = 0;
  let responseTokens = 0;
  let samplesCount = 0;
  let lastRequestTps = null;

  let rows = [];
  if (Array.isArray(dbOrSteps)) {
    rows = dbOrSteps;
  } else if (dbOrSteps && typeof dbOrSteps.prepare === 'function') {
    try {
      rows = dbOrSteps.prepare('SELECT idx, step_type, metadata, step_payload FROM steps ORDER BY idx ASC').all();
    } catch {
      rows = [];
    }
  }

  for (const row of rows) {
    const stepType = row.step_type;
    if (stepType === 14) {
      roundsCount++;
      continue;
    }

    if (stepType === 15) {
      stepsCount++;
      if (!row.metadata) continue;
      try {
        const top = parseProtoFields(Buffer.from(row.metadata));
        const sTs = top.get(1)?.[0] ? parseProtoFields(top.get(1)[0]) : null;
        const fTs = top.get(8)?.[0] ? parseProtoFields(top.get(8)[0]) : (top.get(7)?.[0] ? parseProtoFields(top.get(7)[0]) : null);
        const firstTs = top.get(6)?.[0] ? parseProtoFields(top.get(6)[0]) : null;

        const startMs = sTs ? (Number(sTs.get(1)) || 0) * 1000 + (Number(sTs.get(2)) || 0) / 1e6 : 0;
        const finishMs = fTs ? (Number(fTs.get(1)) || 0) * 1000 + (Number(fTs.get(2)) || 0) / 1e6 : 0;
        const firstMs = firstTs ? (Number(firstTs.get(1)) || 0) * 1000 + (Number(firstTs.get(2)) || 0) / 1e6 : 0;

        if (startMs > 0 && finishMs >= startMs) {
          modelTimeMs += (finishMs - startMs);
        }

        // TTFT extraction: valid whenever first token arrives after start, regardless of fTs
        if (startMs > 0 && firstMs >= startMs) {
          const ttft = firstMs - startMs;
          if (ttft < 300_000) {
            ttftSumMs += ttft;
            ttftStepsCount++;
          }
        }

        const payload = row.step_payload ? parseProtoFields(Buffer.from(row.step_payload)) : null;
        const plannerBuf = payload?.get(20)?.[0];
        const usageBuf = top.get(9)?.[0];
        if (!plannerBuf || !usageBuf) continue;
        const planner = parseProtoFields(plannerBuf);
        // Exclude tool calls and non-text steps from text streaming speed calculation
        if (!planner.get(1)?.[0]?.length || planner.has(7)) continue;
        const usage = parseProtoFields(usageBuf);
        const totalOut = Number(usage.get(3) ?? 0);
        const thinkingTokens = Number(usage.get(9) ?? 0);
        const stepResponseTokens = Math.max(0, Number(usage.get(10) ?? (totalOut - thinkingTokens)));
        if (!Number.isFinite(stepResponseTokens) || stepResponseTokens <= 0) continue;

        const thinkingBuf = planner.get(11)?.[0];
        const thinking = thinkingBuf ? parseProtoFields(thinkingBuf) : null;
        const thinkingMs = thinking ? (Number(thinking.get(1) ?? 0) * 1000 + Number(thinking.get(2) ?? 0) / 1e6) : 0;

        // The host's thinking_duration includes the wait from created_at to the response phase.
        // Fall back to first token arrival (firstMs) if thinking_duration is not present.
        const responseStartMs = thinkingMs > 0 ? Math.max(firstMs, startMs + thinkingMs) : (firstMs > 0 ? firstMs : startMs);
        const generationTs = top.get(7)?.[0] ? parseProtoFields(top.get(7)[0]) : fTs;
        const generationEndMs = generationTs ? (Number(generationTs.get(1) ?? 0) * 1000 + Number(generationTs.get(2) ?? 0) / 1e6) : finishMs;
        const stepDurationMs = generationEndMs - responseStartMs;

        // Anti-jitter: valid streaming step must take at least 50ms and complete within step bounds
        if (startMs > 0 && responseStartMs >= startMs && generationEndMs <= finishMs + 100
          && stepDurationMs >= 50 && Number.isFinite(thinkingMs) && thinkingMs >= 0) {
          responseMs += stepDurationMs;
          responseTokens += stepResponseTokens;
          samplesCount++;
          const stepRate = stepResponseTokens / (stepDurationMs / 1000);
          lastRequestTps = stepRate > 0 ? Number(stepRate.toFixed(stepRate < 10 ? 1 : 0)) || null : null;
        }
      } catch {}
      continue;
    }

    if (stepType === 132) {
      stepsCount++;
      if (!row.metadata) continue;
      try {
        const top = parseProtoFields(Buffer.from(row.metadata));
        const sTs = top.get(1)?.[0] ? parseProtoFields(top.get(1)[0]) : null;
        const fTs = top.get(8)?.[0] ? parseProtoFields(top.get(8)[0]) : (top.get(7)?.[0] ? parseProtoFields(top.get(7)[0]) : null);

        if (sTs && fTs) {
          const startMs = (Number(sTs.get(1)) || 0) * 1000 + (Number(sTs.get(2)) || 0) / 1e6;
          const finishMs = (Number(fTs.get(1)) || 0) * 1000 + (Number(fTs.get(2)) || 0) / 1e6;
          if (startMs > 0 && finishMs >= startMs) {
            const rawDuration = finishMs - startMs;
            toolTimeMs += Math.min(180_000, rawDuration);
          }
        }
      } catch {}
    }
  }

  const rate = responseMs > 0 ? responseTokens / (responseMs / 1000) : 0;
  const tps = rate > 0 ? Number(rate.toFixed(rate < 10 ? 1 : 0)) || null : null;

  return {
    rounds: Math.max(1, roundsCount),
    steps: stepsCount,
    tps,
    samplesCount,
    lastRequestTps,
    modelDurationSec: modelTimeMs / 1000,
    toolDurationSec: toolTimeMs / 1000,
    ttftSec: ttftStepsCount > 0 ? (ttftSumMs / ttftStepsCount / 1000) : null,
  };
}

const CONTEXT_LIMIT_TIERS = [256000, 512000, 1000000, 2000000];
const DOUBLED_OFFICIAL_MODELS = new Set(['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-4-neon', 'claude-opus-5-5']);

function stepUpContextTier(baseLimit, tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= baseLimit) return baseLimit;
  return CONTEXT_LIMIT_TIERS.find(t => tokens <= t) || Math.ceil(tokens / 100000) * 100000;
}

function isDelimiterBoundaryPrefix(full, prefix) {
  if (full === prefix) return true;
  if (!full.startsWith(prefix)) return false;
  const next = full[prefix.length];
  return next === '-' || next === '_' || next === '.';
}

function isValidContextLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1000;
}

function findLiveContextLimit(modelName, liveLimits) {
  const raw = typeof modelName === 'string' ? modelName.trim() : '';
  if (!raw || !liveLimits || typeof liveLimits !== 'object') return null;
  if (Object.hasOwn(liveLimits, raw) && isValidContextLimit(liveLimits[raw])) return liveLimits[raw];

  const matchNormalized = targetNorm => {
    if (!targetNorm) return null;
    if (Object.hasOwn(liveLimits, targetNorm) && isValidContextLimit(liveLimits[targetNorm])) {
      return liveLimits[targetNorm];
    }
    const matches = Object.entries(liveLimits)
      .filter(([, v]) => isValidContextLimit(v))
      .map(([k, v]) => [k.toLowerCase(), v])
      .filter(([kn]) => kn && (isDelimiterBoundaryPrefix(targetNorm, kn) || isDelimiterBoundaryPrefix(kn, targetNorm)))
      .sort((a, b) => b[0].length - a[0].length);
    return matches.length > 0 ? matches[0][1] : null;
  };

  const norm = raw.toLowerCase().replace(/[()]/g, '').replace(/\s+/g, '-');
  const direct = matchNormalized(norm);
  if (direct !== null) return direct;
  if (norm.startsWith('orchestrator-')) return matchNormalized(norm.slice('orchestrator-'.length));
  return null;
}

/**
 * Resolves a verified context window limit from host-reported limits or known official
 * model tiers. Host limits are authoritative; only inferred tiers step up with observed tokens. Returns null
 * when the model is empty or unrecognized rather than fabricating a 256K default.
 */
function resolveVerifiedContextLimit({ modelName = '', promptTokens = 0, liveLimits = null } = {}) {
  const liveLimit = findLiveContextLimit(modelName, liveLimits);
  if (liveLimit !== null) return liveLimit;
  const official = resolveOfficialModelId(modelName);
  if (!official) return null;
  const baseLimit = DOUBLED_OFFICIAL_MODELS.has(official) ? 512000 : 256000;
  return stepUpContextTier(baseLimit, promptTokens);
}

/**
 * Resolves the current model's context limit and compaction peaks from its own history.
 * Carbon, Hydrogen, Neon, Claude Opus 5.5, and Carbon-backed Orchestrator default to 512K; exceeding any tier steps up cleanly.
 */
function resolveContextLimit({ modelName = '', usages = [], promptTokens = 0 } = {}) {
  const official = resolveOfficialModelId(modelName);
  const currentModel = official || String(modelName || '').trim().toLowerCase();
  const baseLimit = official && DOUBLED_OFFICIAL_MODELS.has(official) ? 512000 : 256000;
  let peakPrompt = promptTokens > 0 ? promptTokens : 0;
  let observedCompactionTokens = null;
  let prevPrompt = 0;

  for (const u of usages) {
    const usageModel = resolveOfficialModelId(u.modelName) || String(u.modelName || '').trim().toLowerCase();
    if (!currentModel || usageModel !== currentModel) {
      // A model switch or missing identity cannot establish a compaction boundary.
      prevPrompt = 0;
      continue;
    }
    const p = (u.inputTokens || 0) + (u.cacheReadTokens || 0);
    if (p > peakPrompt) peakPrompt = p;
    if (prevPrompt >= 100000 && p > 0 && p < prevPrompt * 0.7) {
      observedCompactionTokens = Math.max(observedCompactionTokens || 0, prevPrompt);
    }
    prevPrompt = p;
  }

  const limitTokens = stepUpContextTier(baseLimit, peakPrompt);
  return { limitTokens, observedCompactionTokens };
}

function buildSessionTelemetry({
  sessionId,
  isStreaming = false,
  perf,
  promptTokens = 0,
  totalInput = 0,
  totalCache = 0,
  totalOutput = 0,
  modelName = '',
  usages = [],
  limitTokens: explicitLimitTokens,
}) {
  const SYSTEM_BASELINE = 8200;
  const TOOLS_BASELINE = 8300;
  const BASELINE_SUM = SYSTEM_BASELINE + TOOLS_BASELINE; // 16500

  let systemPromptTokens = 0;
  let toolDefinitionTokens = 0;
  let chatMessageTokens = 0;

  if (promptTokens <= 0) {
    systemPromptTokens = 0;
    toolDefinitionTokens = 0;
    chatMessageTokens = 0;
  } else if (promptTokens < BASELINE_SUM) {
    const scale = promptTokens / BASELINE_SUM;
    systemPromptTokens = Math.round(SYSTEM_BASELINE * scale);
    toolDefinitionTokens = Math.max(0, promptTokens - systemPromptTokens);
    chatMessageTokens = 0;
  } else {
    systemPromptTokens = SYSTEM_BASELINE;
    toolDefinitionTokens = TOOLS_BASELINE;
    chatMessageTokens = Math.max(0, promptTokens - BASELINE_SUM);
  }

  const billedInput = totalInput + totalCache;
  let cacheHitRatePct = null;
  if (billedInput > 0) {
    const rawPct = (totalCache / billedInput) * 100;
    cacheHitRatePct = Math.round(rawPct);
    if (totalInput > 0 && cacheHitRatePct >= 100) {
      cacheHitRatePct = 99;
    }
  }

  const limitTokens = (typeof explicitLimitTokens === 'number' && explicitLimitTokens > 0)
    ? explicitLimitTokens
    : resolveContextLimit({ modelName, usages, promptTokens }).limitTokens;
  const usedPct = promptTokens > 0 ? Math.min(100, Math.round((promptTokens / limitTokens) * 100)) : 0;
  const totalTokens = totalInput + totalCache + totalOutput;

  return {
    sessionId,
    isStreaming: Boolean(isStreaming),
    session: {
      rounds: perf.rounds,
      steps: perf.steps,
      tps: perf.tps,
      modelDurationSec: perf.modelDurationSec,
      toolDurationSec: perf.toolDurationSec,
      ttftSec: perf.ttftSec,
    },
    token: {
      totalTokens,
      cacheHitRatePct,
      uncachedInputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
    },
    context: {
      usedTokens: promptTokens,
      limitTokens,
      usedPct,
      systemPromptTokens,
      toolDefinitionTokens,
      chatMessageTokens,
    },
  };
}

function buildSessionSummary(sId, metrics, isRunning, title = null) {
  const usages = metrics.generationUsages;
  const lastUsage = usages.length > 0 ? usages[usages.length - 1] : null;
  const promptTokens = lastUsage ? (lastUsage.inputTokens + lastUsage.cacheReadTokens) : 0;
  const modelName = lastUsage ? (lastUsage.modelName || '') : '';
  const { limitTokens, observedCompactionTokens } = resolveContextLimit({ modelName, usages, promptTokens });
  const turnCalls = metrics.turnCalls || 0;
  const turnTokens = metrics.turnTokens;
  const perf = metrics.perf || { rounds: 1, steps: 0, tps: null, samplesCount: 0, lastRequestTps: null, modelDurationSec: 0, toolDurationSec: 0, ttftSec: null };
  const telemetry = buildSessionTelemetry({
    sessionId: sId,
    isStreaming: isRunning,
    perf,
    promptTokens,
    totalInput: metrics.inputTokens || 0,
    totalCache: metrics.cacheReadTokens || 0,
    totalOutput: metrics.outputTokens || 0,
    modelName,
    limitTokens,
  });
  return {
    ...(title ? { title } : {}),
    isRunning,
    turnCalls,
    turnTokens,
    turnStartedAt: metrics.turnStartedAt || null,
    promptTokens,
    latestInput: lastUsage ? lastUsage.inputTokens : 0,
    latestCacheRead: lastUsage ? lastUsage.cacheReadTokens : 0,
    latestOutput: lastUsage ? lastUsage.outputTokens : 0,
    latestThinking: lastUsage ? lastUsage.thinkingTokens : 0,
    latestResponse: lastUsage ? lastUsage.responseTokens : 0,
    modelName,
    totalTokens: metrics.tokensFromDb || 0,
    totalInputTokens: metrics.inputTokens || 0,
    totalCacheReadTokens: metrics.cacheReadTokens || 0,
    totalOutputTokens: metrics.outputTokens || 0,
    totalThinkingTokens: metrics.thinkingTokens || 0,
    totalResponseTokens: metrics.responseTokens || 0,
    compactionLimit: limitTokens,
    observedCompactionTokens,
    turnsCount: usages.length,
    rounds: perf.rounds,
    steps: perf.steps,
    samplesCount: perf.samplesCount ?? 0,
    tps: perf.tps,
    lastRequestTps: perf.lastRequestTps ?? null,
    modelDurationSec: perf.modelDurationSec,
    toolDurationSec: perf.toolDurationSec,
    ttftSec: perf.ttftSec,
    telemetry,
  };
}

function buildSwarmRollup(rootId, getMetricsForSession, summaries) {
  const roster = summaries.swarmRosters.get(rootId) || null;
  const childIds = summaries.childrenByRoot.get(rootId);
  const memberIds = new Set([rootId]);
  if (childIds) {
    for (const cId of childIds) memberIds.add(cId);
  }
  if (roster) {
    for (const mId of roster.membersBySessionId.keys()) memberIds.add(mId);
  }
  if (memberIds.size <= 1 && !roster) return null;

  const members = [];
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalResponseTokens = 0;
  let totalCostUsd = 0;
  let totalRounds = 0;
  let totalSteps = 0;
  let modelDurationSec = 0;
  let toolDurationSec = 0;
  let activeCount = 0;

  for (const mId of memberIds) {
    const m = getMetricsForSession(mId);
    const rosterEntry = roster?.membersBySessionId.get(mId);
    if (!m && !rosterEntry) continue;

    const input = m?.inputTokens || 0;
    const cacheRead = m?.cacheReadTokens || 0;
    const output = m?.outputTokens || 0;
    const thinking = m?.thinkingTokens || 0;
    const response = m?.responseTokens || 0;
    const totalTokens = m?.tokensFromDb || (input + cacheRead + output);
    const cost = typeof m?.costUsd === 'number' ? m.costUsd : 0;
    const isRunning = summaries.running.has(mId);
    const lastUsage = m?.generationUsages?.length > 0 ? m.generationUsages[m.generationUsages.length - 1] : null;
    const modelName = lastUsage?.modelName || m?.topModel || rosterEntry?.modelName || '';
    const perf = m?.perf;

    totalInputTokens += input;
    totalCacheReadTokens += cacheRead;
    totalOutputTokens += output;
    totalThinkingTokens += thinking;
    totalResponseTokens += response;
    totalCostUsd += cost;
    totalRounds += perf?.rounds || (m ? 1 : 0);
    totalSteps += perf?.steps || 0;
    modelDurationSec += perf?.modelDurationSec || 0;
    toolDurationSec += perf?.toolDurationSec || 0;
    if (isRunning) activeCount++;

    const role = mId === rootId
      ? 'coordinator'
      : (rosterEntry?.role || (roster ? 'worker' : 'subagent'));
    const name = mId === rootId
      ? (rosterEntry?.name || 'coordinator')
      : (rosterEntry?.name || summaries.agentNames.get(mId) || summaries.titles.get(mId) || `#${mId.slice(0, 8)}`);

    members.push({
      sessionId: mId,
      name,
      role,
      ...(modelName ? { modelName } : {}),
      isRunning,
      ...(rosterEntry?.killed ? { killed: true } : {}),
      totalTokens,
      ...(cost > 0 ? { costUsd: Math.round(cost * 10000) / 10000 } : {}),
      turnsCount: m?.generationUsages?.length || 0,
    });
  }

  if (members.length <= 1 && !roster) return null;

  members.sort((a, b) => {
    if (a.sessionId === rootId) return -1;
    if (b.sessionId === rootId) return 1;
    return (b.totalTokens - a.totalTokens) || a.name.localeCompare(b.name);
  });

  const totalTokens = totalInputTokens + totalCacheReadTokens + totalOutputTokens;
  const totalPrompt = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatePct = totalPrompt > 0 ? Math.round((totalCacheReadTokens / totalPrompt) * 1000) / 10 : null;
  const title = roster?.title || summaries.titles.get(rootId) || null;

  return {
    coordinatorId: rootId,
    ...(title ? { title } : {}),
    isNativeSwarm: Boolean(roster),
    memberCount: members.length,
    activeCount,
    totalTokens,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    totalThinkingTokens,
    totalResponseTokens,
    cacheHitRatePct,
    costUsd: Math.round(totalCostUsd * 10000) / 10000,
    rounds: totalRounds,
    steps: totalSteps,
    modelDurationSec,
    toolDurationSec,
    members,
  };
}

function readSingleSession(sessionId, dataDir) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  if (sessionId.includes('..') || sessionId.includes('/') || sessionId.includes('\\')) return null;
  const agDir = resolveAntigravityDir(dataDir);
  try {
    hydrateCacheFromDisk(agDir);
    const { metrics } = readSessionSnapshot(path.join(agDir, 'conversations', `${sessionId}.db`));
    if (!metrics) return null;
    const summaries = readConversationSummaries(agDir);
    const parentSessionId = summaries.parents.get(sessionId) || null;
    const resolvedRootId = parentSessionId ? resolveHierarchyRoot(sessionId, summaries.parents) : null;
    const swarmRootId = resolvedRootId && resolvedRootId !== sessionId ? resolvedRootId : null;
    const agentName = summaries.agentNames.get(sessionId) || null;
    const title = summaries.titles.get(sessionId) || summaries.swarmRosters.get(sessionId)?.title || null;
    let swarm = null;
    if (summaries.childrenByRoot.has(sessionId) || summaries.swarmRosters.has(sessionId)) {
      const convDir = path.join(agDir, 'conversations');
      swarm = buildSwarmRollup(sessionId, mId => {
        if (mId === sessionId) return metrics;
        if (!mId || mId.includes('..') || mId.includes('/') || mId.includes('\\')) return null;
        try {
          return readSessionSnapshot(path.join(convDir, `${mId}.db`)).metrics;
        } catch {
          return null;
        }
      }, summaries);
    }
    return {
      sessionId,
      ...buildSessionSummary(
        sessionId,
        metrics,
        summaries.running.has(sessionId),
        title,
      ),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(swarmRootId ? { swarmRootId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(swarm ? { swarm } : {}),
      totalThinkingTokens: metrics.thinkingTokens,
      totalResponseTokens: metrics.responseTokens,
      turnOutputTokens: metrics.turnOutputTokens,
      turnsCount: metrics.generationRowCount,
    };
  } catch {
    return null;
  }
}

module.exports = {
  computeStats,
  readSingleSession,
  readSessionTitle,
  extractSessionPerformanceMetrics,
  resolveContextLimit,
  resolveVerifiedContextLimit,
  buildSessionTelemetry,
  pairGenerationDates,
  decodeVarint,
  parseProtoFields,
  decodeGenMetadata,
  decodeStepTimestamp,
  resolveOfficialModelId,
  computeGenerationCostUsd,
  classifyQuotaPool,
  FAST_SCAN_TTL,
  getCacheFilePath,
  getAttributionFilePath,
  hashAccountIdentity,
  maskEmailAddress,
  recordAccountObservation,
  setAccountAlias,
  getAccountsStateSnapshot,
  flushAttributionStores,
  resetAttributionRuntimeState,
};

if (require.main === module) {
  console.log(JSON.stringify(computeStats(true), null, 2));
}
