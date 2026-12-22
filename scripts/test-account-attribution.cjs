#!/usr/bin/env node
/**
 * Focused regression tests for account attribution, anti-mixing quota math,
 * cache-delete resilience, and quota.ts observation epoch guards.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const esbuild = require('esbuild');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antitoken-account-test-'));
const dataDir = path.join(tempDir, 'data');
const convDir = path.join(dataDir, 'conversations');
const cachePath = path.join(tempDir, 'stats-cache.json');
const attrPath = path.join(tempDir, 'account-attribution.json');

fs.mkdirSync(convDir, { recursive: true });
process.env.ANTIGRAVITY_DATA_DIR = dataDir;
process.env.ANTIGRAVITY_STATS_CACHE_PATH = cachePath;
process.env.ANTIGRAVITY_ATTRIBUTION_PATH = attrPath;

const agg = require('./aggregate-stats.cjs');

// Load TS modules via esbuild transform into temp CJS files so we test real TS logic.
function loadTsModule(entryRelPath, outName) {
  const outFile = path.join(tempDir, outName);
  esbuild.buildSync({
    entryPoints: [path.resolve(__dirname, '..', entryRelPath)],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
  return require(outFile);
}

const pricing = loadTsModule('src/services/pricing-service.ts', 'pricing.cjs');
const quotaMod = loadTsModule('hosts/antigravity/src/quota.ts', 'quota.cjs');
const statsService = loadTsModule('src/services/stats-service.ts', 'stats-service.cjs');

// Protobuf encoding helpers for synthetic SQLite gen_metadata + steps
function encodeVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeGenMetadataBlob(modelName, inputTokens, outputTokens) {
  // decodeGenMetadata expects: top.f1 -> { f19=modelName, f4={ f2=inputTokens, f3=outputTokens } }
  const usage = Buffer.concat([
    encodeFieldVarint(2, inputTokens),
    encodeFieldVarint(3, outputTokens),
  ]);
  const f1 = Buffer.concat([
    encodeFieldBytes(19, Buffer.from(modelName, 'utf8')),
    encodeFieldBytes(4, usage),
  ]);
  return encodeFieldBytes(1, f1);
}

function encodeStepMetadataTimestamp(epochMs) {
  const seconds = Math.floor(epochMs / 1000);
  const tsMsg = encodeFieldVarint(1, seconds);
  return encodeFieldBytes(1, tsMsg);
}

function writeSessionDb(sessionId, rows) {
  const dbPath = path.join(convDir, `${sessionId}.db`);
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB);
  `);
  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  const insertStep = db.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)');
  for (const r of rows) {
    const blob = encodeGenMetadataBlob(r.model || 'gemini-3.1-pro-high', r.inputTokens, r.outputTokens);
    insertGen.run(r.idx, blob, blob.length);
    const meta = r.tsMs ? encodeStepMetadataTimestamp(r.tsMs) : null;
    insertStep.run(r.idx, 15, null, meta);
  }
  db.close();
}

async function runTests() {
  let passed = 0;

  // Test 1: Multi-account anti-mixing quota math (reproducing the $49 + $16 vs 30% bug)
  {
    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    const resetTime = new Date(nowMs + 3 * 86400000).toISOString();
    const capturedAt = new Date(nowMs - 60000).toISOString();
    const mockStats = {
      kpis: { lifetimeTokens: '1M', lifetimeTokensRaw: 1_000_000 },
      activity: {
        heatmap: [],
        activeDaysCount: 30,
        totalTasks: 50,
        costTimelineCoverageStartMs: nowMs - 28 * 86400000,
        costTimeline: [
          { ts: nowMs - 4 * 3600000, costUsd: 49.0, pool: 'gemini', accountKey: 'acc_a' },
          { ts: nowMs - 2 * 3600000, costUsd: 16.0, pool: 'gemini', accountKey: 'acc_b' },
          // Unattributed legacy record in same cycle
          { ts: nowMs - 3 * 3600000, costUsd: 10.0, pool: 'gemini' },
          // Post-capture spend (after liveQuota.capturedAt + 1m) must be excluded from numerator
          { ts: nowMs + 5 * 60000, costUsd: 25.0, pool: 'gemini', accountKey: 'acc_b' },
        ],
      },
      accounts: {
        acc_b: {
          kpis: { lifetimeTokens: '200K', lifetimeTokensRaw: 200_000 },
          activeDaysCount: 1,
          dailyStats: {},
          tokenBreakdown: {},
          costTimelineCoverageStartMs: nowMs - 86400000,
        },
      },
      meta: { scannedConversations: 2, updatedAt: new Date(nowMs).toISOString() },
    };

    const liveQuotaB = {
      capturedAt,
      accountKey: 'acc_b',
      weeklyGemini: {
        displayName: 'Gemini',
        bucketId: 'weekly-gemini',
        remainingFraction: 0.7,
        usedFraction: 0.3,
        resetTime,
      },
    };

    const resB = pricing.computeQuotaCycleMetrics(mockStats, liveQuotaB, nowMs);
    assert.equal(resB.pools.gemini.weeklyCostUsd, 16, 'Account B should only count its own $16 spend');
    assert.equal(resB.pools.gemini.totalWeeklyCapUsd, 53.33, 'Cap should be 16 / 0.3 = 53.33, not inflated by Account A');
    assert.equal(resB.pools.gemini.hasUnattributedInCycle, true, 'Should flag unattributed legacy spend in same cycle');
    assert.equal(resB.pools.gemini.isMonthlyExtrapolated, true, 'Account B coverage is 1 day, so past weeks must stay extrapolated');

    // IDE compatibility: without top-level liveQuota.accountKey, falls back to device-wide sum (excluding post-capture spend)
    const liveQuotaIde = {
      capturedAt,
      weeklyGemini: liveQuotaB.weeklyGemini,
    };
    const resIde = pricing.computeQuotaCycleMetrics(mockStats, liveQuotaIde, nowMs);
    assert.equal(resIde.pools.gemini.weeklyCostUsd, 75, 'IDE without accountKey preserves device-wide sum (49+16+10)');
    passed++;
  }

  // Test 2: SQLite native idx attribution, delayed-write guard, same-minute split, and cache-delete resilience
  {
    agg.resetAttributionRuntimeState();
    const t0 = Date.parse('2026-12-03T10:00:00Z');
    const t1 = t0 + 10_000; // 10:00:10 — Account A active
    const tSwitch = t0 + 25_000; // 10:00:25 — switched to Account B
    const t2 = t0 + 40_000; // 10:00:40 — Account B active (same minute as t1!)

    // Observe Account A at t0
    const obsA = agg.recordAccountObservation({
      email: 'alice.secret@example.com',
      tier: 'pro',
      observedAtMs: t0,
    }, dataDir);
    assert.ok(obsA.accountKey && obsA.accountKey.length === 12);

    // Session 1 has row idx=10 at t1 (under A)
    writeSessionDb('sess-1', [
      { idx: 10, inputTokens: 100000, outputTokens: 20000, tsMs: t1 },
    ]);
    const stats1 = agg.computeStats(true, dataDir);
    const tl1 = stats1.activity.costTimeline;
    assert.equal(tl1.length, 1);
    assert.equal(tl1[0].accountKey, obsA.accountKey);

    // Switch to Account B at tSwitch
    const obsB = agg.recordAccountObservation({
      email: 'bob.secret@example.com',
      tier: 'pro',
      observedAtMs: tSwitch,
    }, dataDir);
    assert.notEqual(obsB.accountKey, obsA.accountKey);

    // Session 1 now receives:
    // - idx=11: delayed write from A (tsMs = t1 + 5000 < tSwitch!) -> MUST NOT be attributed to B!
    // - idx=12: genuine B request at t2 (same minute bucket as t1!) -> MUST be attributed to B and split from A!
    writeSessionDb('sess-1', [
      { idx: 10, inputTokens: 100000, outputTokens: 20000, tsMs: t1 },
      { idx: 11, inputTokens: 100000, outputTokens: 20000, tsMs: t1 + 5000 },
      { idx: 12, inputTokens: 100000, outputTokens: 20000, tsMs: t2 },
    ]);
    const stats2 = agg.computeStats(true, dataDir);
    const tl2 = stats2.activity.costTimeline;
    const byAcc = new Map(tl2.map(e => [e.accountKey || 'unattributed', e.costUsd]));
    assert.ok(byAcc.get(obsA.accountKey) > 0, 'Account A frozen row idx=10 preserved');
    assert.ok(byAcc.get(obsB.accountKey) > 0, 'Account B row idx=12 attributed in same minute bucket');
    assert.ok(byAcc.get('unattributed') > 0, 'Delayed row idx=11 (before B confirmedAtMs) stays unattributed, not misattributed to B');
    assert.equal(tl2.length, 3, 'Same minute bucket splits into A, B, and unattributed entries');

    // Verify per-account slice projection
    const sliceB = statsService.selectAccountStats(stats2, obsB.accountKey);
    assert.equal(sliceB.kpis.lifetimeTokensRaw, 120000, 'Single-account slice contains only B tokens');
    assert.equal(sliceB.activity.totalTasks, 0, 'Single-account slice does not fabricate task counts');

    // Flush and verify cache deletion does NOT lose frozen attribution facts, and raw emails never hit disk
    agg.resetAttributionRuntimeState();
    assert.ok(fs.existsSync(attrPath), 'Attribution fact file persisted independently');
    const rawAttrJson = fs.readFileSync(attrPath, 'utf8');
    assert.ok(!rawAttrJson.includes('alice.secret@example.com'), 'Raw email must never be persisted');
    assert.ok(!rawAttrJson.includes('bob.secret@example.com'), 'Raw email must never be persisted');

    if (fs.existsSync(cachePath)) fs.rmSync(cachePath, { force: true });
    // After simulated restart (activeAccountKey is null), recomputing from scratch still preserves A and B frozen facts!
    const statsAfterCacheWipe = agg.computeStats(true, dataDir);
    const tl3 = statsAfterCacheWipe.activity.costTimeline;
    const byAcc3 = new Map(tl3.map(e => [e.accountKey || 'unattributed', e.costUsd]));
    assert.ok(byAcc3.get(obsA.accountKey) > 0, 'Account A attribution survives stats-cache deletion');
    assert.ok(byAcc3.get(obsB.accountKey) > 0, 'Account B attribution survives stats-cache deletion');
    assert.ok(byAcc3.get('unattributed') > 0, 'Unattributed row stays unattributed after restart');
    passed++;
  }

  // Test 3: quota.ts epoch guard against stale in-flight write-back & mid-flight account switch
  {
    const listeners = new Map();
    let currentEmail = 'alice@example.com';
    let resolveQuotaA;

    global.CustomEvent = class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init?.detail; }
    };
    global.window = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); },
      dispatchEvent(evt) { listeners.get(evt.type)?.(evt); },
    };
    const rootEl = {
      __reactFiber$test: {
        memoizedProps: {
          services: {
            core: {
              authService: {
                _lsClient: {
                  getUserStatus: async () => ({
                    userStatus: {
                      email: currentEmail,
                      // Unrecognized tier ID to verify identity survives unknown tier
                      userTier: { id: 'future-unknown-tier', name: 'Mystery Plan' },
                    },
                  }),
                },
              },
              cloudCodeService: {
                retrieveUserQuotaSummary: () => new Promise((resolve) => {
                  resolveQuotaA = resolve;
                }),
              },
            },
          },
        },
      },
    };
    global.document = {
      querySelector: () => rootEl,
      body: { firstElementChild: rootEl },
    };

    quotaMod.resetQuotaStateForTests();
    const inFlightA = quotaMod.fetchLiveQuota(true);
    // Wait a tick for getUserStatus to complete and retrieveUserQuotaSummary to be in flight
    await new Promise(r => setTimeout(r, 20));
    // Simulate account switch + cache invalidation while A's RPC is still in flight
    quotaMod.invalidateLiveQuotaCache();
    assert.equal(global.window.__ANTIGRAVITY_LIVE_QUOTA__, null);

    // Now A's stale RPC resolves — it MUST be discarded due to epoch mismatch!
    resolveQuotaA({
      buckets: [{
        bucketId: 'weekly-gemini',
        displayName: 'Gemini',
        window: 'weekly',
        remainingFraction: 0.1,
        resetTime: new Date(Date.now() + 86400000).toISOString(),
      }],
    });
    const staleResult = await inFlightA;
    assert.equal(staleResult, null, 'Stale in-flight quota from invalidated epoch must be discarded');
    assert.equal(global.window.__ANTIGRAVITY_LIVE_QUOTA__, null, 'Global cache must remain null after stale arrival');

    // Now test mid-flight identity change (before=alice, after=bob) -> must discard mixed snapshot
    quotaMod.resetQuotaStateForTests();
    let callCount = 0;
    rootEl.__reactFiber$test.memoizedProps.services.core.authService._lsClient.getUserStatus = async () => {
      callCount++;
      return {
        userStatus: {
          email: callCount === 1 ? 'alice@example.com' : 'bob@example.com',
          userTier: { id: 'future-unknown-tier', name: 'Mystery Plan' },
        },
      };
    };
    rootEl.__reactFiber$test.memoizedProps.services.core.cloudCodeService.retrieveUserQuotaSummary = async () => ({
      buckets: [{
        bucketId: 'weekly-gemini',
        displayName: 'Gemini',
        window: 'weekly',
        remainingFraction: 0.2,
        resetTime: new Date(Date.now() + 86400000).toISOString(),
      }],
    });
    const mixedResult = await quotaMod.fetchLiveQuota(true);
    assert.equal(mixedResult, null, 'Quota fetched across an identity change must be discarded');

    // Stable identity with unknown tier -> accountKey is still populated independently of detectedAccountTier
    quotaMod.resetQuotaStateForTests();
    rootEl.__reactFiber$test.memoizedProps.services.core.authService._lsClient.getUserStatus = async () => ({
      userStatus: {
        email: 'bob@example.com',
        userTier: { id: 'future-unknown-tier', name: 'Mystery Plan' },
      },
    });
    const stableResult = await quotaMod.fetchLiveQuota(true);
    assert.ok(stableResult && stableResult.accountKey, 'accountKey must be present even when tier is unrecognized');
    assert.equal(stableResult.maskedEmail, 'bo***@example.com');
    passed++;
  }

  // Test 4: v1 -> v2 migration, Strategy A timeline heartbeats, restart non-bridging, three-state logout, out-of-order rejection, snapshotChanged
  {
    agg.resetAttributionRuntimeState();
    const v1AttrPath = path.join(tempDir, 'attribution-v1.json');
    const v1DataDir = path.join(tempDir, 'ag-v1');
    const v1ConvDir = path.join(v1DataDir, 'conversations');
    const v1CachePath = path.join(tempDir, 'cache-v1.json');
    fs.mkdirSync(v1ConvDir, { recursive: true });
    process.env.ANTIGRAVITY_ATTRIBUTION_PATH = v1AttrPath;
    process.env.ANTIGRAVITY_STATS_CACHE_PATH = v1CachePath;

    const v1Salt = '0123456789abcdef0123456789abcdef';
    fs.writeFileSync(v1AttrPath, JSON.stringify({
      version: 1,
      salt: v1Salt,
      accounts: { legacy_acc: { accountKey: 'legacy_acc', maskedEmail: 'le***@example.com', tier: 'pro' } },
      generations: { 'old-sess': { '0': 'legacy_acc' } },
    }), 'utf8');

    const nowBase = Date.now() - 120_000;
    const t0 = Math.floor(nowBase / 1000) * 1000;
    const tBeat = t0 + 30_000;
    const tGap = t0 + 45_000; // in unobserved restart gap
    const tRestart = t0 + 60_000;
    const tLogout = t0 + 70_000;
    const tLogoutEnd = t0 + 80_000;
    const tB = t0 + 90_000;

    // 1. First observation migrates v1 -> v2 while preserving salt/accounts/generations
    const obsA0 = agg.recordAccountObservation({ email: 'a@example.com', tier: 'pro', observedAtMs: t0 }, v1DataDir);
    assert.equal(obsA0.changed, true);
    assert.equal(obsA0.snapshotChanged, true);
    const migrated = JSON.parse(fs.readFileSync(v1AttrPath, 'utf8'));
    assert.equal(migrated.version, 2);
    assert.equal(migrated.salt, v1Salt);
    assert.equal(migrated.generations['old-sess']['0'], 'legacy_acc');
    assert.ok(!JSON.stringify(migrated).includes('a@example.com'));

    // 2. Heartbeat with identical identity/tier/quota returns snapshotChanged: false
    const obsABeat = agg.recordAccountObservation({ email: 'a@example.com', tier: 'pro', observedAtMs: tBeat }, v1DataDir);
    assert.equal(obsABeat.changed, false);
    assert.equal(obsABeat.snapshotChanged, false);

    // 3. Quota change on same account returns snapshotChanged: true
    const obsAQuota = agg.recordAccountObservation({
      email: 'a@example.com',
      tier: 'pro',
      observedAtMs: tBeat + 1_000,
      weeklyGemini: { displayName: 'Gemini', bucketId: 'gemini-weekly', remainingFraction: 0.8, usedFraction: 0.2, resetTime: new Date(tBeat + 86400000).toISOString() },
    }, v1DataDir);
    assert.equal(obsAQuota.changed, false);
    assert.equal(obsAQuota.snapshotChanged, true);

    // 4. Simulated restart: same account observed again at tRestart MUST NOT bridge (tBeat+1s, tRestart)
    agg.resetAttributionRuntimeState();
    const obsARestart = agg.recordAccountObservation({ email: 'a@example.com', tier: 'pro', observedAtMs: tRestart }, v1DataDir);
    assert.equal(obsARestart.accountKey, obsA0.accountKey);
    // Out-of-order observation 300ms earlier must be rejected strictly
    const obsStale = agg.recordAccountObservation({ email: 'b@example.com', tier: 'pro', observedAtMs: tRestart - 300 }, v1DataDir);
    assert.equal(obsStale.ignored, true);
    assert.equal(obsStale.accountKey, obsA0.accountKey);

    // 5. Logout interval [tLogout, tLogoutEnd) blocks active-account fallback after B logs in
    agg.recordAccountObservation({ loggedOut: true, observedAtMs: tLogout }, v1DataDir);
    agg.recordAccountObservation({ loggedOut: true, observedAtMs: tLogoutEnd }, v1DataDir);
    const obsB = agg.recordAccountObservation({ email: 'b@example.com', tier: 'pro', observedAtMs: tB }, v1DataDir);
    assert.notEqual(obsB.accountKey, obsA0.accountKey);

    // Write session BEFORE reset/rescan to test timeline lookup across restart
    agg.resetAttributionRuntimeState();
    if (fs.existsSync(v1CachePath)) fs.rmSync(v1CachePath, { force: true });

    const makeSess = (sid, rows) => {
      const dbPath = path.join(v1ConvDir, `${sid}.db`);
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB);');
      db.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
      const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
      const insStep = db.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        insGen.run(r.idx, encodeGenMetadataBlob('gemini-4-neon', r.inputTokens, r.outputTokens));
        insStep.run(r.idx, 15, null, encodeStepMetadataTimestamp(r.tsMs));
      }
      db.close();
    };
    makeSess('tl-sess', [
      { idx: 0, inputTokens: 100000, outputTokens: 10000, tsMs: t0 + 10_000 },      // inside A [t0, tBeat+1s) -> A
      { idx: 1, inputTokens: 100000, outputTokens: 10000, tsMs: tGap },             // in restart gap -> unattributed
      { idx: 2, inputTokens: 100000, outputTokens: 10000, tsMs: tLogout + 2_000 },  // inside logout [tLogout, tLogoutEnd) -> unattributed even when B is active
      { idx: 3, inputTokens: 100000, outputTokens: 10000, tsMs: tRestart },         // single-observation second (no heartbeat) -> A
    ]);
    // Set B active again right before scanning to prove logout segment blocks fallback to B
    agg.recordAccountObservation({ email: 'b@example.com', tier: 'pro', observedAtMs: tB + 5_000 }, v1DataDir);
    const tlStats = agg.computeStats(true, v1DataDir);
    agg.flushAttributionStores();
    const attrAfter = JSON.parse(fs.readFileSync(v1AttrPath, 'utf8'));
    assert.equal(attrAfter.generations['tl-sess']?.['0'], obsA0.accountKey, 'Row inside pre-restart A segment should attribute to A');
    assert.equal(attrAfter.generations['tl-sess']?.['1'], undefined, 'Row inside unobserved restart gap must stay unattributed');
    assert.equal(attrAfter.generations['tl-sess']?.['2'], undefined, 'Row inside logged-out segment must stay unattributed');
    assert.equal(attrAfter.generations['tl-sess']?.['3'], obsA0.accountKey, 'Row at single-observation second (without heartbeat) should attribute to A');
    assert.ok(tlStats.activity.costTimeline.some(e => e.accountKey === obsA0.accountKey), 'costTimeline should carry recovered A entry');
    passed++;
  }

  console.log(`✅ All ${passed} account attribution & anti-mixing tests passed!`);
}

runTests()
  .catch(err => {
    console.error('❌ Test failed:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    agg.resetAttributionRuntimeState();
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  });
