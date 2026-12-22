const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { computeStats, readSingleSession, readSessionTitle, resolveContextLimit, resolveVerifiedContextLimit } = require('./aggregate-stats.cjs');

console.log('--- Testing Context Usage Feature & Session Metadata ---');

const stats = computeStats(true);

assert.ok(stats, 'Stats should be computed');
assert.ok(stats.sessions, 'Stats should contain sessions dictionary');
assert.strictEqual(typeof stats.sessions, 'object', 'sessions must be an object');

const sessionIds = Object.keys(stats.sessions);
console.log(`PASS: Found ${sessionIds.length} sessions with per-session context metadata`);

if (sessionIds.length > 0) {
  const sample = stats.sessions[sessionIds[0]];
  assert.ok('promptTokens' in sample, 'Session should have promptTokens');
  assert.ok('latestInput' in sample, 'Session should have latestInput');
  assert.ok('latestCacheRead' in sample, 'Session should have latestCacheRead');
  assert.ok('latestOutput' in sample, 'Session should have latestOutput');
  assert.ok(sample.compactionLimit >= 256000, 'Compaction limit should be at least 256,000 (256k)');
  console.log('PASS: Sample session context structure verified:', {
    promptTokens: sample.promptTokens,
    latestInput: sample.latestInput,
    latestCacheRead: sample.latestCacheRead,
    compactionLimit: sample.compactionLimit,
  });

  // Warm up single-session path
  readSingleSession(sessionIds[0]);

  // Test readSingleSession (Fast-Path)
  console.log('--- Testing readSingleSession Fast-Path ---');
  const t0 = performance.now();
  const directSession = readSingleSession(sessionIds[0]);
  const duration = performance.now() - t0;

  assert.ok(directSession, 'Direct single session read should succeed');
  assert.strictEqual(directSession.sessionId, sessionIds[0]);
  assert.strictEqual(directSession.promptTokens, sample.promptTokens, 'Prompt tokens should match');
  assert.strictEqual(directSession.compactionLimit, sample.compactionLimit);
  // Includes the summaries-DB run-state lookup; still far below one full rescan.
  assert.ok(duration < 60, `Fast-path read should be < 60ms, got ${duration.toFixed(2)}ms`);
  console.log(`PASS: readSingleSession executed in ${duration.toFixed(2)}ms with matching ground truth`);

  // Edge cases
  assert.strictEqual(readSingleSession('non-existent-session-id-12345'), null);
  assert.strictEqual(readSingleSession('../traversal'), null);
  assert.strictEqual(readSingleSession(null), null);
  console.log('PASS: readSingleSession edge cases handled gracefully');
}

// --- Deterministic fixture: turn boundaries, run state, and brand-new conversations ---
console.log('--- Testing per-turn totals + run state on a synthetic session ---');

function encodeVarint(num) {
  const bytes = [];
  let v = BigInt(num);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function makeUsage(input, output, cache, thinking, response, modelName = 'gemini-3.8-flash') {
  // Same nesting as the real BLOB: outer 1 -> message, message.4 -> usage, message.19 -> model.
  const usage = Buffer.concat([
    Buffer.concat([Buffer.from([0x10]), encodeVarint(input)]),
    Buffer.concat([Buffer.from([0x18]), encodeVarint(output)]),
    Buffer.concat([Buffer.from([0x28]), encodeVarint(cache)]),
    Buffer.concat([Buffer.from([0x48]), encodeVarint(thinking)]),
    Buffer.concat([Buffer.from([0x50]), encodeVarint(response)]),
  ]);
  const model = Buffer.from(modelName, 'utf8');
  const message = Buffer.concat([
    Buffer.from([0x22, usage.length]), usage,
    Buffer.from([0x9a, 0x01, model.length]), model,
  ]);
  return Buffer.concat([Buffer.from([0x0a, message.length]), message]);
}

function makeTimestamp(seconds) {
  const inner = Buffer.concat([Buffer.from([0x08]), encodeVarint(seconds)]);
  return Buffer.concat([Buffer.from([0x0a, inner.length]), inner]);
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-context-'));
process.on('exit', () => {
  try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch {}
});

const convDir = path.join(fixtureDir, 'conversations');
fs.mkdirSync(convDir, { recursive: true });

const turnStartSec = 1790000000;
const runningId = 'fixture-running';
const freshId = 'fixture-fresh';

const runningDb = new DatabaseSync(path.join(convDir, `${runningId}.db`));
runningDb.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
const usages = [
  [100, 50, 1000, 10, 40],
  [10, 20, 1100, 5, 15],
  [5, 7, 1200, 2, 5],
  [6, 8, 1300, 3, 5],
];
usages.forEach((u, i) => runningDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(i, makeUsage(...u)));
const steps = [
  [0, 14, makeTimestamp(turnStartSec)],
  [1, 15, makeTimestamp(turnStartSec + 5)],
  [2, 15, makeTimestamp(turnStartSec + 10)],
  [3, 14, makeTimestamp(turnStartSec + 20)],
  [4, 15, makeTimestamp(turnStartSec + 25)],
  [5, 132, makeTimestamp(turnStartSec + 26)],
  [6, 15, makeTimestamp(turnStartSec + 30)],
];
for (const [idx, type, meta] of steps) {
  runningDb.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)').run(idx, type, type === 132 ? Buffer.from('{"tool":"run_command"}') : null, meta);
}
runningDb.close();

// A conversation whose first model call has not landed yet: no gen_metadata rows.
const freshDb = new DatabaseSync(path.join(convDir, `${freshId}.db`));
freshDb.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
freshDb.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)').run(0, 14, null, makeTimestamp(turnStartSec));
freshDb.close();

const switchedId = 'fixture-model-switch';
const switchedDb = new DatabaseSync(path.join(convDir, `${switchedId}.db`));
switchedDb.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
switchedDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeUsage(700000, 100, 0, 20, 80, 'gemini-4-neon'));
switchedDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeUsage(128000, 100, 0, 20, 80, 'claude-sonnet-5-5'));
switchedDb.close();

const summaries = new DatabaseSync(path.join(fixtureDir, 'conversation_summaries.db'));
summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, status TEXT, not_fully_idle numeric);');
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(runningId, 'CASCADE_RUN_STATUS_RUNNING', 0);
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(freshId, 'CASCADE_RUN_STATUS_IDLE', 0);
summaries.close();

const previousDataDir = process.env.ANTIGRAVITY_DATA_DIR;
const previousCacheFlag = process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
process.env.ANTIGRAVITY_DATA_DIR = fixtureDir;
process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = '1';

try {
  const turnExpected = (5 + 1200 + 7) + (6 + 1300 + 8);
  const single = readSingleSession(runningId);
  assert.ok(single, 'Fixture session should be readable');
  assert.strictEqual(single.turnCalls, 2, 'Only calls after the last user input count toward the turn');
  assert.strictEqual(single.turnTokens, turnExpected, 'Turn tokens must sum exactly the last two generations');
  assert.strictEqual(single.promptTokens, 6 + 1300, 'Context occupancy stays the last completed request');
  assert.strictEqual(single.isRunning, true, 'RUNNING in conversation_summaries must surface as isRunning');
  assert.strictEqual(single.turnStartedAt, (turnStartSec + 20) * 1000, 'Turn start comes from the last user step timestamp');

  const fresh = readSingleSession(freshId);
  assert.ok(fresh, 'A conversation without generations must still return a snapshot');
  assert.strictEqual(fresh.promptTokens, 0);
  assert.strictEqual(fresh.turnCalls, 0);
  assert.strictEqual(fresh.isRunning, false);

  const switched = readSingleSession(switchedId);
  assert.strictEqual(switched.modelName, 'claude-sonnet-5-5');
  assert.strictEqual(switched.promptTokens, 128000);
  assert.strictEqual(switched.compactionLimit, 256000, 'Neon history must not increase the current Sonnet limit');
  assert.strictEqual(switched.observedCompactionTokens, null, 'Switching models is not a compaction');
  assert.strictEqual(switched.telemetry.context.limitTokens, 256000);
  assert.strictEqual(switched.telemetry.context.usedPct, 50);
  assert.strictEqual(switched.totalTokens, 828200, 'Both models still count toward session tokens');

  assert.strictEqual(readSessionTitle(runningId), null, 'Minimal summaries table without title/preview must return null');

  const fixtureStats = computeStats(true);
  assert.strictEqual(fixtureStats.sessions[runningId].isRunning, true);
  assert.strictEqual(fixtureStats.sessions[runningId].turnCalls, 2);
  assert.strictEqual(fixtureStats.sessions[runningId].turnTokens, turnExpected);
  assert.strictEqual(fixtureStats.sessions[freshId].isRunning, false);
  assert.strictEqual(fixtureStats.sessions[freshId].turnCalls, 0);
  assert.strictEqual(fixtureStats.sessions[switchedId].compactionLimit, 256000);
  assert.strictEqual(fixtureStats.sessions[switchedId].telemetry.context.usedPct, 50);
  assert.strictEqual(fixtureStats.sessions[switchedId].totalTokens, 828200);
  assert.strictEqual(fixtureStats.sessions[switchedId].costUsd, 2.3585, 'Both models still count toward session spend');
  console.log('PASS: per-turn totals, zero-state snapshot and run state verified');
} finally {
  if (previousDataDir === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
  else process.env.ANTIGRAVITY_DATA_DIR = previousDataDir;
  if (previousCacheFlag === undefined) delete process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
  else process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = previousCacheFlag;
}

// --- Conversation title normalization & propagation ---
const titleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-titles-'));
process.on('exit', () => {
  try { fs.rmSync(titleDir, { recursive: true, force: true }); } catch {}
});
const titleConvDir = path.join(titleDir, 'conversations');
fs.mkdirSync(titleConvDir, { recursive: true });
for (const id of ['titled', 'preview-only', 'blank']) {
  const db = new DatabaseSync(path.join(titleConvDir, `${id}.db`));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, makeUsage(10, 5, 100, 2, 3));
  db.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)').run(0, 14, null, makeTimestamp(turnStartSec));
  db.close();
}
const titleSumDb = new DatabaseSync(path.join(titleDir, 'conversation_summaries.db'));
titleSumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, status TEXT, not_fully_idle numeric, title TEXT, preview TEXT);');
titleSumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('titled', 'CASCADE_RUN_STATUS_IDLE', 0, '  Explicit   Title  ', 'Ignored preview');
const longPreview = `  First\nline\t${'x'.repeat(130)}  `;
titleSumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('preview-only', 'CASCADE_RUN_STATUS_IDLE', 0, '   ', longPreview);
titleSumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('blank', 'CASCADE_RUN_STATUS_IDLE', 0, '', '   \n ');
titleSumDb.close();

assert.strictEqual(readSessionTitle('titled', titleDir), 'Explicit Title');
const normalizedPreview = readSessionTitle('preview-only', titleDir);
assert.ok(normalizedPreview && normalizedPreview.startsWith('First line ') && normalizedPreview.endsWith('…'));
assert.strictEqual(normalizedPreview.length, 120);
assert.strictEqual(readSessionTitle('blank', titleDir), null);
for (const badId of ['../titled', 'a/b', 'a\\b', '', null]) {
  assert.strictEqual(readSessionTitle(badId, titleDir), null);
}
const prevDisableCache = process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = '1';
try {
  const titleStats = computeStats(true, titleDir);
  assert.strictEqual(titleStats.sessions.titled.title, 'Explicit Title');
  assert.strictEqual(titleStats.sessions['preview-only'].title, normalizedPreview);
  assert.strictEqual(Object.hasOwn(titleStats.sessions.blank, 'title'), false);
  assert.strictEqual(readSingleSession('titled', titleDir).title, 'Explicit Title');
  assert.strictEqual(readSingleSession('preview-only', titleDir).title, normalizedPreview);
  assert.strictEqual(Object.hasOwn(readSingleSession('blank', titleDir), 'title'), false);
} finally {
  if (prevDisableCache === undefined) delete process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
  else process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = prevDisableCache;
}
console.log('PASS: conversation title normalization and session propagation verified');

// --- Verified context limit & compaction sniffer ---
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'gemini-4-neon' }), 512000);
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'claude-opus-5-5' }), 512000);
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'claude-sonnet-5-5' }), 256000);
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'gemini-3.8-flash' }), 256000);
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'gemini-4-neon', promptTokens: 540000 }), 1000000);
assert.strictEqual(
  resolveVerifiedContextLimit({ modelName: 'gemini-4-neon', liveLimits: { 'gemini-4-neon': 750000 } }),
  750000
);
assert.strictEqual(
  resolveVerifiedContextLimit({ modelName: 'Orchestrator (Custom-Alpha)', liveLimits: { 'custom-alpha': 400000 } }),
  400000
);
assert.strictEqual(
  resolveVerifiedContextLimit({ modelName: 'custom-alpha', promptTokens: 420000, liveLimits: { 'custom-alpha': 400000 } }),
  400000,
  'A valid host limit must remain authoritative even when observations exceed it'
);
assert.strictEqual(
  resolveVerifiedContextLimit({ modelName: 'gemini-4-neon', liveLimits: { 'gemini-4-neon': 500 } }),
  512000,
  'Invalid host limits below 1000 must be ignored'
);
for (const unknown of ['', 'Recorded model', 'future-model', null, undefined]) {
  assert.strictEqual(resolveVerifiedContextLimit({ modelName: unknown, promptTokens: 1000 }), null);
}
console.log('PASS: resolveVerifiedContextLimit resolves verified tiers, live limits, and returns null for unknown models');

// --- Adaptive context limit & compaction sniffer ---
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-hydrogen', promptTokens: 266816 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-helium', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-pro-orchestrator-g1-pro', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'orchestrator-carbon', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'Orchestrator (Carbon)', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-high', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'orchestrator-worker', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-carbon', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-neon', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'Orchestrator Gemini 4 Neon High', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'Orchestrator Claude Opus 5.5 Medium', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'claude-opus-5-5-medium', promptTokens: 100000 }).limitTokens, 512000);
assert.strictEqual(resolveContextLimit({ modelName: 'Orchestrator Claude Sonnet 5.5 Medium', promptTokens: 100000 }).limitTokens, 256000);
assert.strictEqual(resolveContextLimit({ modelName: 'claude-sonnet-5.5', promptTokens: 100000 }).limitTokens, 256000);
assert.strictEqual(resolveContextLimit({ modelName: 'gemini-4-hydrogen', promptTokens: 540000 }).limitTokens, 1000000);
const sniffed = resolveContextLimit({
  modelName: 'gemini-4-hydrogen',
  usages: [
    { modelName: 'gemini-4-hydrogen', inputTokens: 10000, cacheReadTokens: 300000 },
    { modelName: 'gemini-4-hydrogen', inputTokens: 10000, cacheReadTokens: 100000 },
  ],
  promptTokens: 110000,
});
assert.strictEqual(sniffed.limitTokens, 512000);
assert.strictEqual(sniffed.observedCompactionTokens, 310000);
for (const { name, modelName, usages, limitTokens, observedCompactionTokens } of [
  {
    name: 'official aliases share model history', modelName: 'gemini-4-neon',
    usages: [
      { modelName: 'Orchestrator Gemini 4 Neon High', inputTokens: 540000 },
      { modelName: 'gemini-4-neon', inputTokens: 120000 },
    ],
    limitTokens: 1000000, observedCompactionTokens: 540000,
  },
  ...['claude-sonnet-5-5', undefined].map(interveningModel => ({
    name: `compaction comparison resets across ${interveningModel || 'missing model identity'}`,
    modelName: 'gemini-4-neon',
    usages: [
      { modelName: 'gemini-4-neon', inputTokens: 540000 },
      { modelName: interveningModel, inputTokens: 600000 },
      { modelName: 'gemini-4-neon', inputTokens: 120000 },
    ],
    limitTokens: 1000000, observedCompactionTokens: null,
  })),
  {
    name: 'unattributed history cannot increase the current model limit', modelName: 'gemini-4-neon',
    usages: [{ inputTokens: 1500000 }, { modelName: 'gemini-4-neon', inputTokens: 120000 }],
    limitTokens: 512000, observedCompactionTokens: null,
  },
  {
    name: 'custom model names match ignoring case and surrounding whitespace', modelName: 'custom-alpha',
    usages: [{ modelName: ' CUSTOM-ALPHA ', inputTokens: 540000 }, { modelName: 'Custom-Alpha', inputTokens: 120000 }],
    limitTokens: 1000000, observedCompactionTokens: 540000,
  },
  {
    name: 'custom model prefixes do not share history', modelName: 'custom-alpha',
    usages: [{ modelName: 'custom-alpha-large', inputTokens: 540000 }, { modelName: 'custom-alpha', inputTokens: 120000 }],
    limitTokens: 256000, observedCompactionTokens: null,
  },
  {
    name: 'missing current identity cannot claim unattributed history', modelName: '',
    usages: [{ inputTokens: 540000 }, { inputTokens: 120000 }],
    limitTokens: 256000, observedCompactionTokens: null,
  },
]) {
  assert.deepStrictEqual(resolveContextLimit({ modelName, usages, promptTokens: 120000 }), {
    limitTokens, observedCompactionTokens,
  }, name);
}
for (const invalidLimit of [500, NaN, Infinity, null, '256000']) {
  assert.strictEqual(resolveVerifiedContextLimit({
    modelName: 'gemini-4-neon', promptTokens: 540000, liveLimits: { 'gemini-4-neon': invalidLimit },
  }), 1000000, 'Invalid host limits still allow the official model tier to step up');
}
assert.strictEqual(resolveVerifiedContextLimit({ modelName: 'custom-alpha', promptTokens: 700000 }), null);
console.log('PASS: resolveContextLimit handles doubled models, tier step-up, and compaction sniffing');

console.log('ALL Context Usage tests passed successfully!\n');
