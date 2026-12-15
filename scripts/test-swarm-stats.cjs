#!/usr/bin/env node
/**
 * Focused tests for Swarm & Subagent hierarchy rollup, session route detection,
 * Swarm i18n rules, and SessionStatsCard rendering.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const repoRoot = path.join(__dirname, '..');
const { computeStats, readSingleSession } = require('./aggregate-stats.cjs');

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

function createConvDb(convDir, id, usages, startSec) {
  const db = new DatabaseSync(path.join(convDir, `${id}.db`));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
  usages.forEach((u, idx) => {
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, makeUsage(...u));
  });
  db.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)').run(0, 14, null, makeTimestamp(startSec));
  db.prepare('INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, ?, ?, ?)').run(1, 15, null, makeTimestamp(startSec + 5));
  db.close();
}

console.log('--- Testing Swarm & Subagent Rollup, Route & UI ---');

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-swarm-'));
process.on('exit', () => {
  try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch {}
});

const convDir = path.join(fixtureDir, 'conversations');
const brainDir = path.join(fixtureDir, 'brain');
fs.mkdirSync(convDir, { recursive: true });

const coordId = 'swarm-coord-1';
const workerAId = 'swarm-worker-a';
const workerBId = 'swarm-worker-b';
const nestedId = 'swarm-nested-c';

const baseSec = Math.floor(Date.now() / 1000) - 120;
createConvDb(convDir, coordId, [[1000, 200, 9000, 50, 150, 'gemini-4-hydrogen']], baseSec);
createConvDb(convDir, workerAId, [[2000, 400, 18000, 100, 300, 'gemini-3.8-flash']], baseSec + 10);
createConvDb(convDir, workerBId, [[3000, 600, 27000, 150, 450, 'gemini-3.8-flash']], baseSec + 20);
createConvDb(convDir, nestedId, [[500, 100, 4500, 20, 80, 'gemini-3.8-flash']], baseSec + 30);

// Native swarm roster under coordinator brain
const swarmDir = path.join(brainDir, coordId, '.system_generated', 'swarm');
fs.mkdirSync(swarmDir, { recursive: true });
fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({
  title: 'Swarm Test Feature',
  members: {
    coordinator: { conversation_id: coordId, role: 'coordinator', killed: false, model: 'gemini-4-hydrogen' },
    'fix-ui': { conversation_id: workerAId, role: 'worker', killed: false, model: 'gemini-3.8-flash' },
    auditor: { conversation_id: workerBId, role: 'worker', killed: true, model: 'gemini-3.8-flash' },
  },
}));

// Summaries DB linking workerBId -> coordId and nestedId -> workerAId (depth 2)
const summaries = new DatabaseSync(path.join(fixtureDir, 'conversation_summaries.db'));
summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, status TEXT, not_fully_idle numeric, parent_conversation_id TEXT, agent_name TEXT);');
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(coordId, 'Swarm Coord Title', '', 'CASCADE_RUN_STATUS_IDLE', 0, '', '');
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(workerAId, '', '', 'CASCADE_RUN_STATUS_RUNNING', 0, coordId, 'fix-ui');
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(workerBId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, coordId, 'auditor');
summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)').run(nestedId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, workerAId, 'DeepInvestigator');
summaries.close();

const prevDataDir = process.env.ANTIGRAVITY_DATA_DIR;
const prevCacheDisable = process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
process.env.ANTIGRAVITY_DATA_DIR = fixtureDir;
process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = '1';

try {
  const stats = computeStats(true, fixtureDir);
  const expectedGlobal = (1000 + 200 + 9000) + (2000 + 400 + 18000) + (3000 + 600 + 27000) + (500 + 100 + 4500);
  assert.strictEqual(stats.kpis.lifetimeTokensRaw, expectedGlobal, 'Global lifetimeTokens must count each conversation DB exactly once (no double counting)');

  const coord = stats.sessions[coordId];
  assert.ok(coord && coord.swarm, 'Coordinator session should carry swarm rollup');
  assert.strictEqual(coord.swarm.isNativeSwarm, true);
  assert.strictEqual(coord.swarm.memberCount, 4, 'Swarm rollup must include coordinator + workers + depth-2 descendant');
  assert.strictEqual(coord.swarm.activeCount, 1, 'Active count must track running workerAId');
  assert.strictEqual(coord.swarm.totalTokens, expectedGlobal, 'Swarm rollup totalTokens must sum entire hierarchy');
  assert.strictEqual(coord.swarm.members[0].sessionId, coordId, 'Coordinator must appear first in members list');
  assert.strictEqual(coord.swarm.members[0].role, 'coordinator');
  const killedMember = coord.swarm.members.find(m => m.sessionId === workerBId);
  assert.strictEqual(killedMember?.killed, true, 'Killed flag from members.json must propagate');

  const singleCoord = readSingleSession(coordId, fixtureDir);
  assert.ok(singleCoord?.swarm, 'readSingleSession on coordinator must attach swarm rollup');
  assert.strictEqual(singleCoord.swarm.totalTokens, expectedGlobal);

  const singleNested = readSingleSession(nestedId, fixtureDir);
  assert.strictEqual(singleNested?.parentSessionId, workerAId);
  assert.strictEqual(singleNested?.swarmRootId, coordId, 'Depth-2 worker must resolve swarmRootId to coordinator');
  assert.strictEqual(singleNested?.agentName, 'DeepInvestigator');
  console.log('PASS: Swarm hierarchy rollup, depth-2 root resolution, and no-double-counting verified');

  // Verify SessionStatsCard renders Swarm Team tab & member list
  const prevWindow = global.window;
  const prevDoc = global.document;
  const prevNavigator = global.navigator;
  const prevLocalStorage = global.localStorage;
  global.window = {
    location: { pathname: `/c/${coordId}` },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  global.document = undefined;
  global.navigator = { language: 'en-US' };
  global.localStorage = { getItem: () => 'en', setItem() {} };

  require.extensions['.ts'] = (mod, filename) => {
    const src = fs.readFileSync(filename, 'utf8');
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    }).outputText;
    mod._compile(out, filename);
  };
  require.extensions['.tsx'] = require.extensions['.ts'];

  const { LanguageProvider } = require(path.join(repoRoot, 'src', 'i18n', 'LanguageContext.tsx'));
  const { SessionStatsCard } = require(path.join(repoRoot, 'src', 'components', 'stats', 'SessionStatsCard.tsx'));
  const html = renderToStaticMarkup(
    React.createElement(LanguageProvider, { initialLang: 'en' },
      React.createElement(SessionStatsCard, { sessions: stats.sessions })
    )
  );
  assert(html.includes('Swarm Team (4)'), 'SessionStatsCard must render Swarm Team toggle with member count');
  assert(html.includes('Members (4)'), 'SessionStatsCard must render Swarm members toggle');
  assert(html.includes('1 active'), 'SessionStatsCard must reflect active Swarm worker count');
  assert(html.includes('66.3K'), 'SessionStatsCard must display rolled-up Swarm total tokens');
  console.log('PASS: SessionStatsCard renders Swarm rollup & controls');

  // Verify resolveActiveSessionId skips sidebar [data-cascade-id]
  const standalonePath = path.join(repoRoot, 'hosts', 'antigravity', 'src', 'standalone.tsx');
  const standaloneSrc = fs.readFileSync(standalonePath, 'utf8');
  assert(standaloneSrc.includes('[data-testid="conversation-view"][data-cascade-id]'), 'standalone.tsx must prefer conversation-view over sidebar items');
  assert(standaloneSrc.includes('/\\/forked\\/[a-zA-Z0-9_-]+\\/([a-zA-Z0-9_-]+)/'), 'standalone.tsx must parse /forked/ routes');
  console.log('PASS: standalone.tsx route & conversation-view selector verified');

  // Verify loader.pushSessionUpdate tolerates non-Set 2nd arg (e.g. Array.prototype.forEach index)
  const loader = require(path.join(repoRoot, 'hosts', 'antigravity', 'scripts', 'loader.cjs'));
  assert.doesNotThrow(() => {
    [nestedId, workerAId].forEach(loader.pushSessionUpdate);
    loader.pushSessionUpdate(coordId, 0);
  }, 'pushSessionUpdate must guard visited against non-Set arguments');
  console.log('PASS: loader.pushSessionUpdate guards visited against Array.forEach index');

  global.window = prevWindow;
  global.document = prevDoc;
  global.navigator = prevNavigator;
  global.localStorage = prevLocalStorage;
} finally {
  if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
  else process.env.ANTIGRAVITY_DATA_DIR = prevDataDir;
  if (prevCacheDisable === undefined) delete process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
  else process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = prevCacheDisable;
}

console.log('ALL Swarm Stats & UI tests passed!\n');
