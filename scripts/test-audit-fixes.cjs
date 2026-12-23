#!/usr/bin/env node
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const repoRoot = path.join(__dirname, '..');

function loadTsModule(filePath, mocks = {}) {
  const originalLoad = Module._load;
  const originalTsExt = require.extensions['.ts'];
  const originalTsxExt = require.extensions['.tsx'];

  const compile = (mod, filename) => {
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
    }).outputText;
    mod._compile(compiled, filename);
  };

  require.extensions['.ts'] = compile;
  require.extensions['.tsx'] = compile;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve(filePath);
    delete require.cache[resolved];
    return require(resolved);
  } finally {
    Module._load = originalLoad;
    require.extensions['.ts'] = originalTsExt;
    require.extensions['.tsx'] = originalTsxExt;
  }
}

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

function encodeFieldBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

// 1. DailyTrendCard: minimum window is last 7 days (< 7d displays as 7d)
{
  const reactStub = {
    memo: (c) => c,
    createContext: () => ({ Provider: () => null }),
    useContext: () => ({ t: (k) => k }),
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: () => ({ current: null }),
    useState: (init) => [init, () => {}],
  };
  const { selectTrendSeries } = loadTsModule(
    path.join(repoRoot, 'src', 'components', 'stats', 'DailyTrendCard.tsx'),
    {
      react: reactStub,
      [path.join(repoRoot, 'src', 'i18n', 'LanguageContext')]: { useLanguage: () => ({ t: (k) => k }) },
    }
  );

  const cells = Array.from({ length: 40 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    return {
      date: d.toISOString().slice(0, 10),
      month: 'Oct',
      dayOfWeek: d.getUTCDay(),
      tokens: (i + 1) * 1000,
      tasks: 1,
      level: 1,
    };
  });

  assert.equal(selectTrendSeries(cells, 'today').length, 7, 'today range must show 7 days');
  assert.equal(selectTrendSeries(cells, '1d').length, 7, '1d range must show 7 days');
  assert.equal(selectTrendSeries(cells, '7d').length, 7, '7d range must show 7 days');
  assert.equal(selectTrendSeries(cells, '30d').length, 30, '30d range must show 30 days');
  assert.equal(selectTrendSeries(cells, 'all').length, 40, 'all range must show all days');
  assert.equal(selectTrendSeries(cells.slice(0, 3), 'today').length, 7, 'fewer than 7 cells must be padded to minimum 7 days');
  assert.equal(selectTrendSeries(cells.slice(0, 1), 'today').length, 7, 'single cell must be padded to minimum 7 days');
  assert.equal(selectTrendSeries(cells.slice(0, 3), 'all').length, 7, 'all range with < 7 cells must show 7 days');
  assert.equal(selectTrendSeries([], 'today').length, 7, 'empty cells must return 7 days');
  assert.deepEqual(
    selectTrendSeries(cells, 'today').map(c => c.date),
    cells.slice(-7).map(c => c.date),
    '7-day window must select the most recent 7 calendar days ascending'
  );
  // Verify that the 3 provided cells maintain their token totals in the padded 7-day output
  const padded3 = selectTrendSeries(cells.slice(0, 3), 'today');
  assert.equal(padded3[6].tokens, cells[2].tokens, 'Latest day retains token count');
  assert.equal(padded3[5].tokens, cells[1].tokens, 'Second day retains token count');
  assert.equal(padded3[4].tokens, cells[0].tokens, 'First day retains token count');
  assert.equal(padded3[0].tokens, 0, 'Padded preceding days default to 0 tokens');
  console.log('PASS: DailyTrendCard enforces minimum 7-day window across ranges');
}

// 2. package.json unpatch script points to existing hosts/antigravity/scripts/unpatch-antigravity.cjs
{
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts && pkg.scripts.unpatch, 'package.json must contain unpatch script');
  assert.ok(
    pkg.scripts.unpatch.includes('hosts/antigravity/scripts/unpatch-antigravity.cjs'),
    'package.json unpatch must reference hosts/antigravity/scripts/unpatch-antigravity.cjs'
  );
  const targetRel = path.join('hosts', 'antigravity', 'scripts', 'unpatch-antigravity.cjs');
  assert.ok(fs.existsSync(path.join(repoRoot, targetRel)), 'Referenced unpatch script must exist on disk');
  console.log('PASS: package.json unpatch references existing unpatch script');
}

// 3. IDE quota-service protobuf OAuth token & userStatus tier parsing
{
  const { findTokenMessage, parseUserStatusTier } = loadTsModule(
    path.join(repoRoot, 'hosts', 'antigravity-ide', 'src', 'quota-service.ts')
  );

  const epochSec = 1800000000;
  const tsMsg = encodeFieldVarint(1, epochSec);
  const tokenInner = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('ya29.test-access-token', 'utf8')),
    encodeFieldBytes(3, Buffer.from('1//test-refresh-token', 'utf8')),
    encodeFieldBytes(4, tsMsg),
  ]);
  const wrapped = encodeFieldBytes(2, tokenInner);

  const direct = findTokenMessage(wrapped);
  assert.deepEqual(direct, {
    accessToken: 'ya29.test-access-token',
    refreshToken: '1//test-refresh-token',
    expiresAtMs: epochSec * 1000,
  }, 'Must decode nested protobuf OAuth token and Timestamp');

  const b64Layer = encodeFieldBytes(6, Buffer.from(wrapped.toString('base64'), 'utf8'));
  const decodedB64 = findTokenMessage(b64Layer);
  assert.deepEqual(decodedB64, direct, 'Must decode base64-wrapped protobuf OAuth token');

  const wrongPrefix = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('invalid-access', 'utf8')),
    encodeFieldBytes(3, Buffer.from('invalid-refresh', 'utf8')),
  ]);
  assert.equal(findTokenMessage(wrongPrefix), null, 'Must ignore non-OAuth strings');
  assert.equal(findTokenMessage(new Uint8Array()), null, 'Must return null on empty buffer');

  // Synthetic antigravityUnifiedStateSync.userStatus sentinel envelope:
  // outer f1 -> f2 -> f1 (base64 UserStatus) where UserStatus has f7=email and f36=UserTier{f1=id,f2=name}
  const tierMsg = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('g1-pro-tier', 'utf8')),
    encodeFieldBytes(2, Buffer.from('Google AI Pro', 'utf8')),
  ]);
  const userStatusMsg = Buffer.concat([
    encodeFieldBytes(7, Buffer.from('user@example.com', 'utf8')),
    encodeFieldBytes(36, tierMsg),
  ]);
  const entryMsg = encodeFieldBytes(1, Buffer.from(userStatusMsg.toString('base64'), 'utf8'));
  const sentinelMsg = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('userStatusSentinelKey', 'utf8')),
    encodeFieldBytes(2, entryMsg),
  ]);
  const outer = encodeFieldBytes(1, sentinelMsg).toString('base64');
  const parsedTier = parseUserStatusTier(outer);
  assert.equal(parsedTier?.tier, 'pro', 'Must decode UserTier f36 from userStatus sentinel');
  assert.equal(parsedTier?.rawTierId, 'g1-pro-tier');
  assert.ok(parsedTier?.accountKey && !parsedTier.accountKey.includes('user@example.com'));
  assert.equal(parseUserStatusTier(''), null);
  console.log('PASS: IDE quota-service protobuf OAuth token & userStatus tier decoder');
}

// 5. proxy-manager nonBlocking mode avoids synchronous tasklist.exe calls
{
  const pmPath = require.resolve('./proxy-manager.cjs');
  delete require.cache[pmPath];
  const origExecFileSync = childProcess.execFileSync;
  const origExecFile = childProcess.execFile;
  let syncCalls = 0;
  let asyncCalls = 0;

  childProcess.execFileSync = (cmd, ...rest) => {
    if (String(cmd).toLowerCase() === 'tasklist') syncCalls++;
    return origExecFileSync.call(childProcess, cmd, ...rest);
  };
  childProcess.execFile = (cmd, args, opts, cb) => {
    if (String(cmd).toLowerCase() === 'tasklist') {
      asyncCalls++;
      if (typeof opts === 'function') opts(null, '', '');
      else if (typeof cb === 'function') cb(null, '', '');
      return { on() {} };
    }
    return origExecFile.call(childProcess, cmd, args, opts, cb);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-pm-test-'));
  try {
    const pm = require(pmPath);
    const status = pm.getTargetStatus('desktop', tmpDir, { nonBlocking: true });
    assert.equal(status.isRunning, false);
    const allStatus = pm.getAllStatus({ nonBlocking: true });
    assert.ok(allStatus && 'desktop' in allStatus && 'ide' in allStatus);
    assert.equal(syncCalls, 0, 'nonBlocking status check must never spawn synchronous tasklist.exe');
    if (process.platform === 'win32') {
      assert.ok(asyncCalls >= 1, 'nonBlocking check should schedule async tasklist refresh');
    }
    console.log('PASS: proxy-manager nonBlocking avoids sync tasklist.exe');
  } finally {
    childProcess.execFileSync = origExecFileSync;
    childProcess.execFile = origExecFile;
    delete require.cache[pmPath];
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// 6. aggregate-stats CLI entrypoint prints valid JSON and exits 0
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-cli-test-'));
  try {
    const res = childProcess.spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'aggregate-stats.cjs')], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, ANTIGRAVITY_DATA_DIR: tmpDir, ANTIGRAVITY_DISABLE_PERSIST_CACHE: '1' },
    });
    assert.equal(res.status, 0, `aggregate-stats CLI exited with ${res.status}: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.kpis && parsed.activity && parsed.meta, 'CLI output must contain kpis, activity, and meta');
    console.log('PASS: aggregate-stats.cjs CLI outputs JSON metrics cleanly');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// 7. loader.cjs throttles unthrottled full-scan IPC_REQUEST_SYNC requests
{
  const loaderSrc = fs.readFileSync(path.join(repoRoot, 'hosts', 'antigravity', 'scripts', 'loader.cjs'), 'utf8');
  assert.ok(
    loaderSrc.includes('Date.now() - lastFullScanAt >= FULL_SCAN_MIN_GAP_MS'),
    'loader IPC_REQUEST_SYNC must throttle full scans via FULL_SCAN_MIN_GAP_MS'
  );
  console.log('PASS: loader.cjs IPC_REQUEST_SYNC full-scan throttling guard verified');
}

// 8. standalone.tsx restores sibling host panels inside panelsContainer when switching back from Usage Stats
{
  const savedWindow = global.window;
  const savedDocument = global.document;
  const savedMutationObserver = global.MutationObserver;
  const savedLocalStorage = global.localStorage;
  const savedNavigator = global.navigator;
  const savedCssHook = require.extensions['.css'];

  const createMockElement = (tagName = 'div') => {
    const listeners = {};
    const attrs = {};
    const classSet = new Set();
    const el = {
      tagName: tagName.toUpperCase(),
      id: '',
      className: '',
      innerText: '',
      textContent: '',
      innerHTML: '',
      offsetWidth: 0,
      style: {},
      children: [],
      parentElement: null,
      previousElementSibling: null,
      get firstElementChild() {
        return el.children[0] || null;
      },
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        contains: (n) => classSet.has(n),
      },
      setAttribute: (k, v) => {
        attrs[k] = String(v);
        if (k === 'id') el.id = String(v);
      },
      getAttribute: (k) => (k === 'id' ? el.id || null : (k in attrs ? attrs[k] : null)),
      removeAttribute: (k) => {
        delete attrs[k];
      },
      appendChild: (child) => {
        child.parentElement = el;
        const prev = el.children[el.children.length - 1] || null;
        child.previousElementSibling = prev;
        el.children.push(child);
        return child;
      },
      after: (sibling) => {
        if (!el.parentElement) return;
        const siblings = el.parentElement.children;
        const idx = siblings.indexOf(el);
        sibling.parentElement = el.parentElement;
        if (idx >= 0) {
          siblings.splice(idx + 1, 0, sibling);
        } else {
          siblings.push(sibling);
        }
      },
      contains: (target) => {
        if (target === el) return true;
        return el.children.some((c) => c.contains(target));
      },
      addEventListener: (type, fn) => {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      removeEventListener: (type, fn) => {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter((f) => f !== fn);
      },
      trigger: (type, event = {}) => {
        const evt = { preventDefault() {}, stopPropagation() {}, ...event };
        (listeners[type] || []).forEach((fn) => fn(evt));
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    return el;
  };

  try {
    delete global.window;
    require.extensions['.css'] = () => {};

    const modal = createMockElement('div');
    modal.className = 'settings-modal-container';
    const splitContainer = createMockElement('div');
    splitContainer.offsetWidth = 900;
    const leftNav = createMockElement('div');
    leftNav.offsetWidth = 220;
    const rightContentPanel = createMockElement('div');
    rightContentPanel.offsetWidth = 680;

    const modelsBtn = createMockElement('button');
    modelsBtn.innerText = 'Models';
    const editorBtn = createMockElement('button');
    editorBtn.innerText = 'Editor';
    leftNav.appendChild(modelsBtn);
    leftNav.appendChild(editorBtn);

    const viewport = createMockElement('div');
    const panelsContainer = createMockElement('div');
    const hostPanelModels = createMockElement('div');
    hostPanelModels.style.display = '';
    const hostPanelEditor = createMockElement('div');
    hostPanelEditor.style.display = 'none';
    panelsContainer.appendChild(hostPanelModels);
    panelsContainer.appendChild(hostPanelEditor);
    viewport.appendChild(panelsContainer);

    const overlayScrollbar = createMockElement('div');
    rightContentPanel.appendChild(viewport);
    rightContentPanel.appendChild(overlayScrollbar);
    rightContentPanel.querySelector = (sel) => (sel === '[data-testid="overlay-scrollbar"]' ? overlayScrollbar : null);

    splitContainer.appendChild(leftNav);
    splitContainer.appendChild(rightContentPanel);
    modal.appendChild(splitContainer);
    modal.querySelectorAll = (sel) => {
      if (sel === 'button') return leftNav.children.filter((c) => c.tagName === 'BUTTON');
      return [];
    };

    const body = createMockElement('body');
    body.appendChild(modal);

    const findById = (root, id) => {
      if (root.id === id) return root;
      for (const child of root.children) {
        const hit = findById(child, id);
        if (hit) return hit;
      }
      return null;
    };

    global.document = {
      head: createMockElement('head'),
      body,
      documentElement: createMockElement('html'),
      createElement: (tag) => createMockElement(tag),
      getElementById: (id) => findById(body, id) || findById(global.document.head, id),
      querySelector: (sel) => (sel === '.settings-modal-container' ? modal : null),
      querySelectorAll: () => [],
    };
    global.MutationObserver = class {
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    };
    global.localStorage = { getItem: () => null, setItem: () => {} };
    global.navigator = { language: 'en-US' };

    const standaloneMod = loadTsModule(path.join(repoRoot, 'hosts', 'antigravity', 'src', 'standalone.tsx'), {
      '../../../src/index.css': {},
      './i18n/antigravity-ui-i18n': {
        antigravityI18n: {
          translateSubtree: () => {},
          startObserver: () => {},
          stopObserver: () => {},
          getLanguage: () => 'en',
          setLanguage: () => {},
        },
      },
      './quota': { startQuotaUpdates: () => {} },
      '../../../src/components/stats/StatsView': { StatsView: () => null },
      '../../../src/services/stats-service': {
        detectAntigravityTheme: () => ({ mode: 'dark' }),
        syncThemeToElement: () => {},
      },
      'react': { createElement: () => ({}), Fragment: 'Fragment' },
      'react-dom/client': {
        createRoot: () => ({
          render: () => {},
          unmount: () => {},
        }),
      },
    });

    global.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      getComputedStyle: () => ({ backgroundColor: 'rgb(30, 30, 30)', color: 'rgb(200, 200, 200)' }),
    };

    standaloneMod.initAntigravitySettingsInjector();

    const statsBtn = global.document.getElementById('antigravity-stats-nav-btn');
    assert.ok(statsBtn, 'Usage Stats nav button must be injected after Models');

    statsBtn.trigger('click');
    const statsContainer = global.document.getElementById('antigravity-stats-settings-content');
    assert.ok(statsContainer, 'Clicking Usage Stats must mount stats container');
    assert.strictEqual(statsContainer.parentElement, panelsContainer, 'Stats container must mount inside panelsContainer');
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), 'true', 'panelsContainer must mark data-ag-stats-active while Usage Stats is open');
    assert.strictEqual(hostPanelModels.style.display, '', 'Active host panel inline display must not be clobbered');
    assert.strictEqual(hostPanelEditor.style.display, 'none', 'Inactive host panel inline display must remain none');

    modelsBtn.trigger('click');
    assert.strictEqual(statsContainer.style.display, 'none', 'Clicking Models must hide Usage Stats container');
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), null, 'Clicking Models must clear data-ag-stats-active on panelsContainer');
    assert.strictEqual(hostPanelModels.style.display, '', 'Clicking Models must preserve active host panel display');
    assert.strictEqual(hostPanelEditor.style.display, 'none', 'Clicking Models must NOT unhide inactive host panels');
    assert.strictEqual(rightContentPanel.style.display, '', 'Clicking Models must keep rightContentPanel visible');

    const hostStyleEl = global.document.getElementById('antigravity-stats-host-rules');
    assert.ok(
      hostStyleEl && hostStyleEl.textContent.includes('[data-ag-stats-active="true"] > :not(#antigravity-stats-settings-content)'),
      'standalone.tsx must inject an unscoped <style> rule into document.head to hide sibling host panels'
    );

    console.log('PASS: standalone.tsx restores sibling host panels when switching back from Usage Stats');
  } finally {
    if (savedWindow === undefined) delete global.window; else global.window = savedWindow;
    if (savedDocument === undefined) delete global.document; else global.document = savedDocument;
    if (savedMutationObserver === undefined) delete global.MutationObserver; else global.MutationObserver = savedMutationObserver;
    if (savedLocalStorage === undefined) delete global.localStorage; else global.localStorage = savedLocalStorage;
    if (savedNavigator === undefined) delete global.navigator; else global.navigator = savedNavigator;
    if (savedCssHook === undefined) delete require.extensions['.css']; else require.extensions['.css'] = savedCssHook;
  }
}

// 9. standalone.tsx injects and updates the cache hit rate row inside v2.38+ native Context Window popover
{
  const savedWindow = global.window;
  const savedDocument = global.document;
  const savedMutationObserver = global.MutationObserver;
  const savedLocalStorage = global.localStorage;
  const savedNavigator = global.navigator;
  const savedCssHook = require.extensions['.css'];

  const createDomNode = (tag, text = '') => {
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentElement: null,
      textContent: text,
      style: {},
      setAttribute(name, val) { attrs.set(name, String(val)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      after(sibling) {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        sibling.parentElement = this.parentElement;
        this.parentElement.children.splice(idx + 1, 0, sibling);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      cloneNode(deep) {
        const clone = createDomNode(this.tagName, this.textContent);
        for (const [k, v] of attrs.entries()) clone.setAttribute(k, v);
        if (deep) {
          for (const child of this.children) clone.appendChild(child.cloneNode(true));
        }
        return clone;
      },
      querySelectorAll(selector) {
        const parts = selector.split(',').map((s) => s.trim());
        const out = [];
        const walk = (el) => {
          for (const c of el.children) {
            const matched = parts.some((p) => {
              const attrMatch = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
              if (attrMatch) return c.getAttribute(attrMatch[1]) === attrMatch[2];
              return c.tagName.toLowerCase() === p.toLowerCase();
            });
            if (matched) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
    };
    return node;
  };

  const makeRow = (label, value) => {
    const row = createDomNode('div');
    const left = createDomNode('div');
    const dot = createDomNode('span', '');
    const lbl = createDomNode('span', label);
    left.appendChild(dot);
    left.appendChild(lbl);
    const val = createDomNode('span', value);
    row.appendChild(left);
    row.appendChild(val);
    return row;
  };

  try {
    delete global.window;
    require.extensions['.css'] = () => {};

    const body = createDomNode('body');
    const popover = createDomNode('div');
    const list = createDomNode('div');
    list.appendChild(makeRow('Instructions and tools', '29.6K'));
    list.appendChild(makeRow('对话操作', '58.6K'));
    list.appendChild(makeRow('Free', '423.8K'));
    popover.appendChild(list);
    body.appendChild(popover);

    let currentLang = 'zh';
    global.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    global.localStorage = { getItem: () => null, setItem: () => {} };
    global.navigator = { language: 'zh-CN' };
    global.document = {
      body,
      documentElement: createDomNode('html'),
      head: createDomNode('head'),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => createDomNode(tag),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const standaloneMod = loadTsModule(path.join(repoRoot, 'hosts', 'antigravity', 'src', 'standalone.tsx'), {
      '../../../src/index.css': {},
      './i18n/antigravity-ui-i18n': {
        antigravityI18n: {
          start: () => {},
          getLanguage: () => currentLang,
          setLanguage: (l) => { currentLang = l; },
        },
      },
      './quota': { startQuotaUpdates: () => () => {} },
      '../../../src/components/stats/StatsView': { StatsView: () => null },
      '../../../src/services/stats-service': {
        detectAntigravityTheme: () => 'dark',
        syncThemeToElement: () => {},
      },
      'react': { StrictMode: 'StrictMode', createElement: () => ({}) },
      'react-dom/client': { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
    });

    global.window = {
      location: { pathname: '/c/session-cache-1' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      __ANTIGRAVITY_STATS__: {
        sessions: {
          'session-cache-1': {
            totalInputTokens: 1000,
            totalCacheReadTokens: 9000,
            telemetry: { token: { cacheHitRatePct: 90 } },
          },
        },
      },
    };

    const injected = standaloneMod.injectNativeContextCacheHitRow();
    assert.strictEqual(injected, true, 'Must inject cache hit row into native Context Window popover');
    assert.strictEqual(list.children.length, 4, 'Must insert exactly one row after Free');
    const cacheRow = list.children[3];
    assert.strictEqual(cacheRow.getAttribute('data-ag-cache-hit-row'), 'true');
    assert.strictEqual(cacheRow.querySelector('[data-ag-cache-hit-label="true"]').textContent, '缓存命中率');
    assert.strictEqual(cacheRow.querySelector('[data-ag-cache-hit-value="true"]').textContent, '90%');

    // Re-running updates in place without duplicating rows and respects language switches
    currentLang = 'en';
    global.window.__ANTIGRAVITY_STATS__.sessions['session-cache-1'].telemetry.token.cacheHitRatePct = 94.5;
    standaloneMod.injectNativeContextCacheHitRow();
    assert.strictEqual(list.children.length, 4, 'Re-injection must not duplicate cache hit row');
    assert.strictEqual(cacheRow.querySelector('[data-ag-cache-hit-label="true"]').textContent, 'Cache hit rate');
    assert.strictEqual(cacheRow.querySelector('[data-ag-cache-hit-value="true"]').textContent, '94.5%');

    console.log('PASS: standalone.tsx injects and updates native Context Window cache hit rate row');
  } finally {
    if (savedWindow === undefined) delete global.window; else global.window = savedWindow;
    if (savedDocument === undefined) delete global.document; else global.document = savedDocument;
    if (savedMutationObserver === undefined) delete global.MutationObserver; else global.MutationObserver = savedMutationObserver;
    if (savedLocalStorage === undefined) delete global.localStorage; else global.localStorage = savedLocalStorage;
    if (savedNavigator === undefined) delete global.navigator; else global.navigator = savedNavigator;
    if (savedCssHook === undefined) delete require.extensions['.css']; else require.extensions['.css'] = savedCssHook;
  }
}

// 10. loader.cjs broadcastStats retains all active split-pane sessions visible in the renderer DOM
{
  const loaderPath = path.join(repoRoot, 'hosts', 'antigravity', 'scripts', 'loader.cjs');
  const contract = require(path.join(repoRoot, 'src', 'injection-contract.cjs'));
  const originalLoad = Module._load;
  const executedScripts = [];
  const fakeWc = {
    isDestroyed: () => false,
    getType: () => 'window',
    getURL: () => 'http://127.0.0.1:3000/c/pane-left',
    executeJavaScript: async (code) => {
      executedScripts.push(code);
      return true;
    },
  };

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        webContents: { getAllWebContents: () => [fakeWc] },
        BrowserWindow: { getAllWindows: () => [] },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[require.resolve(loaderPath)];
    const loaderMod = require(loaderPath);
    loaderMod.broadcastStats({ kpis: {}, sessions: {} });
    assert.strictEqual(executedScripts.length, 1, 'broadcastStats must evaluate update script on main renderer');

    const dispatched = [];
    const context = vm.createContext({
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
      document: {
        querySelectorAll: (sel) => {
          if (sel === '[data-testid="conversation-view"][data-cascade-id]') {
            return [
              { getAttribute: (k) => (k === 'data-cascade-id' ? 'pane-left' : null) },
              { getAttribute: (k) => (k === 'data-cascade-id' ? 'pane-right' : null) },
            ];
          }
          return [];
        },
      },
      window: {
        location: { pathname: '/c/pane-left' },
        [contract.WINDOW_STATS]: {
          kpis: {},
          sessions: {
            'pane-left': { totalTokens: 100 },
            'pane-right': { totalTokens: 200 },
            'unrelated-stale': { totalTokens: 300 },
          },
        },
        dispatchEvent: (evt) => dispatched.push(evt),
      },
    });

    vm.runInContext(executedScripts[0], context, { timeout: 200 });
    const nextSessions = context.window[contract.WINDOW_STATS].sessions;
    assert.deepStrictEqual(nextSessions['pane-left'], { totalTokens: 100 });
    assert.deepStrictEqual(nextSessions['pane-right'], { totalTokens: 200 });
    assert.strictEqual(nextSessions['unrelated-stale'], undefined, 'Unrendered stale session must not be retained by DOM fallback');
    assert.strictEqual(dispatched.length, 1);
    assert.strictEqual(dispatched[0].type, contract.EVENT_STATS_UPDATED);
    console.log('PASS: loader.cjs broadcastStats retains every split-pane conversation across full broadcasts');
  } finally {
    Module._load = originalLoad;
    delete require.cache[require.resolve(loaderPath)];
  }
}

// 19. resolveModelContextLimit respects authoritative host liveLimits without stepping up
{
  const ts = require('typescript');
  const prevTs = require.extensions['.ts'];
  require.extensions['.ts'] = (mod, filename) => {
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    mod._compile(compiled, filename);
  };
  try {
    const tfPath = require.resolve('../src/utils/telemetry-format.ts');
    delete require.cache[tfPath];
    const { resolveModelContextLimit } = require(tfPath);
    assert.strictEqual(
      resolveModelContextLimit('Gemini 3.1 Pro', 300000, { 'gemini-3.1-pro': 256000 }),
      256000,
      'Authoritative liveLimit must not be stepped up when usedTokens exceeds it'
    );
    assert.strictEqual(
      resolveModelContextLimit('Gemini 3.1 Pro', 300000),
      512000,
      'Inferred fallback limit still steps up when no liveLimit is present'
    );
    console.log('PASS: resolveModelContextLimit respects authoritative host liveLimits');
  } finally {
    if (prevTs) require.extensions['.ts'] = prevTs;
    else delete require.extensions['.ts'];
  }
}

// 20. computeStats preserves SQLite tasks and active days when transcript is trimmed or empty
{
  const { DatabaseSync } = require('node:sqlite');
  const { computeStats } = require('./aggregate-stats.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-trimmed-transcript-'));
  const prevDataDir = process.env.ANTIGRAVITY_DATA_DIR;
  const prevDisableCache = process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;

  const encodeVarint = (n) => {
    let v = BigInt(n);
    const out = [];
    while (v > 0x7fn) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const encodeLenField = (tagNum, payload) => Buffer.concat([encodeVarint((tagNum << 3) | 2), encodeVarint(payload.length), payload]);
  const makeStepMeta = (unixSec) => encodeLenField(1, Buffer.concat([Buffer.from([0x08]), encodeVarint(unixSec)]));
  const makeGenMeta = (input, output) => {
    const usage = Buffer.concat([
      Buffer.from([0x10]), encodeVarint(input),
      Buffer.from([0x18]), encodeVarint(output),
    ]);
    return encodeLenField(1, encodeLenField(2, usage));
  };

  try {
    const convDir = path.join(tmpDir, 'conversations');
    const logDir = path.join(tmpDir, 'brain', 'sess-trim', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const db = new DatabaseSync(path.join(convDir, 'sess-trim.db'));
    db.exec(`
      CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
    `);
    const day1Sec = Math.floor(new Date('2026-10-01T10:00:00Z').getTime() / 1000);
    const day2Sec = Math.floor(new Date('2026-10-02T10:00:00Z').getTime() / 1000);
    const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    insStep.run(1, 14, makeStepMeta(day1Sec), Buffer.alloc(0));
    insStep.run(2, 15, makeStepMeta(day1Sec + 5), Buffer.alloc(0));
    insStep.run(3, 14, makeStepMeta(day2Sec), Buffer.alloc(0));
    insStep.run(4, 15, makeStepMeta(day2Sec + 5), Buffer.alloc(0));
    const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    insGen.run(1, makeGenMeta(100, 20));
    insGen.run(2, makeGenMeta(100, 20));
    db.close();

    process.env.ANTIGRAVITY_DATA_DIR = tmpDir;
    process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = '1';

    const transcriptPath = path.join(logDir, 'transcript.jsonl');
    const baseline = computeStats(true);
    assert.strictEqual(baseline.activity.totalTasks, 2);
    assert.strictEqual(baseline.activity.activeDaysCount, 2);

    // Tail-only trimmed transcript
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'USER_INPUT', created_at: '2026-10-02T10:00:00Z' })}\n`);
    const trimmed = computeStats(true);
    assert.strictEqual(trimmed.activity.totalTasks, 2, 'Trimmed transcript must not drop earlier SQLite tasks');
    assert.strictEqual(trimmed.activity.activeDaysCount, 2, 'Trimmed transcript must not drop earlier active days');

    // Empty transcript
    fs.writeFileSync(transcriptPath, '');
    const empty = computeStats(true);
    assert.strictEqual(empty.activity.totalTasks, 2, 'Empty transcript must still preserve SQLite tasks');
    assert.strictEqual(empty.activity.activeDaysCount, 2, 'Empty transcript must still preserve active days');
    console.log('PASS: computeStats preserves SQLite tasks and active days for trimmed/empty transcripts');
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = prevDataDir;
    if (prevDisableCache === undefined) delete process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
    else process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = prevDisableCache;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// 21. unpatch restores .unpacked before committing app.asar so failed directory replace retries cleanly
{
  const contract = require('../src/injection-contract.cjs');
  const pathsPath = require.resolve('../hosts/antigravity/scripts/paths.cjs');
  const unpatchPath = require.resolve('../hosts/antigravity/scripts/unpatch-antigravity.cjs');
  const origPaths = require(pathsPath);
  const tmpRes = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-unpatch-order-'));
  let failOnce = true;

  try {
    const asarPath = path.join(tmpRes, 'app.asar');
    const backupPath = path.join(tmpRes, 'app.asar.backup');
    fs.writeFileSync(asarPath, `patched-${contract.MARKER_MAIN_HOOK}`);
    fs.writeFileSync(backupPath, 'factory-asar');
    fs.mkdirSync(`${asarPath}.unpacked`, { recursive: true });
    fs.writeFileSync(path.join(`${asarPath}.unpacked`, 'state.txt'), 'patched-dir');
    fs.mkdirSync(`${backupPath}.unpacked`, { recursive: true });
    fs.writeFileSync(path.join(`${backupPath}.unpacked`, 'state.txt'), 'factory-dir');

    require.cache[pathsPath].exports = {
      ...origPaths,
      safeReplaceDirectory(src, dst) {
        if (failOnce) {
          failOnce = false;
          const err = new Error('directory locked');
          err.code = 'EBUSY';
          throw err;
        }
        return origPaths.safeReplaceDirectory(src, dst);
      },
    };
    delete require.cache[unpatchPath];
    const { unpatch } = require(unpatchPath);

    assert.throws(
      () => unpatch({ resourcesDir: tmpRes, skipProcessCheck: true, skipDevRedirect: true, withProxy: false, silent: true }),
      /currently running/
    );
    // app.asar must still contain the patch marker so a retry won't falsely report pristine
    assert.ok(fs.readFileSync(asarPath, 'utf8').includes(contract.MARKER_MAIN_HOOK));

    const retry = unpatch({ resourcesDir: tmpRes, skipProcessCheck: true, skipDevRedirect: true, withProxy: false, silent: true });
    assert.strictEqual(retry.restored, true);
    assert.strictEqual(retry.pristine, true);
    assert.strictEqual(fs.readFileSync(asarPath, 'utf8'), 'factory-asar');
    assert.strictEqual(fs.readFileSync(path.join(`${asarPath}.unpacked`, 'state.txt'), 'utf8'), 'factory-dir');
    console.log('PASS: unpatch retries cleanly after .unpacked EBUSY without falsely reporting pristine');
  } finally {
    require.cache[pathsPath].exports = origPaths;
    delete require.cache[unpatchPath];
    try { fs.rmSync(tmpRes, { recursive: true, force: true }); } catch {}
  }
}

// 22. Antigravity 2.41.1 native zh-CN/zh-TW Context Window labels and "conversation" sentinel guard
{
  const savedWindow = global.window;
  const savedDocument = global.document;
  const savedMutationObserver = global.MutationObserver;
  const savedLocalStorage = global.localStorage;
  const savedNavigator = global.navigator;
  const savedCssHook = require.extensions['.css'];

  const createDomNode = (tag, text = '') => {
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentElement: null,
      textContent: text,
      style: {},
      setAttribute(name, val) { attrs.set(name, String(val)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      after(sibling) {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        sibling.parentElement = this.parentElement;
        this.parentElement.children.splice(idx + 1, 0, sibling);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      cloneNode(deep) {
        const clone = createDomNode(this.tagName, this.textContent);
        for (const [k, v] of attrs.entries()) clone.setAttribute(k, v);
        if (deep) {
          for (const child of this.children) clone.appendChild(child.cloneNode(true));
        }
        return clone;
      },
      querySelectorAll(selector) {
        const parts = selector.split(',').map((s) => s.trim());
        const out = [];
        const walk = (el) => {
          for (const c of el.children) {
            const matched = parts.some((p) => {
              const attrMatch = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
              if (attrMatch) return c.getAttribute(attrMatch[1]) === attrMatch[2];
              return c.tagName.toLowerCase() === p.toLowerCase();
            });
            if (matched) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
    };
    return node;
  };

  try {
    delete global.window;
    require.extensions['.css'] = () => {};

    const body = createDomNode('body');
    const dlZhCn = createDomNode('dl');
    dlZhCn.appendChild(createDomNode('span', ''));
    dlZhCn.appendChild(createDomNode('dt', '指令和工具'));
    dlZhCn.appendChild(createDomNode('dd', '30K'));
    dlZhCn.appendChild(createDomNode('span', ''));
    dlZhCn.appendChild(createDomNode('dt', '对话'));
    dlZhCn.appendChild(createDomNode('dd', '50K'));
    dlZhCn.appendChild(createDomNode('span', ''));
    dlZhCn.appendChild(createDomNode('dt', '可用'));
    dlZhCn.appendChild(createDomNode('dd', '432K'));
    body.appendChild(dlZhCn);

    const dlZhTw = createDomNode('dl');
    dlZhTw.appendChild(createDomNode('span', ''));
    dlZhTw.appendChild(createDomNode('dt', '指令與工具'));
    dlZhTw.appendChild(createDomNode('dd', '30K'));
    dlZhTw.appendChild(createDomNode('span', ''));
    dlZhTw.appendChild(createDomNode('dt', '剩餘'));
    dlZhTw.appendChild(createDomNode('dd', '432K'));
    body.appendChild(dlZhTw);

    const sentinelView = createDomNode('div');
    sentinelView.setAttribute('data-testid', 'conversation-view');
    sentinelView.setAttribute('data-cascade-id', 'conversation');

    let observerCallback = null;
    global.MutationObserver = class {
      constructor(cb) { observerCallback = cb; }
      observe() {}
      disconnect() {}
    };
    global.localStorage = { getItem: () => null, setItem: () => {} };
    global.navigator = { language: 'zh-CN' };
    global.document = {
      body,
      documentElement: createDomNode('html'),
      head: createDomNode('head'),
      getElementById: () => null,
      querySelector: (sel) => (sel === '[data-testid="conversation-view"][data-cascade-id]' ? sentinelView : null),
      querySelectorAll: () => [],
      createElement: (tag) => createDomNode(tag),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const standaloneMod = loadTsModule(path.join(repoRoot, 'hosts', 'antigravity', 'src', 'standalone.tsx'), {
      '../../../src/index.css': {},
      './i18n/antigravity-ui-i18n': {
        antigravityI18n: { start: () => {}, getLanguage: () => 'zh', setLanguage: () => {} },
      },
      './quota': { startQuotaUpdates: () => () => {} },
      '../../../src/components/stats/StatsView': { StatsView: () => null },
      '../../../src/services/stats-service': { detectAntigravityTheme: () => 'dark', syncThemeToElement: () => {} },
      'react': { StrictMode: 'StrictMode', createElement: () => ({}) },
      'react-dom/client': { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
    });

    global.window = {
      location: { pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      __ANTIGRAVITY_STATS__: {
        sessions: {
          conversation: { telemetry: { token: { cacheHitRatePct: 12 } } },
        },
      },
    };

    const ok = standaloneMod.injectNativeContextCacheHitRow();
    assert.strictEqual(ok, true, 'Must inject cache hit row under v2.41.1 native zh-CN and zh-TW Context Window labels');
    assert.strictEqual(dlZhCn.children.length, 12, 'Grid dl for zh-CN must append 3 cells (dot, dt, dd)');
    assert.strictEqual(dlZhTw.children.length, 9, 'Grid dl for zh-TW must append 3 cells (dot, dt, dd)');
    assert.strictEqual(
      dlZhCn.querySelector('[data-ag-cache-hit-value="true"]').textContent,
      '--',
      'Sentinel data-cascade-id="conversation" must be ignored instead of matching a bogus "conversation" session'
    );
    console.log('PASS: v2.41.1 native zh-CN/zh-TW Context Window labels and conversation sentinel guard verified');

    // 23. Antigravity 2.42.0 Settings nav item wrapper (div.relative.group/nav-item.mx-2) & Models & Usage
    const createSettingsNode = (tag, text = '') => {
      const node = createDomNode(tag, text);
      let _className = '';
      let _id = '';
      let _innerHTML = '';
      const listeners = new Map();
      const classSet = new Set();
      const syncClasses = (str) => {
        classSet.clear();
        for (const c of String(str).split(/\s+/).filter(Boolean)) classSet.add(c);
      };
      Object.defineProperty(node, 'className', {
        get() { return Array.from(classSet).join(' '); },
        set(v) { _className = String(v); syncClasses(_className); },
        enumerable: true,
      });
      Object.defineProperty(node, 'id', {
        get() { return _id; },
        set(v) { _id = String(v); node.setAttribute('id', _id); },
        enumerable: true,
      });
      Object.defineProperty(node, 'innerHTML', {
        get() { return _innerHTML; },
        set(v) {
          _innerHTML = String(v);
          if (_innerHTML.includes('<svg') && node.children.length === 0) {
            const svg = createSettingsNode('svg');
            const span = createSettingsNode('span', 'Usage Stats');
            node.appendChild(svg);
            node.appendChild(span);
          } else if (_innerHTML === '') {
            node.children = [];
          }
        },
        enumerable: true,
      });
      Object.defineProperty(node, 'innerText', {
        get() { return node.textContent; },
        set(v) { node.textContent = String(v); },
        enumerable: true,
      });
      node.classList = {
        contains: (c) => classSet.has(c),
        add: (...cs) => cs.forEach((c) => classSet.add(c)),
        remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
        toggle: (c, force) => {
          const next = force === undefined ? !classSet.has(c) : Boolean(force);
          if (next) classSet.add(c); else classSet.delete(c);
          return next;
        },
      };
      node.isConnected = true;
      node.offsetWidth = 800;
      node.addEventListener = (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      };
      node.removeEventListener = (type, fn) => {
        const list = listeners.get(type);
        if (list) listeners.set(type, list.filter((f) => f !== fn));
      };
      node.click = () => {
        for (const fn of listeners.get('click') || []) {
          fn({ preventDefault() {}, stopPropagation() {} });
        }
      };
      const attrsMap = new Map();
      const origSetAttr = node.setAttribute.bind(node);
      node.setAttribute = (k, v) => { attrsMap.set(k, String(v)); origSetAttr(k, v); };
      node.getAttribute = (k) => (attrsMap.has(k) ? attrsMap.get(k) : null);
      node.removeAttribute = (name) => { attrsMap.delete(name); };
      node.contains = (target) => {
        let cur = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentElement;
        }
        return false;
      };
      node.closest = (sel) => {
        let cur = node;
        while (cur) {
          if (sel === '[class*="group/nav-item"]' && String(cur.className || '').includes('group/nav-item')) return cur;
          if (sel === '#antigravity-stats-settings-content' && cur.id === 'antigravity-stats-settings-content') return cur;
          cur = cur.parentElement;
        }
        return null;
      };
      const origQsa = node.querySelectorAll.bind(node);
      node.querySelectorAll = (selector) => {
        if (selector.includes('#') || selector.includes('.')) {
          const parts = selector.split(',').map((s) => s.trim());
          const out = [];
          const walk = (el) => {
            for (const c of el.children) {
              const matched = parts.some((p) => {
                if (p.startsWith('#')) return c.id === p.slice(1);
                if (p.startsWith('.')) return c.classList?.contains(p.slice(1));
                const attrMatch = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
                if (attrMatch) return c.getAttribute(attrMatch[1]) === attrMatch[2];
                return c.tagName.toLowerCase() === p.toLowerCase();
              });
              if (matched) out.push(c);
              walk(c);
            }
          };
          walk(node);
          return out;
        }
        return origQsa(selector);
      };
      node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
      return node;
    };

    const modal = createSettingsNode('div');
    modal.className = 'settings-modal-container';
    const split = createSettingsNode('div');
    split.offsetWidth = 900;
    const leftPane = createSettingsNode('div');
    const navList = createSettingsNode('div');
    navList.className = 'flex flex-col gap-0.5';
    // Place Usage BEFORE Models to verify Usage is preferred over Models in 2.43+
    const usageItem = createSettingsNode('div');
    usageItem.className = 'relative group/nav-item mx-2';
    const usageBtn = createSettingsNode('button', 'Usage');
    usageBtn.setAttribute('data-testid', 'settings-nav-item-Usage');
    usageItem.appendChild(usageBtn);
    navList.appendChild(usageItem);
    const modelsItem = createSettingsNode('div');
    modelsItem.className = 'relative group/nav-item mx-2';
    const modelsBtn = createSettingsNode('button', 'Models & Usage');
    modelsBtn.setAttribute('data-testid', 'settings-nav-item-Models');
    modelsBtn.className = 'bg-sidebar-secondary';
    modelsItem.appendChild(modelsBtn);
    navList.appendChild(modelsItem);
    leftPane.appendChild(navList);

    const rightPane = createSettingsNode('div');
    rightPane.offsetWidth = 600;
    const scroller = createSettingsNode('div');
    const panelsContainer = createSettingsNode('div');
    panelsContainer.className = 'grow w-full';
    const rightPaneBtn = createSettingsNode('button', 'Host Action');
    panelsContainer.appendChild(rightPaneBtn);
    scroller.appendChild(panelsContainer);
    const overlayScrollbar = createSettingsNode('div');
    overlayScrollbar.setAttribute('data-testid', 'overlay-scrollbar');
    Object.defineProperty(overlayScrollbar, 'previousElementSibling', { get: () => scroller });
    Object.defineProperty(scroller, 'firstElementChild', { get: () => panelsContainer });
    rightPane.appendChild(scroller);
    rightPane.appendChild(overlayScrollbar);
    split.appendChild(leftPane);
    split.appendChild(rightPane);
    modal.appendChild(split);

    const docBody = createSettingsNode('body');
    docBody.appendChild(modal);
    global.document = {
      body: docBody,
      documentElement: createSettingsNode('html'),
      head: createSettingsNode('head'),
      getElementById: (id) => docBody.querySelector(`#${id}`) || global.document.head.querySelector(`#${id}`),
      querySelector: (sel) => (sel === '.settings-modal-container' ? modal : null),
      querySelectorAll: (sel) => docBody.querySelectorAll(sel),
      createElement: (tag) => createSettingsNode(tag),
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    standaloneMod.initAntigravitySettingsInjector();
    assert.strictEqual(modelsItem.children.length, 1, 'Usage Stats button must NOT nest inside Models group/nav-item wrapper');
    assert.strictEqual(usageItem.children.length, 1, 'Usage Stats button must NOT nest inside Usage group/nav-item wrapper');
    assert.strictEqual(navList.children.length, 3, 'navList must gain a sibling nav item for Usage Stats');
    const statsNavItem = navList.children[1];
    assert.strictEqual(statsNavItem.id, 'antigravity-stats-nav-item', 'Usage Stats must insert right after Usage (before Models)');
    assert.ok(statsNavItem.classList.contains('group/nav-item') && statsNavItem.classList.contains('mx-2'));
    const statsBtn = statsNavItem.children[0];
    assert.strictEqual(statsBtn.id, 'antigravity-stats-nav-btn');

    statsBtn.click();
    assert.ok(statsBtn.classList.contains('bg-sidebar-secondary'), 'Clicking Usage Stats activates nav button');
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), 'true');

    // Simulate a late MutationObserver scan after Stats UI mounts id-less inner buttons
    const statsContent = docBody.querySelector('#antigravity-stats-settings-content');
    assert.ok(statsContent, 'Stats content container must be mounted');
    // A host nav button with a generated id (no settings-nav-item-* testid) inside group/nav-item must still restore.
    const generatedIdItem = createSettingsNode('div');
    generatedIdItem.className = 'relative group/nav-item mx-2';
    const generatedIdBtn = createSettingsNode('button', 'Appearance');
    generatedIdBtn.id = 'radix-:r1:';
    generatedIdItem.appendChild(generatedIdBtn);
    navList.appendChild(generatedIdItem);
    const innerIdlessBtn = createSettingsNode('button', 'Refresh');
    statsContent.appendChild(innerIdlessBtn);
    assert.ok(observerCallback, 'MutationObserver callback must be registered for late-mount scan tests');
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    global.setTimeout = (fn) => { fn(); return 0; };
    global.clearTimeout = () => {};
    try {
      observerCallback([{ addedNodes: [innerIdlessBtn, generatedIdItem] }]);
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
    }
    innerIdlessBtn.click();
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), 'true', 'Clicking id-less button inside Stats panel must NOT unmount Stats');
    assert.ok(statsBtn.classList.contains('bg-sidebar-secondary'), 'Stats nav button must stay active after inner button click');
    rightPaneBtn.click();
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), 'true', 'Clicking id-less button in right pane must NOT unmount Stats');
    generatedIdBtn.click();
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), null, 'Clicking host nav button with generated id must restore Settings pane');
    statsBtn.click();

    usageBtn.click();
    assert.ok(!statsBtn.classList.contains('bg-sidebar-secondary'), 'Clicking Usage deactivates Usage Stats button');
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), null);
    statsBtn.click();
    modelsBtn.click();
    assert.ok(!statsBtn.classList.contains('bg-sidebar-secondary'), 'Clicking Models deactivates Usage Stats button');
    assert.strictEqual(panelsContainer.getAttribute('data-ag-stats-active'), null);

    // Fallback check: Models-only modal (2.42 DOM without Usage tab)
    navList.children = [modelsItem];
    modelsItem.parentElement = navList;
    standaloneMod.initAntigravitySettingsInjector();
    assert.strictEqual(navList.children.length, 2, 'Models-only modal must inject Usage Stats sibling');
    assert.strictEqual(navList.children[1].id, 'antigravity-stats-nav-item', 'Models-only modal must insert Usage Stats after Models');
    console.log('PASS: v2.42/v2.43 Settings nav wrapper injection, inner button safety, and fallback verified');
  } finally {
    if (savedWindow === undefined) delete global.window; else global.window = savedWindow;
    if (savedDocument === undefined) delete global.document; else global.document = savedDocument;
    if (savedMutationObserver === undefined) delete global.MutationObserver; else global.MutationObserver = savedMutationObserver;
    if (savedLocalStorage === undefined) delete global.localStorage; else global.localStorage = savedLocalStorage;
    if (savedNavigator === undefined) delete global.navigator; else global.navigator = savedNavigator;
    if (savedCssHook === undefined) delete require.extensions['.css']; else require.extensions['.css'] = savedCssHook;
  }
}
