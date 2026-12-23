#!/usr/bin/env node
/**
 * Test Suite for Antigravity 2.0 UI Chinese Localization Engine
 */

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

console.log('--- Testing Antigravity 2.0 UI Localization (i18n) Engine ---');

// 1. Verify bundle split: main bundle is English-only and reads the optional zh-pack
// (auto-build both if missing)
const bundlePath = path.join(__dirname, '..', 'dist-bundle', 'antigravity-stats-bundle.js');
if (!fs.existsSync(bundlePath)) {
  const { execFileSync } = require('node:child_process');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['run', 'build:bundle'], { cwd: path.join(__dirname, '..'), stdio: 'inherit', shell: true });
}
const contract = require('../src/injection-contract.cjs');
const zhPackPath = path.join(__dirname, '..', 'dist-bundle', contract.ZH_PACK_FILE);
assert(fs.existsSync(bundlePath), 'Bundle file should exist');
assert(fs.existsSync(zhPackPath), 'Zh-pack file should exist (npm run build:bundle builds both)');
const bundleContent = fs.readFileSync(bundlePath, 'utf8');
const zhPackContent = fs.readFileSync(zhPackPath, 'utf8');

assert(bundleContent.includes('AntigravityI18n') || bundleContent.includes('antigravityI18n'), 'Bundle must expose AntigravityI18n');
assert(bundleContent.includes(contract.WINDOW_ZH_PACK), 'Main bundle must read the zh-pack global');
assert(!bundleContent.includes('新建对话'), 'Main bundle must not inline the UI dictionary');
assert(!bundleContent.includes('切换语言'), 'Main bundle must not inline the stats zh translations');
assert(zhPackContent.includes('新建对话'), 'Zh-pack must contain the UI dictionary');
assert(zhPackContent.includes('深度思考中'), 'Zh-pack must contain tool status translations');
assert(zhPackContent.includes('系统设置') || zhPackContent.includes('自定义配置'), 'Zh-pack must contain settings translations');
assert(zhPackContent.includes('切换语言'), 'Zh-pack must contain the stats zh translations');
console.log('PASS: Main bundle is English-only and zh-pack carries both dictionaries');

// 2. Load dictionary definitions directly from TypeScript source for validation
const dictPath = path.join(__dirname, '..', 'hosts', 'antigravity', 'src', 'i18n', 'antigravity-ui-dict.ts');
assert(fs.existsSync(dictPath), 'Dictionary file should exist');
const dictSource = fs.readFileSync(dictPath, 'utf8');

// Basic dictionary syntax and integrity
assert(dictSource.includes('UI_EXACT_MAP'), 'UI_EXACT_MAP should be exported');
assert(dictSource.includes('UI_DYNAMIC_RULES'), 'UI_DYNAMIC_RULES should be exported');
assert(dictSource.includes('EXCLUSION_SELECTORS'), 'EXCLUSION_SELECTORS should be exported');

// Verify exclusion selectors include critical programming safety selectors
const criticalExclusions = [
  'pre',
  'code',
  '.syntax-highlighter',
  '[data-syntax-highlighter]',
  '[data-message-content]',
  '.prose',
  '.markdown-body',
  'textarea',
  '[contenteditable="true"]'
];

for (const sel of criticalExclusions) {
  assert(dictSource.includes(sel), `Exclusion list must contain critical code/chat selector: ${sel}`);
}
console.log('PASS: Critical code block and chat content exclusion selectors verified');

// 2b. Terms that must stay English (see the antigravity-ui-dict.ts header comment)
const keepEnglish = [
  'Skills', 'Rules', 'MCP Servers', 'Hooks', 'Walkthrough',
  'Low', 'Medium', 'High', 'Extra High', 'Error', 'New',
  'Google AI Pro', 'Google AI Ultra',
  'Artifacts', 'Artifact', 'Code Diff', 'Tokens', 'Review', 'Turbo', 'Tab'
];
for (const term of keepEnglish) {
  const mapping = new RegExp(`^\\s*'${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}':`, 'm');
  assert(!mapping.test(dictSource), `${term} must stay English (no Chinese mapping)`);
}

// 2c. Ambiguous Chinese values must stay limited to the known, documented pairs
const pairs = [...dictSource.matchAll(/^\s*'((?:[^'\\]|\\.)*)':\s*'((?:[^'\\]|\\.)*)',?$/gm)];
assert(pairs.length > 150, `Dictionary should keep its entries (found ${pairs.length})`);
const seenChinese = new Map();
const duplicateChinese = new Set();
for (const [, en, zh] of pairs) {
  if (seenChinese.has(zh)) duplicateChinese.add(zh);
  else seenChinese.set(zh, en);
}
assert.deepStrictEqual(
  [...duplicateChinese].sort(),
  ['关闭', '思考强度'],
  `Unexpected duplicate Chinese values: ${[...duplicateChinese].join(', ')}`
);
console.log('PASS: English-only terms, sentence-case lookup, and duplicate-value guard verified');

// 3. Exercise the shipped dictionary and engine (not a copy of the rules)
const ts = require('typescript');
require.extensions['.ts'] = function (module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  module._compile(compiled, filename);
};

const dict = require(dictPath);
const { AntigravityUITranslator } = require(path.join(__dirname, '..', 'hosts', 'antigravity', 'src', 'i18n', 'antigravity-ui-i18n.ts'));

// The engine reads its dictionary from the zh-pack global (as the injected runtime
// does), so simulate an installed pack for the exercises below.
global.window = {};
global.localStorage = { getItem: () => null, setItem() {} };
global.window[contract.WINDOW_ZH_PACK] = {
  statsTranslations: {},
  uiDict: {
    exactMap: dict.UI_EXACT_MAP,
    dynamicRules: dict.UI_DYNAMIC_RULES,
    exclusionSelectors: dict.EXCLUSION_SELECTORS,
  },
};

const engine = new AntigravityUITranslator();

function testTranslate(trimmed) {
  return engine.translateText(trimmed);
}

assert.strictEqual(testTranslate('Thought for 12.3s'), '已思考 12.3 秒');
assert.strictEqual(testTranslate('Thought for 4 seconds'), '已思考 4 秒');
assert.strictEqual(testTranslate('Thought for 1m 20s'), '已思考 1 分 20 秒');
assert.strictEqual(testTranslate('Thought for 3 minutes'), '已思考 3 分钟');
assert.strictEqual(testTranslate('Thought for 2 hours'), '已思考 2 小时');
assert.strictEqual(testTranslate('Worked for 1m'), '已工作 1 分钟');
assert.strictEqual(testTranslate('Worked for 12m'), '已工作 12 分钟');
assert.strictEqual(testTranslate('Worked for 45s'), '已工作 45 秒');
assert.strictEqual(testTranslate('Worked for 2h'), '已工作 2 小时');
assert.strictEqual(testTranslate('Show 1 breakdown'), '展开查看 1 项明细');
assert.strictEqual(testTranslate('Show 7 breakdowns'), '展开查看 7 项明细');
assert.strictEqual(testTranslate('Hide 4 breakdowns'), '收起 4 项明细');
assert.strictEqual(testTranslate('5m ago'), '5 分钟前');
assert.strictEqual(testTranslate('2h ago'), '2 小时前');
assert.strictEqual(testTranslate('3d ago'), '3 天前');
assert.strictEqual(testTranslate('22h'), '22 小时');
assert.strictEqual(testTranslate('1d'), '1 天');
assert.strictEqual(testTranslate('1mo'), '1 个月');
assert.strictEqual(testTranslate('2y'), '2 年');
assert.strictEqual(testTranslate('1M'), null, '1M (tokens) must not translate to 1 minute');
assert.strictEqual(testTranslate('2D'), null, '2D must not translate to 2 days');
assert.strictEqual(testTranslate('3D'), null, '3D must not translate to 3 days');
assert.strictEqual(testTranslate('24 active conversations and 1 archived conversation'), '24 个活动对话与 1 个归档对话');
assert.strictEqual(testTranslate('1 active conversation'), '1 个活动对话');
assert.strictEqual(testTranslate('0 archived conversations'), '0 个归档对话');
assert.strictEqual(testTranslate('Permanently delete anti token including 24 active conversations and 1 archived conversation.'), '永久删除 anti token，包含 24 个活动对话与 1 个归档对话。');
assert.strictEqual(testTranslate('Send feedback as test@gmail.com'), '以此身份发送反馈：test@gmail.com');
assert.strictEqual(testTranslate('3 files'), '3 个文件');
assert.strictEqual(testTranslate('1 file'), '1 个文件');
assert.strictEqual(testTranslate('9 files changed'), '9 个文件已修改');
assert.strictEqual(testTranslate('9 files changed +839 -7 >'), '9 个文件已修改 +839 -7 >');
assert.strictEqual(testTranslate('No automations yet'), '暂无自动化任务');
assert.strictEqual(testTranslate("Run a prompt on a schedule, like a morning summary of yesterday's changes. Runs show up here."), '按定时计划运行提示词，例如每日早间汇总昨日变更。运行记录将显示在这里。');
assert.strictEqual(testTranslate('No automations match “daily”.'), '没有匹配“daily”的自动化任务。');
assert.strictEqual(testTranslate('Step 1 of 3'), '第 1 / 3 步');
assert.strictEqual(testTranslate('An automation with the ID “abc” already exists.'), 'ID 为“abc”的自动化任务已存在。');
assert.strictEqual(testTranslate('Input Box'), '输入框');
assert.strictEqual(testTranslate('Orchestrator Settings'), '编排器设置');
assert.strictEqual(testTranslate('Model cannot be changed while the agent is running'), '智能体运行期间无法切换模型');
assert.strictEqual(
  testTranslate('Model: Gemini 4 Neon High, Model cannot be changed while the agent is running'),
  '模型：Gemini 4 Neon High，智能体运行期间无法切换模型'
);
assert.strictEqual(
  testTranslate('Select model, current: Gemini 4 Neon Medium. Applies to /btw and messages sent after this turn'),
  '选择模型，当前：Gemini 4 Neon Medium（将应用于 /btw 及本轮之后的后续消息）'
);
assert.strictEqual(
  testTranslate('Select model, current: Gemini 4 Neon Medium. Applies to messages sent after this turn'),
  '选择模型，当前：Gemini 4 Neon Medium（将应用于本轮之后的后续消息）'
);
assert.strictEqual(testTranslate('Ask anything'), '输入任何内容');
assert.strictEqual(testTranslate('Zoom In'), '放大');
assert.strictEqual(testTranslate('Reset Zoom'), '重置缩放');
assert.strictEqual(testTranslate('Working — restore split view'), 'Working — 恢复分屏视图');
assert.strictEqual(testTranslate('Preferences'), '偏好设置');
assert.strictEqual(testTranslate('Agent'), '智能体功能');
assert.strictEqual(testTranslate('System'), '系统');
assert.strictEqual(testTranslate('Models & Usage'), '模型与用量');
assert.strictEqual(testTranslate('Configure model selection, orchestrator routing, and API keys.'), '配置模型选择、编排器路由与 API 密钥。');
assert.strictEqual(testTranslate('Manage your plan, model quota, and credits.'), '管理您的订阅计划、模型配额与抵扣积分。');
assert.strictEqual(testTranslate('Light'), '浅色');
assert.strictEqual(testTranslate('Dark'), '深色');
assert.strictEqual(testTranslate('Background color picker'), '背景色取色器');
assert.strictEqual(testTranslate('Toggle Word Wrap (Alt+Z)'), '切换自动换行 (Alt+Z)');
assert.strictEqual(testTranslate('Enable Word Wrap (Alt+Z)'), '开启自动换行 (Alt+Z)');
assert.strictEqual(testTranslate('Disable Word Wrap (Alt+Z)'), '关闭自动换行 (Alt+Z)');
assert.strictEqual(testTranslate('Refresh'), '刷新');
assert.strictEqual(testTranslate('Download File'), '下载文件');
assert.strictEqual(testTranslate('Show in File Explorer'), '在文件资源管理器中显示');
assert.strictEqual(testTranslate('Refresh plan and quota'), '刷新计划与配额');
assert.strictEqual(testTranslate('Delete agent'), '删除智能体');
assert.strictEqual(testTranslate('Close standalone.tsx'), '关闭 standalone.tsx');
assert.strictEqual(testTranslate('Close match'), null, 'Close catch-all must not translate prose');
assert.strictEqual(testTranslate('Close all'), null, 'Close catch-all must not translate generic phrases');
assert.strictEqual(testTranslate('Close issue #123'), null, 'Close catch-all must not translate issue titles');
assert.strictEqual(testTranslate('Fold lines 10-18'), '折叠第 10-18 行');
assert.strictEqual(testTranslate('Unfold lines 10-18'), '展开第 10-18 行');
assert.strictEqual(
  dict.UI_DYNAMIC_RULES.filter((r) => r.pattern.test('Unfold lines 10-18')).length,
  1,
  'Unfold lines rule must not be duplicated/shadowed'
);
assert(dict.EXCLUSION_SELECTORS.includes('.file-viewer-root .line-content > :not(button)'), 'File viewer line content must be excluded except inline action buttons');
assert(dict.EXCLUSION_SELECTORS.includes('.file-viewer-root table'), 'File viewer CSV/TSV tables must be excluded from translation');
assert(!dict.EXCLUSION_SELECTORS.includes('.file-viewer-root .line-content'), 'Gutter comment button inside .line-content must remain translatable');
assert.strictEqual(testTranslate('Keyboard Shortcuts'), '键盘快捷键');
assert.strictEqual(testTranslate('Needs review'), '需要审核');
assert.strictEqual(testTranslate('Show tool arguments'), '显示工具参数');
assert.strictEqual(testTranslate('Plugins'), '插件');
assert.strictEqual(testTranslate('Search plugins...'), '搜索插件…');
assert.strictEqual(testTranslate('Added plugins sync with Antigravity remote.'), '已添加的插件会与 Antigravity 远程环境同步。');
assert.strictEqual(testTranslate('Robotics & Hardware Engineering'), '机器人与硬件工程');
assert.strictEqual(testTranslate('Explore other marketplace plugins'), '探索扩展市场中的其他插件');
assert.strictEqual(testTranslate('See 6 more'), '查看其余 6 项');
assert.strictEqual(testTranslate('+ See 6 more'), '+ 查看其余 6 项');
assert.strictEqual(testTranslate('Close foo.ts'), '关闭 foo.ts');
assert.strictEqual(testTranslate('Close .env'), '关闭 .env');
assert.strictEqual(testTranslate('Close .'), null, 'Bare dot must not match Close <file>');
assert.strictEqual(testTranslate('Close v1.2'), null, 'Version-like dotted token must not match Close <file>');
assert.strictEqual(testTranslate('Close 1.0'), null, 'Numeric dotted token must not match Close <file>');
for (const word of ['all', 'source', 'light', 'dark', 'science', 'business', 'refresh', 'plugins']) {
  assert.strictEqual(testTranslate(word), null, `Lowercase single word "${word}" must stay untranslated`);
}
assert.strictEqual(testTranslate('Most popular first'), '按热门程度排序');
assert.strictEqual(testTranslate('Create plugin'), '创建插件');
assert.strictEqual(testTranslate('Built In'), '内置');
assert.strictEqual(testTranslate('Copy Config File Path'), '复制配置文件路径');
assert.strictEqual(testTranslate('10 tools enabled'), '已启用 10 个工具');
assert.strictEqual(testTranslate('1 tool enabled'), '已启用 1 个工具');
assert.strictEqual(testTranslate('Add Skill'), '添加 Skill');
assert.strictEqual(testTranslate('Upload all local (3)'), '上传全部本地项 (3)');
assert.strictEqual(testTranslate('All'), '全部');
assert.strictEqual(testTranslate('Source'), '来源');
assert.strictEqual(testTranslate('No custom agents yet.'), '暂无自定义智能体。');
assert.strictEqual(testTranslate('See 10 more skills and rules'), '查看其余 10 个 Skill 与 Rule');
assert.strictEqual(testTranslate('Filter skills and rules: All'), '筛选 Skills 与 Rules：全部');
assert.strictEqual(
  testTranslate('Google does not control the availability or functionality of third party developer tools. Your data from third party developer tools connected to your Antigravity instance may be shared with Google. Google will protect any such data in accordance with the Google Privacy Policy, found here:'),
  'Google 不控制第三方开发工具的可用性或功能。与您的 Antigravity 实例连接的第三方开发工具的数据可能会共享给 Google。Google 将依据 Google 隐私政策保护所有此类数据，详情请参阅：'
);
assert.strictEqual(testTranslate('View Usage'), null, 'Model selector View Usage must stay English');
assert.strictEqual(testTranslate('Higher limits on AI Ultra'), null, 'Model selector plan subtitle must stay English');
assert.strictEqual(testTranslate('Upgrade to AI Ultra'), null, 'Model selector upgrade CTA must stay English');
assert.strictEqual(testTranslate('Weekly limit'), null, 'View Usage panel labels must stay English');
assert.strictEqual(testTranslate('5h limit'), null, 'View Usage panel labels must stay English');
assert.strictEqual(
  testTranslate('Agent permissions preset: Turbo, Permissions cannot be changed while the agent is running'),
  '智能体权限预设：Turbo，智能体运行期间无法修改权限'
);
assert.strictEqual(
  testTranslate('You have used some of your weekly limit, it will fully refresh in 6 days, 23 hours.'),
  '您已使用部分本周配额，将在 6 天 23 小时 后完全刷新。'
);
assert.strictEqual(
  testTranslate('You have used all of your 5-hour limit, it will fully refresh in 4 hours, 49 minutes.'),
  '您已使用全部 5 小时配额，将在 4 小时 49 分钟 后完全刷新。'
);
assert.strictEqual(testTranslate('Plugin: chrome-devtools-plugin'), '插件：chrome-devtools-plugin');
assert.strictEqual(testTranslate('Coordinator · 3 of 5 done'), '主协调器 · 已完成 3 / 5');
assert.strictEqual(testTranslate('2 of 4 tasks done'), '已完成 2 / 4 项任务');
assert.strictEqual(testTranslate('Waiting on @coordinator'), '等待 @coordinator');
assert.strictEqual(testTranslate('Working for @coordinator'), '正在为 @coordinator 工作');
assert.strictEqual(testTranslate('last seen 5m ago'), '上次活跃于 5 分钟前');
assert.strictEqual(testTranslate('@worker-1 hit an error'), '@worker-1 发生错误');
assert.strictEqual(testTranslate('No swarm in this conversation'), '当前对话暂无 Swarm');
assert.strictEqual(testTranslate('Toggle Environment Selector'), null, 'Shortcuts page items must remain untranslated');
assert.strictEqual(testTranslate('Shortcuts'), '快捷键指南', 'Shortcuts page header title must translate');
assert.strictEqual(testTranslate('Keyboard shortcuts for quick navigation and control.'), '用于快速导航与控制的键盘快捷键。', 'Shortcuts page subtitle must translate');
assert.strictEqual(testTranslate('Search shortcuts'), null, 'Shortcuts search label must remain English');
assert.strictEqual(testTranslate('Shortcut Ctrl+K for Open Conversation Picker'), null, 'Shortcut aria labels must remain English');
assert.strictEqual(testTranslate('Configure remote control, network secrets, environment variables, and runtime settings for your local and remote environments.'), '配置本地与远程环境的远程控制、网络密钥、环境变量与运行时设置。');
assert(dict.EXCLUSION_SELECTORS.includes('[data-testid^="shortcut-row-"]'), 'Shortcut rows must be excluded from translation');
assert(dict.EXCLUSION_SELECTORS.includes('.max-w-2xl:has([data-testid^="shortcut-row-"]) > .flex-col.gap-8'), 'Shortcuts body list must be excluded while keeping the page header translatable');
assert.strictEqual(testTranslate('Custom prompt from user'), null);
assert.strictEqual(testTranslate('constructor'), null, 'Object.prototype members must not translate');
console.log('PASS: Dynamic RegExp pattern transformations work accurately');

// 4. Whitespace preservation through the real engine
assert.strictEqual(engine.translateText('  \n  New Conversation  \t'), '  \n  新建对话  \t');
assert.strictEqual(engine.translateText('constructor'), null);
console.log('PASS: Whitespace preservation logic works accurately');

// 5. DOM-facing bookkeeping (stores, revert, hot re-injection) in an isolated process
const repoRoot = path.join(__dirname, '..');
const engineProbeScript = `
const fs = require('fs');
const assert = require('assert');
const ts = require(${JSON.stringify(require.resolve('typescript'))});

require.extensions['.ts'] = function (module, filename) {
  const source = fs.readFileSync(filename, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  module._compile(compiled, filename);
};

let walkNodes = [];
global.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
global.NodeFilter = { SHOW_TEXT: 4, SHOW_ELEMENT: 1 };
global.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
global.localStorage = { getItem: () => null, setItem() {} };
global.navigator = { language: 'en-US' };
global.MutationObserver = class { observe() {} disconnect() {} };
global.document = {
  body: { nodeType: 1, matches: () => false, closest: () => null },
  createTreeWalker: () => ({ nextNode: () => walkNodes.shift() || null }),
};

// Engine dictionaries come from the zh-pack global, as in the injected runtime.
const contract = require(${JSON.stringify(path.join(repoRoot, 'src', 'injection-contract.cjs'))});
const dict = require(${JSON.stringify(path.join(repoRoot, 'hosts', 'antigravity', 'src', 'i18n', 'antigravity-ui-dict.ts'))});
global.window[contract.WINDOW_ZH_PACK] = {
  statsTranslations: {},
  uiDict: {
    exactMap: dict.UI_EXACT_MAP,
    dynamicRules: dict.UI_DYNAMIC_RULES,
    exclusionSelectors: dict.EXCLUSION_SELECTORS,
  },
};

const { AntigravityUITranslator } = require(${JSON.stringify(path.join(repoRoot, 'hosts', 'antigravity', 'src', 'i18n', 'antigravity-ui-i18n.ts'))});
const engine = new AntigravityUITranslator();
const textNode = (value) => ({ nodeType: 3, nodeValue: value, parentElement: null });

// stop() must revert this instance's text before a hot re-injection replaces it.
const stale = textNode('New Conversation');
engine.translateTextNode(stale);
assert.strictEqual(stale.nodeValue, '新建对话');
walkNodes = [stale];
engine.stop();
assert.strictEqual(stale.nodeValue, 'New Conversation', 'stop() must restore translated text');

// A node the engine never touched must survive a revert unchanged.
const untouched = textNode('关闭');
walkNodes = [untouched];
engine.revertSubtree(untouched);
assert.strictEqual(untouched.nodeValue, '关闭', 'untranslated text must not be rewritten');

// Host-updated text reverts to the latest host value, not the first one seen.
const updated = textNode('Thought for 12.3s');
engine.translateTextNode(updated);
updated.nodeValue = 'Thought for 13.0s';
engine.translateTextNode(updated);
walkNodes = [updated];
engine.revertSubtree(updated);
assert.strictEqual(updated.nodeValue, 'Thought for 13.0s', 'revert must use the refreshed original');

// Attributes follow the same refresh rule.
const el = {
  nodeType: 1,
  matches: () => false,
  closest: () => null,
  attrs: { title: 'Off' },
  getAttribute(name) { return this.attrs[name] ?? null; },
  setAttribute(name, value) { this.attrs[name] = value; },
};
engine.translateAttributes(el);
assert.strictEqual(el.attrs.title, '关闭');
el.attrs.title = 'Close';
engine.translateAttributes(el);
walkNodes = [el];
engine.revertSubtree(el);
assert.strictEqual(el.attrs.title, 'Close', 'attribute revert must use the refreshed original');

// Multi-Text-node React interpolations ("No ", "automations", " yet") must translate as one sentence.
function linkRun(values) {
  const parent = { nodeType: 1, matches: () => false, closest: () => null, childNodes: [] };
  const nodes = values.map((v) => ({ nodeType: 3, nodeValue: v, parentElement: parent, previousSibling: null, nextSibling: null }));
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].previousSibling = i > 0 ? nodes[i - 1] : null;
    nodes[i].nextSibling = i < nodes.length - 1 ? nodes[i + 1] : null;
  }
  parent.childNodes = nodes;
  return { parent, nodes };
}

const emptyRun = linkRun(['No ', 'automations', ' yet']);
engine.translateTextNode(emptyRun.nodes[0]);
assert.strictEqual(emptyRun.nodes.map((n) => n.nodeValue).join(''), '暂无自动化任务');
walkNodes = [...emptyRun.nodes];
engine.revertSubtree(emptyRun.parent);
assert.deepStrictEqual(emptyRun.nodes.map((n) => n.nodeValue), ['No ', 'automations', ' yet'], 'multi-node run must revert losslessly');

// Dynamic updates inside a multi-Text-node run must re-translate using preserved originals.
const searchRun = linkRun(['No ', 'automations', ' match “', 'foo', '”.']);
engine.translateTextNode(searchRun.nodes[0]);
assert.strictEqual(searchRun.nodes.map((n) => n.nodeValue).join(''), '没有匹配“foo”的自动化任务。');
searchRun.nodes[3].nodeValue = 'bar';
engine.handleMutations([{ type: 'characterData', target: searchRun.nodes[3] }]);
assert.strictEqual(searchRun.nodes.map((n) => n.nodeValue).join(''), '没有匹配“bar”的自动化任务。');

// Unmatched multi-Text-node runs must NOT leak partial single-node translations like "No 自动化 tomorrow".
const unmatchedRun = linkRun(['No ', 'automations', ' tomorrow']);
engine.translateTextNode(unmatchedRun.nodes[1]);
assert.deepStrictEqual(unmatchedRun.nodes.map((n) => n.nodeValue), ['No ', 'automations', ' tomorrow']);

// handleMutations must keep isTranslating=true across the whole batch and not re-walk deep descendants on hasRemovedText.
let treeWalkerCalls = 0;
let lockViolations = 0;
const origCreateTreeWalker = global.document.createTreeWalker;
global.document.createTreeWalker = () => {
  treeWalkerCalls++;
  if (!engine.isTranslating) lockViolations++;
  return { nextNode: () => null };
};
const deepChild = { nodeType: 3, nodeValue: 'Settings', parentElement: null, previousSibling: null, nextSibling: null };
const batchParent = {
  nodeType: 1,
  matches: () => false,
  closest: () => null,
  childNodes: [],
};
const batchRun = linkRun(['No ', 'automations', ' yet']);
batchParent.childNodes = batchRun.nodes;
const addedEl = { nodeType: 1, matches: () => false, closest: () => null, getAttribute: () => null };
const charNode = textNode('New Conversation');
// Intercept translateTextNode to verify isTranslating stays true after childList mutation
const origTranslateTextNode = engine.translateTextNode.bind(engine);
engine.translateTextNode = function (node) {
  if (!this.isTranslating) lockViolations++;
  return origTranslateTextNode(node);
};
engine.handleMutations([
  { type: 'childList', target: batchParent, removedNodes: [textNode('x')], addedNodes: [] },
  { type: 'childList', target: batchParent, removedNodes: [], addedNodes: [addedEl] },
  { type: 'characterData', target: charNode },
]);
assert.strictEqual(lockViolations, 0, 'isTranslating must remain true across all mutations in a batch');
assert.strictEqual(treeWalkerCalls, 1, 'hasRemovedText must not walk full descendant subtree');
assert.strictEqual(engine.isTranslating, false, 'isTranslating must reset after handleMutations completes');
assert.strictEqual(batchRun.nodes.map((n) => n.nodeValue).join(''), '暂无自动化任务');
assert.strictEqual(charNode.nodeValue, '新建对话');
global.document.createTreeWalker = origCreateTreeWalker;
engine.translateTextNode = origTranslateTextNode;

// Bare text nodes directly inside .file-viewer-root .line-content must stay untouched,
// while text inside an inline <button> inside .line-content still translates.
const lineContentEl = {
  nodeType: 1,
  matches: (sel) => sel === '.file-viewer-root .line-content',
  closest: () => null,
};
const bareLineText = { nodeType: 3, nodeValue: 'Source', parentElement: lineContentEl, previousSibling: null, nextSibling: null };
engine.translateTextNode(bareLineText);
assert.strictEqual(bareLineText.nodeValue, 'Source', 'Bare text node inside .file-viewer-root .line-content must not translate');

const inlineBtnEl = {
  nodeType: 1,
  matches: () => false,
  closest: () => null,
};
const inlineBtnText = { nodeType: 3, nodeValue: 'Close foo.ts', parentElement: inlineBtnEl, previousSibling: null, nextSibling: null };
engine.translateTextNode(inlineBtnText);
assert.strictEqual(inlineBtnText.nodeValue, '关闭 foo.ts', 'Text inside inline button inside .line-content must stay translatable');

console.log('ENGINE_PROBE_OK');
`;

const { spawnSync } = require('node:child_process');
const os = require('node:os');
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-i18n-probe-'));
const probePath = path.join(probeDir, 'probe.cjs');
fs.writeFileSync(probePath, engineProbeScript);
const probe = spawnSync(process.execPath, [probePath], { cwd: repoRoot, encoding: 'utf8' });
try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {}
assert(probe.status === 0 && probe.stdout.includes('ENGINE_PROBE_OK'), `Engine probe failed (status ${probe.status}, ${probe.error}): ${probe.stderr}${probe.stdout}`);
console.log('PASS: Lossless restore, host-text refresh, and hot re-injection cleanup verified');

// 6. Benchmark performance of 10,000 translations
const testPhrases = [
  'New Conversation',
  'Conversation History',
  'Automations',
  'Customizations',
  'Projects',
  'Settings',
  'Thought for 5.2s',
  '3 files',
  'Regular user chat sentence that should not match at all'
];

const start = performance.now();
for (let i = 0; i < 10000; i++) {
  const p = testPhrases[i % testPhrases.length];
  testTranslate(p);
}
const elapsed = performance.now() - start;
assert(elapsed < 50, `10,000 translation lookups should take < 50ms (took ${elapsed.toFixed(2)}ms)`);
console.log(`PASS: High-performance translation lookup benchmark: 10,000 iterations in ${elapsed.toFixed(2)}ms`);

console.log('ALL Antigravity 2.0 UI Localization tests passed successfully!\n');
