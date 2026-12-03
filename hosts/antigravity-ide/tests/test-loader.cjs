const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');
const contract = require('../../../src/injection-contract.cjs');
const { computeStats, readSingleSession, resolveVerifiedContextLimit } = require('../../../scripts/aggregate-stats.cjs');

require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, filename);
const { parseHostQuotaPayload } = require('../src/quota-service.ts');

const source = fs.readFileSync(path.join(__dirname, '../scripts/loader.cjs'), 'utf8');
const loaderDir = path.resolve('fixture-app/out/antitoken');
const workbenchUrl = pathToFileURL(path.resolve(loaderDir, '../vs/code/electron-browser/workbench/workbench.html')).href;
const home = path.join(os.tmpdir(), 'antitoken-loader-test-home');
const ideDataDir = path.join(home, '.gemini', 'antigravity-ide');
const sharedDataDir = path.join(home, '.gemini', 'antigravity');
const current = { promptTokens: 1200, compactionLimit: 256000 };
const recent = { promptTokens: 9000, isRunning: true, lastActivityAt: '2099-01-01T00:00:00Z' };
const testCases = [];
const test = (name, run) => testCases.push({ name, run });

function chatFrame(options = {}) {
  let onMessage;
  const node = {
    src: options.src || 'http://127.0.0.1:3000/c/current-chat',
    contentWindow: {},
    getBoundingClientRect: () => ({ width: options.width ?? 800, height: options.height ?? 600 }),
  };
  const context = vm.createContext({
    URL,
    window: { addEventListener: (event, listener) => { if (event === 'message') onMessage = listener; } },
    document: {
      hidden: options.hidden || false,
      documentElement: { matches: () => options.host !== false },
      getElementById: id => id === contract.IDE_NATIVE_CHAT_RPC.iframeId && !options.missing ? node : null,
      querySelectorAll: () => [{ textContent: options.theme === false ? '' : '--vscode-sideBar-background' }],
    },
  });
  return {
    executeJavaScript: async code => vm.runInContext(code, context, { timeout: 100 }),
    send(route, event = {}, message = {}) {
      assert(onMessage, 'IPC discovery must install the native route observer first');
      onMessage({ source: node.contentWindow, origin: new URL(node.src).origin, ...event, data: {
        type: 'postmessage-rpc', channel: contract.IDE_NATIVE_CHAT_RPC.channel,
        source: contract.IDE_NATIVE_CHAT_RPC.source, rpcPath: contract.IDE_NATIVE_CHAT_RPC.path,
        payload: { path: route }, ...message,
      } });
    },
  };
}

function contents(windowId, frames = [], url = workbenchUrl) {
  const mainFrame = { url, executeJavaScript: async () => null };
  mainFrame.framesInSubtree = [mainFrame, ...frames];
  return {
    mainFrame, owner: { id: windowId }, destroyed: false,
    isDestroyed() { return this.destroyed; },
    getOwnerBrowserWindow() { return this.owner; },
    getURL: () => url,
    on() {},
  };
}

function loader(options = {}) {
  const sender = contents(1, options.frames || [chatFrame()]);
  const allContents = [sender, ...(options.otherContents || [])];
  const calls = { aggregate: [], single: [], title: [], quota: [], resolveProxy: [] };
  const stats = options.stats || { sessions: { 'current-chat': current, 'recent-other-chat': recent } };
  const env = { ...options.env };
  let sync;
  let readyHandler;
  const readFile = name => {
    if (String(name).endsWith('settings.json')) {
      if (options.settings === undefined) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      if (options.settings === null) { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; }
      return options.settings;
    }
    return '/* mocked UI bundle */';
  };
  const existingPaths = options.existingPaths instanceof Set
    ? options.existingPaths
    : new Set(options.existingPaths || [ideDataDir, path.join(ideDataDir, 'conversations')]);
  const dependencies = {
    'node:fs': { readFileSync: readFile, existsSync: target => existingPaths.has(target) },
    'node:path': path,
    'node:os': { homedir: () => home },
    'jsonc-parser': {
      parse: options.jsoncParse || ((text, errors) => {
        try { return JSON.parse(text); } catch { errors.push({}); return undefined; }
      }),
    },
    electron: {
      app: {
        on() {},
        once(event, handler) { assert.equal(event, 'ready'); readyHandler = handler; },
        getPath: name => { assert.equal(name, 'userData'); return options.userDataDir || path.join(home, 'ide-user-data'); },
      },
      session: {
        defaultSession: {
          async resolveProxy(url) {
            calls.resolveProxy.push(url);
            if (typeof options.systemProxy === 'function') return options.systemProxy();
            return options.systemProxy ?? 'DIRECT';
          },
        },
      },
      webContents: { getAllWebContents: () => allContents },
      ipcMain: { handle(channel, handler) { assert.equal(channel, contract.IPC_IDE_SYNC); sync = handler; } },
      BrowserWindow: { fromWebContents: candidate => candidate.owner },
    },
    './injection-contract.cjs': contract,
    './aggregate-stats.cjs': {
      computeStats(...args) {
        calls.aggregate.push(args);
        if (typeof options.computeStats === 'function') return options.computeStats(...args);
        return stats;
      },
      readSingleSession(...args) {
        calls.single.push(args);
        if (options.singleError) throw new Error('busy session DB');
        return options.single || null;
      },
      readSessionTitle(...args) {
        calls.title.push(args);
        return options.titles?.[args[0]] ?? null;
      },
      resolveVerifiedContextLimit,
    },
    './quota-service.cjs': {
      parseHostQuotaPayload: options.parseHostQuotaPayload || parseHostQuotaPayload,
      async fetchLiveQuota(...args) {
        calls.quota.push(args);
        if (typeof options.quotaPromise === 'function') return options.quotaPromise(...args);
        if (options.quotaPromise) return options.quotaPromise;
        if (options.quotaError) throw new Error('offline');
        return options.quotaResult ?? null;
      },
    },
  };
  const nowFn = typeof options.now === 'function' ? options.now : () => 10000;
  const context = vm.createContext({
    __dirname: loaderDir, URL, Date: { now: nowFn }, console: { warn() {} },
    process: { env }, setTimeout, clearTimeout,
    require(name) { assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`); return dependencies[name]; },
  });
  vm.runInContext(source, context, { filename: 'IDE loader.cjs', timeout: 100 });
  assert.equal(typeof sync, 'function');
  assert.equal(typeof readyHandler, 'function', 'the loader must register its ready handler on import');
  return {
    sender, calls, stats, env, readyHandler,
    planProxyInheritance: context.planProxyInheritance,
    sync: (event, syncOptions) => sync(event || { sender, senderFrame: sender.mainFrame }, syncOptions),
  };
}

test('only the exact local workbench main frame can request IDE state', async () => {
  const host = loader();
  assert.equal(await host.sync({ sender: host.sender, senderFrame: { url: workbenchUrl } }), null);
  const pathname = new URL(workbenchUrl).pathname;
  for (const url of [
    'not a URL', `${workbenchUrl}.other`, `https://attacker.invalid${pathname}`,
    `file://attacker.invalid${pathname}`, `vscode-file://attacker.invalid${pathname}`,
  ]) {
    host.sender.mainFrame.url = url;
    assert.equal(await host.sync(), null, `Untrusted workbench URL: ${url}`);
  }
  assert.equal(host.calls.aggregate.length, 0);
  assert.equal(host.calls.quota.length, 0);
  host.sender.mainFrame.url = workbenchUrl;
  assert.equal((await host.sync()).activeSessionId, 'current-chat');
  host.sender.mainFrame.url = `vscode-file://vscode-app${pathname}`;
  assert.equal((await host.sync()).activeSessionId, 'current-chat');
});

test('visible current chat wins over recent/running chats and keeps the context limit unknown', async () => {
  const host = loader();
  const result = await host.sync();
  assert.equal(result.stats, host.stats);
  assert.equal(result.activeSessionId, 'current-chat');
  assert.equal(result.session, current);
  assert.equal(result.contextLimit, null, 'A recorded compaction limit is not a verified current context limit');
  assert.equal(result.sessionTitle, null);
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir]]);
  assert.deepEqual(host.calls.quota, [[false]]);
  assert.deepEqual(host.calls.single, []);
});

test('native route messages require the iframe source, origin, channel and RPC identity', async () => {
  const frame = chatFrame();
  const host = loader({ frames: [frame] });
  await host.sync();
  for (const [event, message] of [
    [{ source: {} }, {}], [{ origin: 'https://attacker.invalid' }, {}],
    [{}, { channel: 'other-channel' }], [{}, { source: 'other-source' }],
    [{}, { rpcPath: '/other-rpc' }], [{}, { type: 'other-type' }],
    [{}, { payload: { path: 123 } }],
  ]) {
    frame.send('/c/spoofed-chat', event, message);
    assert.equal((await host.sync()).activeSessionId, 'current-chat');
  }
  frame.send('/c/next-chat/');
  assert.equal((await host.sync()).activeSessionId, 'next-chat');
  for (const route of ['/settings', '/c/../../other', `/c/${'a'.repeat(129)}`]) {
    frame.send(route);
    const result = await host.sync();
    assert.equal(result.activeSessionId, null);
    assert.equal(result.session, null);
  }
});

test('remounted chat iframe rebinds route observer to the new frame', async () => {
  const firstNode = {
    src: 'http://127.0.0.1:3000/c/first-chat',
    contentWindow: {},
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  };
  const secondNode = {
    src: 'http://127.0.0.1:3000/c/second-chat',
    contentWindow: {},
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  };
  let activeNode = firstNode;
  let onMessage;
  const context = vm.createContext({
    URL,
    window: { addEventListener: (event, listener) => { if (event === 'message') onMessage = listener; } },
    document: {
      hidden: false,
      documentElement: { matches: () => true },
      getElementById: id => id === contract.IDE_NATIVE_CHAT_RPC.iframeId ? activeNode : null,
      querySelectorAll: () => [{ textContent: '--vscode-sideBar-background' }],
    },
  });
  const remountFrame = {
    executeJavaScript: async code => vm.runInContext(code, context, { timeout: 100 }),
  };
  const host = loader({
    frames: [remountFrame],
    stats: { sessions: { 'first-chat': current, 'second-chat': current, 'third-chat': current } },
  });
  assert.equal((await host.sync()).activeSessionId, 'first-chat');
  activeNode = secondNode;
  assert.equal((await host.sync()).activeSessionId, 'second-chat');
  onMessage({
    source: secondNode.contentWindow,
    origin: 'http://127.0.0.1:3000',
    data: {
      type: 'postmessage-rpc',
      channel: contract.IDE_NATIVE_CHAT_RPC.channel,
      source: contract.IDE_NATIVE_CHAT_RPC.source,
      rpcPath: contract.IDE_NATIVE_CHAT_RPC.path,
      payload: { path: '/c/third-chat' },
    },
  });
  assert.equal((await host.sync()).activeSessionId, 'third-chat');
});

test('hidden, untrusted and ambiguous routes never fall back to a recent session', async () => {
  for (const frames of [
    [], [chatFrame({ hidden: true })], [chatFrame({ width: 0 })], [chatFrame({ height: 0 })],
    [chatFrame({ missing: true })], [chatFrame({ host: false })], [chatFrame({ theme: false })],
    [chatFrame({ src: 'file:///c/current-chat' })],
    [chatFrame(), chatFrame({ src: 'http://127.0.0.1:3000/c/another-chat' })],
  ]) {
    const host = loader({ frames });
    const result = await host.sync();
    assert.equal(result.activeSessionId, null);
    assert.equal(result.session, null);
    assert.deepEqual(host.calls.single, []);
  }
  assert.equal((await loader({ frames: [chatFrame(), chatFrame()] }).sync()).activeSessionId, 'current-chat');
});

test('current chat discovery is isolated to the requesting window', async () => {
  const forbidden = { executeJavaScript() { throw new Error('Another window must never be inspected'); } };
  const other = contents(2, [forbidden]);
  const destroyed = contents(1, [forbidden]);
  destroyed.destroyed = true;
  const host = loader({ frames: [], otherContents: [other, destroyed] });
  assert.equal((await host.sync()).activeSessionId, null);
  const ownerless = loader();
  ownerless.sender.owner = null;
  assert.equal((await ownerless.sync()).activeSessionId, null);
});

test('missing aggregate session uses only its visible ID in the IDE data root', async () => {
  const host = loader({ stats: { sessions: { 'recent-other-chat': recent } }, single: current });
  const result = await host.sync();
  assert.equal(result.session, current);
  assert.deepEqual(host.calls.single, [['current-chat', ideDataDir]]);
  const busy = loader({ stats: { sessions: {} }, singleError: true });
  assert.equal((await busy.sync()).session, null, 'A busy or missing session is unavailable, not zero');
});

test('a rejected frame evaluation does not hide another valid visible chat', async () => {
  const failing = { executeJavaScript: async () => { throw new Error('Frame detached'); } };
  const host = loader({ frames: [failing, chatFrame()], quotaError: true });
  const result = await host.sync();
  assert.equal(result.activeSessionId, 'current-chat');
  assert.equal(result.quota, null);
});

test('a synchronous frame lifecycle error does not reject IDE state sync', async () => {
  const failing = { executeJavaScript() { throw new Error('Frame disposed before execution'); } };
  const host = loader({ frames: [failing, chatFrame()] });
  assert.equal((await host.sync()).activeSessionId, 'current-chat');
});

test('a disposed contents frame tree does not reject IDE state sync', async () => {
  const disposed = contents(1);
  Object.defineProperty(disposed.mainFrame, 'framesInSubtree', { get() { throw new Error('Frame tree disposed'); } });
  const host = loader({ otherContents: [disposed] });
  assert.equal((await host.sync()).activeSessionId, 'current-chat');
});

test('the resolved system proxy is inherited once at ready with local bypass', async () => {
  const host = loader({ systemProxy: 'PROXY 127.0.0.1:7890' });
  assert.deepEqual(host.calls.resolveProxy, [], 'nothing may resolve before ready fires');
  assert.deepEqual(host.env, {}, 'no env changes before ready fires');
  await host.readyHandler();
  assert.deepEqual(host.calls.resolveProxy, ['https://oauth2.googleapis.com/token']);
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    assert.equal(host.env[key], 'http://127.0.0.1:7890', `${key} must carry the inherited proxy`);
  }
  for (const key of ['NO_PROXY', 'no_proxy']) {
    assert.equal(host.env[key], 'localhost,127.0.0.1,::1', `${key} must keep local addresses direct`);
  }
});

test('explicit proxy env vars disable inheritance without any resolution', async () => {
  for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    const host = loader({ env: { [key]: 'http://10.0.0.1:3128' }, systemProxy: 'PROXY 127.0.0.1:7890' });
    await host.readyHandler();
    assert.deepEqual(host.calls.resolveProxy, [], `resolution must not run with explicit ${key}`);
    assert.deepEqual(host.env, { [key]: 'http://10.0.0.1:3128' });
  }
});

test('a configured http.proxy setting disables inheritance', async () => {
  const host = loader({ settings: '{ "http.proxy": "http://10.0.0.2:3128" }', systemProxy: 'PROXY 127.0.0.1:7890' });
  await host.readyHandler();
  assert.deepEqual(host.calls.resolveProxy, [], 'an explicit setting must be honored without resolution');
  assert.deepEqual(host.env, {}, 'the native host already applies the setting itself');
});

test('unreadable or unparseable settings disable inheritance', async () => {
  for (const [name, options] of [
    ['existing but unreadable settings', { settings: null }],
    ['settings with parse errors', {
      settings: '{"http.proxy": ',
      jsoncParse: (text, errors) => { errors.push({}); return {}; },
    }],
    ['settings with a non-object shape', {
      settings: '[]',
      jsoncParse: () => [],
    }],
  ]) {
    const host = loader({ ...options, systemProxy: 'PROXY 127.0.0.1:7890' });
    await host.readyHandler();
    assert.deepEqual(host.calls.resolveProxy, [], `resolution must not run with ${name}`);
    assert.deepEqual(host.env, {}, `nothing may be inherited with ${name}`);
  }
});

test('DIRECT and SOCKS resolutions leave the environment untouched', async () => {
  for (const systemProxy of ['DIRECT', 'SOCKS 127.0.0.1:1080', 'SOCKS5 127.0.0.1:1080', '']) {
    const host = loader({ systemProxy });
    await host.readyHandler();
    assert.deepEqual(host.env, {}, `nothing may be inherited from ${JSON.stringify(systemProxy)}`);
  }
});

test('an existing NO_PROXY is preserved when inheriting the system proxy', async () => {
  const host = loader({ env: { NO_PROXY: 'internal.corp' }, systemProxy: 'PROXY 127.0.0.1:7890' });
  await host.readyHandler();
  assert.equal(host.env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(host.env.NO_PROXY, 'internal.corp');
  assert.equal(host.env.no_proxy, undefined, 'a differently cased NO_PROXY must not be duplicated');
});

test('HTTPS proxy resolutions keep their scheme and fallback chains use the first entry', async () => {
  const https = loader({ systemProxy: 'HTTPS proxy.corp.example:443' });
  await https.readyHandler();
  assert.equal(https.env.HTTP_PROXY, 'https://proxy.corp.example:443');
  assert.equal(https.env.HTTPS_PROXY, 'https://proxy.corp.example:443');
  const chain = loader({ systemProxy: 'PROXY 127.0.0.1:7890; PROXY 127.0.0.1:7891' });
  await chain.readyHandler();
  assert.equal(chain.env.HTTP_PROXY, 'http://127.0.0.1:7890');
});

test('a failing or stalled proxy resolution leaves the environment untouched', async () => {
  const host = loader({ systemProxy: () => { throw new Error('network service unavailable'); } });
  await host.readyHandler();
  assert.deepEqual(host.env, {}, 'a failed resolution must change nothing');
  const stalled = loader({ systemProxy: () => new Promise(() => {}) });
  let bail;
  try {
    await Promise.race([
      stalled.readyHandler(),
      new Promise((_, reject) => { bail = setTimeout(() => reject(new Error('inheritance must not hang on a stalled resolution')), 8000); }),
    ]);
  } finally { clearTimeout(bail); }
  assert.deepEqual(stalled.env, {}, 'a stalled resolution must change nothing');
});

test('IPC_IDE_SYNC honors explicit forceQuota=true and sanitizes invalid options', async () => {
  const host = loader({ quotaResult: { capturedAt: '2026-11-16T00:00:00Z' } });
  await host.sync(undefined, null);
  await host.sync(undefined, 'invalid');
  await host.sync(undefined, { forceQuota: 'yes' });
  assert.deepEqual(host.calls.quota, [[false], [false], [false]], 'non-boolean or invalid options must fall back to throttled fetchLiveQuota(false)');

  const forced = await host.sync(undefined, { forceQuota: true });
  assert.deepEqual(host.calls.quota.at(-1), [true], 'explicit forceQuota:true must trigger fetchLiveQuota(true)');
  assert.equal(forced.quota?.capturedAt, '2026-11-16T00:00:00Z', 'forced refresh must await and return fresh quota');

  // Non-forced poll in flight + user clicks force refresh -> awaits poll, then executes single-flight forceQuota(true).
  let resolveBackground;
  let resolveForced;
  const raceHost = loader({
    quotaPromise(force) {
      if (!force) return new Promise(resolve => { resolveBackground = resolve; });
      return new Promise(resolve => { resolveForced = resolve; });
    },
  });
  const bgPoll = raceHost.sync();
  const forceClick1 = raceHost.sync(undefined, { forceQuota: true });
  const forceClick2 = raceHost.sync(undefined, { forceQuota: true });
  assert.deepEqual(raceHost.calls.quota, [[false]], 'background poll starts once');
  resolveBackground({ capturedAt: '2026-11-16T00:01:00Z' });
  await bgPoll;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(raceHost.calls.quota, [[false], [true]], 'concurrent force refreshes coalesce into one fetchLiveQuota(true) after background poll');
  resolveForced({ capturedAt: '2026-11-16T00:02:00Z' });
  const [res1, res2] = await Promise.all([forceClick1, forceClick2]);
  assert.equal(res1.quota?.capturedAt, '2026-11-16T00:02:00Z');
  assert.equal(res2.quota?.capturedAt, '2026-11-16T00:02:00Z');
});

test('verified contextLimit resolves known models and compaction step-up, keeping unknown models null', async () => {
  const neonHost = loader({
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'gemini-4-neon', compactionLimit: 512000 } } },
  });
  assert.equal((await neonHost.sync()).contextLimit, 512000);

  const sonnetHost = loader({
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'claude-sonnet-5-5', compactionLimit: 256000 } } },
  });
  assert.equal((await sonnetHost.sync()).contextLimit, 256000);

  const steppedHost = loader({
    stats: {
      sessions: {
        'current-chat': { promptTokens: 120000, observedCompactionTokens: 540000, modelName: 'gemini-4-neon' },
      },
    },
  });
  assert.equal((await steppedHost.sync()).contextLimit, 1000000);

  const unknownHost = loader({
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'Recorded model', compactionLimit: 256000 } } },
  });
  assert.equal((await unknownHost.sync()).contextLimit, null);
});

test('quota.modelContextLimits overrides defaults and resolves custom models', async () => {
  const host = loader({
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'custom-ide-model' } } },
    quotaResult: {
      capturedAt: '2026-11-16T00:00:00Z',
      modelContextLimits: { 'custom-ide-model': 640000, 'gemini-4-neon': 1024000 },
    },
  });
  assert.equal((await host.sync()).contextLimit, 640000);

  const overrideHost = loader({
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'gemini-4-neon' } } },
    quotaResult: {
      capturedAt: '2026-11-16T00:00:00Z',
      modelContextLimits: { 'gemini-4-neon': 1024000 },
    },
  });
  assert.equal((await overrideHost.sync()).contextLimit, 1024000);
});

test('Neon to Sonnet SQLite history yields 256K and 50% through aggregate and single-session IDE sync', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antitoken-ide-model-switch-'));
  const previousCacheFlag = process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
  process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = '1';
  try {
    fs.mkdirSync(path.join(dir, 'conversations'));
    const db = new DatabaseSync(path.join(dir, 'conversations', 'current-chat.db'));
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB, metadata BLOB);');
      const varint = value => {
        const bytes = [];
        do { bytes.push((value % 128) | (value >= 128 ? 128 : 0)); value = Math.floor(value / 128); } while (value);
        return Buffer.from(bytes);
      };
      for (const [index, modelName, input] of [[0, 'gemini-4-neon', 700000], [1, 'claude-sonnet-5-5', 128000]]) {
        const usage = Buffer.concat([Buffer.from([0x10]), varint(input), Buffer.from([0x18, 100])]);
        const model = Buffer.from(modelName);
        const message = Buffer.concat([Buffer.from([0x22, usage.length]), usage, Buffer.from([0x9a, 0x01, model.length]), model]);
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(index, Buffer.concat([Buffer.from([0x0a, message.length]), message]));
      }
    } finally {
      db.close();
    }
    const realStats = computeStats(true, dir);
    const realSession = readSingleSession('current-chat', dir);
    for (const stats of [realStats, { sessions: {} }]) {
      for (const quotaResult of [null, {
        capturedAt: '2026-11-24T00:00:00Z', modelContextLimits: { 'claude-sonnet-5-5': 256000 },
      }]) {
        const host = loader({ stats, single: realSession, quotaResult });
        const result = await host.sync(undefined, { forceQuota: true });
        assert.equal(result.contextLimit, 256000);
        assert.equal(result.session.promptTokens, 128000);
        assert.equal(result.session.observedCompactionTokens, null);
        assert.equal(result.session.telemetry.context.usedPct, 50);
        assert.equal(result.session.totalTokens, 828200);
      }
    }
  } finally {
    if (previousCacheFlag === undefined) delete process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE;
    else process.env.ANTIGRAVITY_DISABLE_PERSIST_CACHE = previousCacheFlag;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sessionTitle uses session.title, falls back to readSessionTitle, and stays null when chat is unrecognized', async () => {
  const direct = loader({
    stats: { sessions: { 'current-chat': { ...current, title: '  From Summary  ' } } },
    titles: { 'current-chat': 'Fallback Title' },
  });
  assert.equal((await direct.sync()).sessionTitle, 'From Summary');
  assert.deepEqual(direct.calls.title, []);

  const fallback = loader({
    stats: { sessions: { 'current-chat': current } },
    titles: { 'current-chat': 'Fallback Title' },
  });
  assert.equal((await fallback.sync()).sessionTitle, 'Fallback Title');
  assert.deepEqual(fallback.calls.title, [['current-chat', ideDataDir]]);

  const emptySession = loader({
    stats: { sessions: {} },
    titles: { 'current-chat': 'Title Before First DB' },
  });
  const emptyRes = await emptySession.sync();
  assert.equal(emptyRes.session, null);
  assert.equal(emptyRes.sessionTitle, 'Title Before First DB');
  assert.equal(emptyRes.contextLimit, null);

  const unrecognized = loader({
    frames: [],
    titles: { 'current-chat': 'Must Not Leak' },
  });
  const unrecognizedRes = await unrecognized.sync();
  assert.equal(unrecognizedRes.activeSessionId, null);
  assert.equal(unrecognizedRes.sessionTitle, null);
  assert.deepEqual(unrecognized.calls.title, []);
});

test('data root stays on standalone IDE directory when it has its own session store', async () => {
  const host = loader({
    existingPaths: [
      ideDataDir,
      path.join(ideDataDir, 'conversations'),
      sharedDataDir,
      path.join(sharedDataDir, 'conversations'),
    ],
  });
  const result = await host.sync();
  assert.equal(result.dataScope, 'ide');
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir]]);
});

test('hub migration marker switches data root to shared directory across all readers', async () => {
  const host = loader({
    existingPaths: [
      ideDataDir,
      path.join(ideDataDir, '.ide_migration'),
      sharedDataDir,
      path.join(sharedDataDir, 'conversations'),
    ],
    stats: { sessions: {} },
    single: current,
    titles: { 'current-chat': 'Shared Chat' },
  });
  const result = await host.sync();
  assert.equal(result.dataScope, 'shared');
  assert.equal(result.session, current);
  assert.equal(result.sessionTitle, 'Shared Chat');
  assert.deepEqual(host.calls.aggregate, [[true, sharedDataDir]]);
  assert.deepEqual(host.calls.single, [['current-chat', sharedDataDir]]);
  assert.deepEqual(host.calls.title, [['current-chat', sharedDataDir]]);
});

test('absent IDE directory falls back to shared directory when summary DB exists', async () => {
  const host = loader({
    existingPaths: [
      sharedDataDir,
      path.join(sharedDataDir, 'conversation_summaries.db'),
    ],
  });
  const result = await host.sync();
  assert.equal(result.dataScope, 'shared');
  assert.deepEqual(host.calls.aggregate, [[true, sharedDataDir]]);
});

test('empty IDE directory without migration marker does not read shared directory', async () => {
  const host = loader({
    existingPaths: [
      ideDataDir,
      sharedDataDir,
      path.join(sharedDataDir, 'conversations'),
    ],
  });
  const result = await host.sync();
  assert.equal(result.dataScope, 'ide');
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir]]);
});

test('switching data root bypasses the 2-second scan throttle immediately', async () => {
  const existingPaths = new Set([
    ideDataDir,
    path.join(ideDataDir, 'conversations'),
    sharedDataDir,
    path.join(sharedDataDir, 'conversations'),
  ]);
  const host = loader({ existingPaths });
  assert.equal((await host.sync()).dataScope, 'ide');
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir]]);

  // Same root within 2s stays throttled.
  await host.sync();
  assert.equal(host.calls.aggregate.length, 1);

  // Migrating to Hub mode switches root and triggers an immediate rescan.
  existingPaths.delete(path.join(ideDataDir, 'conversations'));
  existingPaths.add(path.join(ideDataDir, '.ide_migration'));
  assert.equal((await host.sync()).dataScope, 'shared');
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir], [true, sharedDataDir]]);
});

test('failed scan after data root switch clears stale stats and retries immediately', async () => {
  const existingPaths = new Set([
    ideDataDir,
    path.join(ideDataDir, 'conversations'),
    sharedDataDir,
    path.join(sharedDataDir, 'conversations'),
  ]);
  const ideStats = { sessions: { 'current-chat': { ...current, promptTokens: 111 } } };
  const sharedStats = { sessions: { 'current-chat': { ...current, promptTokens: 222 } } };
  const sharedSingle = { ...current, promptTokens: 333 };
  let failSharedOnce = true;
  const host = loader({
    existingPaths,
    single: sharedSingle,
    computeStats(_full, dir) {
      if (dir === ideDataDir) return ideStats;
      if (failSharedOnce) {
        failSharedOnce = false;
        throw new Error('busy shared db');
      }
      return sharedStats;
    },
  });

  const first = await host.sync();
  assert.equal(first.dataScope, 'ide');
  assert.equal(first.stats, ideStats);

  // Switch to Hub shared mode; first scan fails.
  existingPaths.delete(path.join(ideDataDir, 'conversations'));
  existingPaths.add(path.join(ideDataDir, '.ide_migration'));
  const failedSwitch = await host.sync();
  assert.equal(failedSwitch.dataScope, 'shared');
  assert.equal(failedSwitch.error, 'stats_read_failed');
  assert.equal(failedSwitch.stats, null, 'stale stats from previous root must be cleared on root switch');
  assert.equal(failedSwitch.session, sharedSingle, 'active session lookup must read from the new root instead of stale stats');
  assert.deepEqual(host.calls.single, [['current-chat', sharedDataDir]]);

  // Immediate next sync within 2s must retry instead of staying throttled on the failed switch.
  const recovered = await host.sync();
  assert.equal(recovered.dataScope, 'shared');
  assert.equal(recovered.error, null);
  assert.equal(recovered.stats, sharedStats);
  assert.deepEqual(host.calls.aggregate, [[true, ideDataDir], [true, sharedDataDir], [true, sharedDataDir]]);
});

test('Hub loopback chat frame quota resolves weekly buckets, tier, and live contextLimit with 60s TTL and force bypass', async () => {
  let rpcCount = 0;
  let lastForce = null;
  let clock = 100_000;
  const rootEl = {
    __reactFiber$1: {
      memoizedProps: {
        services: {
          core: {
            cloudCodeService: {
              async retrieveUserQuotaSummary(force) {
                rpcCount++;
                lastForce = force;
                return {
                  response: {
                    groups: [
                      {
                        displayName: 'Gemini',
                        buckets: [{
                          bucketId: 'gemini_weekly',
                          displayName: 'Weekly Limit Remaining',
                          remaining: { case: 'remainingFraction', value: 0.8 },
                          resetTime: { seconds: 1890000000n, nanos: 0 },
                        }],
                      },
                      {
                        displayName: 'Claude & GPT',
                        buckets: [{
                          bucketId: '3p_weekly',
                          displayName: 'Weekly Limit Remaining',
                          remainingFraction: 0.6,
                          resetTime: '2026-11-30T00:00:00Z',
                        }],
                      },
                    ],
                  },
                };
              },
            },
            authService: {
              _lsClient: {
                async getUserStatus() {
                  return {
                    userStatus: {
                      email: 'dev@example.com',
                      userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
                      cascadeModelConfigData: {
                        clientModelConfigs: [
                          { modelId: 'custom-hub-model', contextWindow: 768000 },
                          { modelId: 'bad-model', contextWindow: 500 },
                        ],
                      },
                    },
                  };
                },
              },
            },
          },
        },
      },
    },
  };
  const jetskiContext = vm.createContext({
    document: { querySelector: sel => (sel === '#root, #app' ? rootEl : null), body: null },
  });
  const loopbackFrame = {
    url: 'http://127.0.0.1:43210/c/current-chat',
    executeJavaScript: async code => vm.runInContext(code, jetskiContext, { timeout: 100 }),
  };
  let externalEvaluated = false;
  const externalFrame = {
    url: 'https://attacker.invalid/c/current-chat',
    executeJavaScript: async code => {
      if (code.includes('readFrameQuota')) externalEvaluated = true;
      return null;
    },
  };
  const host = loader({
    frames: [chatFrame(), externalFrame, loopbackFrame],
    stats: { sessions: { 'current-chat': { promptTokens: 1200, modelName: 'custom-hub-model' } } },
    now: () => clock,
  });

  // First sync starts background quota fetch; forceQuota awaits and surfaces result immediately.
  const first = await host.sync(undefined, { forceQuota: true });
  assert.equal(externalEvaluated, false, 'non-loopback frames must never be queried for quota');
  assert.equal(rpcCount, 1);
  assert.equal(lastForce, true);
  assert.deepEqual(host.calls.quota, [], 'OAuth fetchLiveQuota must be skipped when Hub frame quota succeeds');
  assert.equal(first.quota?.weeklyGemini?.remainingFraction, 0.8);
  assert.equal(first.quota?.weeklyGemini?.resetTime, new Date(1890000000 * 1000).toISOString(), 'BigInt protobuf resetTime.seconds must serialize to ISO string across executeJavaScript');
  assert.equal(first.quota?.weeklyClaude?.remainingFraction, 0.6);
  assert.equal(first.quota?.detectedAccountTier?.tier, 'pro');
  assert.deepEqual(first.quota?.modelContextLimits, { 'custom-hub-model': 768000 });
  assert.equal(first.contextLimit, 768000, 'live modelContextLimits from Hub frame must flow into contextLimit');

  // Within 60s TTL, non-forced poll must reuse cached frame quota without re-invoking RPC.
  clock += 10_000;
  await host.sync();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(rpcCount, 1, 'cached Hub frame quota must not re-run RPC inside 60s TTL');

  // Explicit forceQuota:true bypasses 60s TTL.
  await host.sync(undefined, { forceQuota: true });
  assert.equal(rpcCount, 2, 'forceQuota:true must bypass 60s frame quota TTL');
});

test('missing cloudCodeService in Hub loopback frame falls back cleanly to OAuth fetchLiveQuota', async () => {
  const emptyContext = vm.createContext({
    document: { querySelector: () => ({}), body: null },
  });
  const emptyLoopback = {
    url: 'http://127.0.0.1:43210/c/current-chat',
    executeJavaScript: async code => vm.runInContext(code, emptyContext, { timeout: 100 }),
  };
  const host = loader({
    frames: [chatFrame(), emptyLoopback],
    quotaResult: { capturedAt: '2026-11-23T00:00:00Z', weeklyGemini: { remainingFraction: 0.5, usedFraction: 0.5, displayName: 'Gemini', bucketId: 'gemini', resetTime: null } },
  });
  const result = await host.sync(undefined, { forceQuota: true });
  assert.deepEqual(host.calls.quota, [[true]]);
  assert.equal(result.quota?.weeklyGemini?.remainingFraction, 0.5);
});

(async () => {
  let failed = 0;
  for (const { name, run } of testCases) {
    try { await run(); console.log(`PASS: ${name}`); }
    catch (error) { failed++; console.error(`FAIL: ${name}\n${error.stack}`); }
  }
  console.log(`IDE loader: ${testCases.length - failed}/${testCases.length} cases passed`);
  if (failed) process.exitCode = 1;
})();
