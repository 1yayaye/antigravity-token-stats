#!/usr/bin/env node
process.noAsar = true;
/**
 * Antigravity 2.0 ASAR Patcher
 * Programmatically patches app.asar using @electron/asar with factory backup and rollback safety.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');
const {
  getAntigravityResourcesDir,
  findAntigravityExe,
  isAntigravityRunning,
  getDevBundlePathFile,
  safeAtomicReplace,
  safeReplaceDirectory,
} = require('./paths.cjs');
const contract = require('../../../src/injection-contract.cjs');

async function patch(options = {}) {
  const silent = Boolean(options.silent);
  const log = (...args) => { if (!silent) console.log(...args); };

  log('======================================================');
  log('🔧 Patching Antigravity 2.0 Desktop (app.asar)');
  log('======================================================\n');

  const resourcesDir = options.resourcesDir || getAntigravityResourcesDir();
  const asarPath = path.join(resourcesDir, 'app.asar');
  const backupPath = path.join(resourcesDir, 'app.asar.backup');

  // Two layouts call this code: the repo checkout (three levels below the project
  // root) and the release ZIP (esbuild-bundled to <zip>/bin/, where the banner from
  // package-release.cjs defines __RELEASE_ROOT as the ZIP root).
  const projectRoot = typeof __RELEASE_ROOT !== 'undefined'
    ? __RELEASE_ROOT
    : path.resolve(__dirname, '..', '..', '..');

  const bundleCandidates = [
    options.bundlePath,
    path.join(projectRoot, 'dist-bundle', 'antigravity-stats-bundle.js'),
    path.join(projectRoot, 'dist', 'antigravity-stats-bundle.js')
  ].filter(Boolean);
  const bundlePath = bundleCandidates.find(p => fs.existsSync(p)) || bundleCandidates[0];

  const loaderCandidates = [
    options.loaderSource,
    path.join(__dirname, 'loader.cjs'),
    path.join(projectRoot, 'dist', 'loader.cjs')
  ].filter(Boolean);
  const loaderSource = loaderCandidates.find(p => fs.existsSync(p)) || loaderCandidates[0];

  const aggregateCandidates = [
    options.aggregateSource,
    path.join(projectRoot, 'scripts', 'aggregate-stats.cjs'),
    path.join(projectRoot, 'dist', 'aggregate-stats.cjs')
  ].filter(Boolean);
  const aggregateSource = aggregateCandidates.find(p => fs.existsSync(p)) || aggregateCandidates[0];

  const pathsSourceCandidates = [
    path.join(__dirname, 'paths.cjs'),
    path.join(projectRoot, 'dist', 'paths.cjs')
  ];
  const pathsSource = pathsSourceCandidates.find(p => fs.existsSync(p)) || pathsSourceCandidates[0];

  const contractSourceCandidates = [
    path.join(projectRoot, 'src', 'injection-contract.cjs'),
    path.join(projectRoot, 'dist', 'injection-contract.cjs')
  ];
  const contractSource = contractSourceCandidates.find(p => fs.existsSync(p)) || contractSourceCandidates[0];

  const proxyCandidates = [
    options.proxyManagerSource,
    path.join(projectRoot, 'scripts', 'proxy-manager.cjs'),
    path.join(projectRoot, 'dist', 'proxy-manager.cjs')
  ].filter(Boolean);
  const proxyManagerSource = proxyCandidates.find(p => fs.existsSync(p)) || proxyCandidates[0];

  // Optional Chinese translation pack; copied only when requested so --no-zh-pack
  // installs stay English-only.
  const zhPackCandidates = [
    options.zhPackSource,
    path.join(projectRoot, 'dist-bundle', contract.ZH_PACK_FILE),
    path.join(projectRoot, 'dist', contract.ZH_PACK_FILE)
  ].filter(Boolean);
  const zhPackSource = zhPackCandidates.find(p => fs.existsSync(p)) || zhPackCandidates[0];
  // Options only: the CLI entry (require.main block) parses argv into these flags, so
  // a programmatic caller's withZhPack/withStatusBar is never vetoed by host argv.
  const includeZhPack = options.withZhPack !== false;
  const includeStatusBar = options.withStatusBar !== false;
  if (includeZhPack && !fs.existsSync(zhPackSource)) {
    throw new Error(`Chinese translation pack not found at: ${zhPackSource}\nPlease run "npm run build:bundle" first.`);
  }

  if (isAntigravityRunning()) {
    if (options.killRunning) {
      log('Closing running Antigravity process...');
      try {
        execFileSync('taskkill', ['/F', '/IM', 'Antigravity.exe', '/T'], { stdio: 'ignore' });
      } catch {}
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isAntigravityRunning()) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    } else if (!options.skipProcessCheck) {
      throw new Error('Antigravity is currently running. Please close Antigravity before applying the patch to avoid file lock (EBUSY) errors.');
    }
  }

  if (!fs.existsSync(asarPath)) {
    throw new Error(`Target app.asar not found at: ${asarPath}`);
  }

  if (!fs.existsSync(bundlePath)) {
    throw new Error(`Token Stats bundle not found at: ${bundlePath}\nPlease run "npm run build:bundle" first.`);
  }

  if (!fs.existsSync(loaderSource)) {
    throw new Error(`Loader script not found at: ${loaderSource}`);
  }

  if (!fs.existsSync(aggregateSource)) {
    throw new Error(`Aggregate stats script not found at: ${aggregateSource}`);
  }

  if (!fs.existsSync(proxyManagerSource)) {
    throw new Error(`Proxy manager script not found at: ${proxyManagerSource}`);
  }

  const initialContent = fs.readFileSync(asarPath);
  const alreadyModified = initialContent.includes(Buffer.from(contract.MARKER_MAIN_HOOK));

  let backupCreated = false;
  if (!alreadyModified) {
    log(fs.existsSync(backupPath)
      ? '[1/5] Existing backup found; will refresh after validating updated app.asar...'
      : '[1/5] Preparing factory backup (after validating app.asar)...');
  } else if (!fs.existsSync(backupPath)) {
    log('⚠️  Notice: app.asar is already modified and no factory backup was found.');
  } else {
    log('[1/5] Verified existing factory backup: app.asar.backup');
  }

  // Temporary working directory
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-patch-'));
  const extractDir = path.join(tempDir, 'extracted');

  try {
    log('[2/5] Extracting app.asar package...');
    asar.extractAll(asarPath, extractDir);

    log('[3/5] Injecting Token Stats modules & hooks...');
    // Hook dist/main.js
    const mainFile = path.join(extractDir, 'dist', 'main.js');
    if (!fs.existsSync(mainFile)) {
      throw new Error(`Expected dist/main.js in extracted archive at: ${mainFile}`);
    }
    let mainContent = fs.readFileSync(mainFile, 'utf8');
    if (!mainContent.includes(contract.MARKER_MAIN_HOOK)) {
      const mainHook = `\n// ${contract.MARKER_MAIN_HOOK}\ntry { require('./antigravity-stats/loader.cjs'); } catch (e) { console.error('[TokenStats Loader Error]:', e); }\n`;
      const strictMatch = mainContent.match(/^(\s*['"]use strict['"];?\r?\n?)/);
      if (strictMatch) {
        mainContent = strictMatch[0] + mainHook + mainContent.slice(strictMatch[0].length);
      } else {
        mainContent = mainHook + mainContent;
      }
      fs.writeFileSync(mainFile, mainContent, 'utf8');
      log('   ✓ Injected main process hook into dist/main.js');
    } else {
      log('   ✓ dist/main.js already contains hook');
    }

    // Hook dist/preload.js
    const preloadFile = path.join(extractDir, 'dist', 'preload.js');
    if (!fs.existsSync(preloadFile)) {
      throw new Error(`Expected dist/preload.js in extracted archive at: ${preloadFile}`);
    }
    let preloadContent = fs.readFileSync(preloadFile, 'utf8');
    if (!preloadContent.includes(contract.MARKER_PRELOAD_BRIDGE)) {
      const preloadHook = `
// ${contract.MARKER_PRELOAD_BRIDGE}
try {
  const _electron = require('electron');
  const _cb = _electron.contextBridge || (typeof electron_1 !== 'undefined' ? electron_1.contextBridge : null);
  const _ipc = _electron.ipcRenderer || (typeof electron_1 !== 'undefined' ? electron_1.ipcRenderer : null);
  if (_cb && _ipc) {
    _cb.exposeInMainWorld('${contract.WINDOW_SYNC_BRIDGE}', {
      requestSync: (payload) => _ipc.invoke('${contract.IPC_REQUEST_SYNC}', payload),
    });
  }
} catch (e) {
  try {
    electron_1.contextBridge.exposeInMainWorld('${contract.WINDOW_SYNC_BRIDGE}', {
      requestSync: (payload) => electron_1.ipcRenderer.invoke('${contract.IPC_REQUEST_SYNC}', payload),
    });
  } catch (err) {}
}
`;
      preloadContent = preloadContent + preloadHook;
      fs.writeFileSync(preloadFile, preloadContent, 'utf8');
      log('   ✓ Injected contextBridge IPC bridge into dist/preload.js');
    } else {
      log('   ✓ dist/preload.js already contains preload bridge');
    }

    // Injected dist/antigravity-stats/ directory
    const statsDir = path.join(extractDir, 'dist', 'antigravity-stats');
    fs.mkdirSync(statsDir, { recursive: true });
    fs.copyFileSync(loaderSource, path.join(statsDir, 'loader.cjs'));
    fs.copyFileSync(aggregateSource, path.join(statsDir, 'aggregate-stats.cjs'));
    fs.copyFileSync(pathsSource, path.join(statsDir, 'paths.cjs'));
    fs.copyFileSync(contractSource, path.join(statsDir, 'injection-contract.cjs'));
    fs.copyFileSync(path.join(__dirname, 'update-checker.cjs'), path.join(statsDir, 'update-checker.cjs'));
    fs.writeFileSync(path.join(statsDir, 'contract.json'), JSON.stringify({
      version: JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version,
      ...contract,
      features: { ...contract.FEATURES, statusBar: includeStatusBar },
    }, null, 2), 'utf8');
    fs.copyFileSync(proxyManagerSource, path.join(statsDir, 'proxy-manager.cjs'));
    fs.copyFileSync(bundlePath, path.join(statsDir, 'antigravity-stats-bundle.js'));
    if (includeZhPack) {
      fs.copyFileSync(zhPackSource, path.join(statsDir, contract.ZH_PACK_FILE));
    } else {
      // A previous install may have injected the zh-pack; opting out must remove it.
      fs.rmSync(path.join(statsDir, contract.ZH_PACK_FILE), { force: true });
    }
    log('   ✓ Copied loader, aggregate engine, proxy manager, and UI bundle into dist/antigravity-stats/');

    // Record DX redirect
    if (!options.skipDevRedirect) {
      try {
        const devBundleFile = options.devBundleFile || getDevBundlePathFile();
        fs.mkdirSync(path.dirname(devBundleFile), { recursive: true });
        fs.writeFileSync(devBundleFile, bundlePath, 'utf8');
        log(`   ✓ Configured dev-bundle redirect: ${bundlePath}`);
      } catch (e) {
        log(`   ⚠️ Failed to set dev-bundle.path: ${e.message}`);
      }
    }

    // Repack asar
    log('[4/5] Repacking app.asar (unpacking chrome-devtools-mcp)...');
    const newAsarPath = path.join(tempDir, 'app.asar');
    await asar.createPackageWithOptions(extractDir, newAsarPath, {
      unpack: '**/chrome-devtools-mcp/**'
    });

    // Verification
    const minSize = options.minAsarSize !== undefined ? options.minAsarSize : 1024 * 1024 * 3;
    const stat = fs.statSync(newAsarPath);
    if (stat.size < minSize) {
      throw new Error(`Generated asar size (${stat.size} bytes) is below minimum threshold (${minSize} bytes)`);
    }

    const verifyBuf = fs.readFileSync(newAsarPath);
    if (!verifyBuf.includes(Buffer.from(contract.MARKER_MAIN_HOOK))) {
      throw new Error(`Repacked asar does not contain ${contract.MARKER_MAIN_HOOK} marker`);
    }
    log(`   ✓ Repacked archive validated (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);

    // Commit factory backup only after source extraction and repacked validation succeed,
    // so a corrupted app.asar never overwrites an existing valid backup.
    if (!alreadyModified) {
      const isUpdate = fs.existsSync(backupPath);
      log(isUpdate ? '   Refreshing factory backup from validated app.asar...' : '   Saving factory backup: app.asar.backup...');
      const initialUnpacked = asarPath + '.unpacked';
      const backupUnpacked = backupPath + '.unpacked';
      if (fs.existsSync(initialUnpacked)) {
        safeReplaceDirectory(initialUnpacked, backupUnpacked);
      } else if (fs.existsSync(backupUnpacked)) {
        fs.rmSync(backupUnpacked, { recursive: true, force: true });
      }
      safeAtomicReplace(asarPath, backupPath);
      backupCreated = !isUpdate;
      log('   ✓ Factory backup saved.');
    }

    // Safe atomic replacement: update .unpacked before committing app.asar so
    // a directory failure never leaves a patched archive paired with stale unpacked files.
    log('[5/5] Applying patched app.asar...');
    const newUnpacked = newAsarPath + '.unpacked';
    const targetUnpacked = asarPath + '.unpacked';
    const backupUnpacked = backupPath + '.unpacked';
    let replacedUnpacked = false;
    try {
      if (fs.existsSync(newUnpacked)) {
        safeReplaceDirectory(newUnpacked, targetUnpacked);
        replacedUnpacked = true;
      }
      safeAtomicReplace(newAsarPath, asarPath);
      asar.uncacheAll();
    } catch (err) {
      if (replacedUnpacked && fs.existsSync(backupUnpacked)) {
        try { safeReplaceDirectory(backupUnpacked, targetUnpacked); } catch {}
      }
      if (err.code === 'EBUSY') {
        throw new Error('Failed to replace app.asar because Antigravity is currently running. Please close Antigravity and retry.');
      }
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        throw new Error(`Permission denied writing to ${asarPath}. If Antigravity is installed under Program Files, run the installer as Administrator.`);
      }
      throw err;
    }

    const shouldInstallProxy = options.withProxy !== false && !process.argv.includes('--no-proxy');
    if (shouldInstallProxy) {
      try {
        const proxyManager = require(proxyManagerSource);
        const port = Number(options.proxyPort || 7890);
        const type = options.proxyType || 'socks5';
        proxyManager.installProxy('desktop', { port, type, skipProcessCheck: true });
        log(`   ✓ Local process proxy deployed alongside Antigravity.exe (${type}://127.0.0.1:${port})`);
      } catch (err) {
        log(`   ⚠️ Proxy installation skipped: ${err.message}`);
      }
    }

    log('\n======================================================');
    log('✓ SUCCESS: Antigravity 2.0 has been successfully patched!');
    log('  Launch Antigravity normally via desktop shortcut or:');
    log('  npm run launch');
    log('======================================================\n');

    return {
      patched: true,
      backupCreated,
      asarPath
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

if (require.main === module) {
  const cliOptions = {
    killRunning: process.argv.includes('--kill') || process.argv.includes('--force'),
    skipProcessCheck: process.argv.includes('--skip-process-check'),
    skipDevRedirect: process.argv.includes('--skip-dev-redirect'),
    withProxy: !process.argv.includes('--no-proxy'),
    // GUI default is opt-in (installer checkboxes unchecked); CLI installs everything
    // unless explicitly excluded, mirroring the --no-proxy asymmetry (CHANGELOG 1.7.0).
    withZhPack: !process.argv.includes('--no-zh-pack'),
    withStatusBar: !process.argv.includes('--no-status-bar'),
    proxyPort: (process.argv.find(a => a.startsWith('--proxy-port=')) || '').split('=')[1] || undefined,
    proxyType: (process.argv.find(a => a.startsWith('--proxy-type=')) || '').split('=')[1] || undefined,
  };
  patch(cliOptions).catch(err => {
    console.error('\n❌ [Patch Error]:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  getAntigravityResourcesDir,
  findAntigravityExe,
  isAntigravityRunning,
  safeAtomicReplace,
  safeReplaceDirectory,
  patch
};
