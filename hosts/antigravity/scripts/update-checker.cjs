const RELEASE_ROOT = 'https://github.com/1yayaye/antigravity-token-stats/releases/download';
const RELEASE_PAGE_ROOT = 'https://github.com/1yayaye/antigravity-token-stats/releases/tag';
const RELEASE_API = 'https://api.github.com/repos/1yayaye/antigravity-token-stats/releases/latest';
const ACTION_PREFIX = 'antitoken-action://';
let started = false;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.').map(Number);
  return parts.length === 3 && parts.every(n => Number.isSafeInteger(n) && n >= 0) && parts.join('.') === value
    ? parts : null;
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatInlineMarkdown(escapedLine) {
  return escapedLine
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
}

function extractTagSection(raw, tag) {
  const match = new RegExp(`<!--\\s*${tag}\\s*-->([\\s\\S]*?)<!--\\s*/${tag}\\s*-->`, 'i').exec(raw);
  return match ? match[1].trim() : '';
}

function extractHeadingSections(raw) {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let active = null;
  const buckets = { en: [], zh: [] };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,3}\s*(English|EN)\s*$/i.test(trimmed)) {
      active = 'en';
      continue;
    }
    if (/^#{1,3}\s*(中文(?:说明)?|简体中文|ZH(?:-CN)?)\s*$/i.test(trimmed)) {
      active = 'zh';
      continue;
    }
    if (trimmed === '---' && active) continue;
    if (active) buckets[active].push(line);
  }
  const en = buckets.en.join('\n').trim();
  const zh = buckets.zh.join('\n').trim();
  return en && zh ? { en, zh } : null;
}

function selectLocalizedReleaseNotes(body, chinese) {
  const raw = typeof body === 'string' ? body.trim() : '';
  if (!raw) return '';
  const tagEn = extractTagSection(raw, 'en');
  const tagZh = extractTagSection(raw, 'zh');
  if (tagEn && tagZh) return chinese ? tagZh : tagEn;
  const headingSections = extractHeadingSections(raw);
  if (headingSections) return chinese ? headingSections.zh : headingSections.en;
  return raw;
}

function renderReleaseNotesHtml(body, chinese) {
  const raw = selectLocalizedReleaseNotes(body, chinese).slice(0, 12_000);
  if (!raw) {
    return `<p>${escapeHtml(chinese
      ? '本次更新包含多项优化与修复，点击下方按钮可前往 GitHub 查看完整发布公告。'
      : 'This release includes improvements and fixes. Open the GitHub release page for full notes.')}</p>`;
  }

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      html.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }
    const heading = /^#{1,4}\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      html.push(`<h3>${formatInlineMarkdown(escapeHtml(heading[1]))}</h3>`);
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      if (!inList) {
        html.push('<ul>');
        inList = true;
      }
      html.push(`<li>${formatInlineMarkdown(escapeHtml(bullet[1]))}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${formatInlineMarkdown(escapeHtml(line))}</p>`);
  }
  closeList();
  return html.join('\n');
}

function summarizeReleaseNotesText(body, chinese) {
  const raw = selectLocalizedReleaseNotes(body, chinese);
  if (!raw) return '';
  const plain = raw
    .replace(/\r\n?/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const limit = 420;
  const clipped = plain.length > limit ? `${plain.slice(0, limit).trimEnd()}...` : plain;
  return `${chinese ? '更新公告：' : 'Release notes:'}\n${clipped}`;
}

function formatSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatPublishedDate(value) {
  if (typeof value !== 'string') return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return match ? match[1] : '';
}

function buildUpdateDialogHtml({ currentVersion, version, publishedAt, assetSize, body, chinese, isDark }) {
  const theme = isDark ? 'dark' : 'light';
  const title = chinese ? 'AntiToken 更新通知' : 'AntiToken Update Available';
  const heading = chinese ? `发现新版本 v${version}` : `New version v${version} available`;
  const tip = chinese
    ? '下载安装器后，运行并点击“安装 / 更新补丁”即可升级。'
    : 'Download the setup file, run it, and click "Install / Update Patch".';
  const btnLater = chinese ? '稍后提醒' : 'Later';
  const btnDownload = chinese ? '直接下载安装器' : 'Direct Download';
  const btnRelease = chinese ? '前往发布页查看公告' : 'View Release Notes';
  const closeLabel = chinese ? '关闭' : 'Close';
  const langLabel = chinese ? 'EN' : '中文';
  const langAriaLabel = chinese ? 'Switch to English' : '切换为中文';
  const dateText = formatPublishedDate(publishedAt);
  const sizeText = formatSize(assetSize);
  const metaText = sizeText ? `setup.exe · ${sizeText}` : 'setup.exe';
  const notesHtml = renderReleaseNotesHtml(body, chinese);

  return `<!doctype html>
<html lang="${chinese ? 'zh-CN' : 'en'}" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: ${theme};
    --bg-window: ${isDark ? '#13151b' : '#ffffff'};
    --bg-surface: ${isDark ? '#1a1d26' : '#f6f8fb'};
    --bg-elevated: ${isDark ? '#212531' : '#eef2f7'};
    --border-subtle: ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.09)'};
    --border-strong: ${isDark ? 'rgba(255,255,255,0.16)' : 'rgba(15,23,42,0.16)'};
    --text-primary: ${isDark ? '#f4f4f5' : '#111827'};
    --text-secondary: ${isDark ? '#a1a1aa' : '#475569'};
    --text-muted: ${isDark ? '#71717a' : '#64748b'};
    --accent: ${isDark ? '#2f71e3' : '#2563eb'};
    --accent-hover: ${isDark ? '#3b82f6' : '#1d4ed8'};
    --accent-soft: ${isDark ? 'rgba(47,113,227,0.16)' : 'rgba(37,99,235,0.10)'};
    --danger: ${isDark ? '#f87171' : '#dc2626'};
    --scrollbar-track: ${isDark ? '#181b22' : '#e2e8f0'};
    --scrollbar-thumb: ${isDark ? '#3f4656' : '#94a3b8'};
    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    height: 100%;
    background: var(--bg-window);
    color: var(--text-primary);
    font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    font-size: 13.5px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }
  .shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-strong);
  }
  .titlebar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 12px 10px 16px;
    background: var(--bg-surface);
    border-bottom: 1px solid var(--border-subtle);
    -webkit-app-region: drag;
    user-select: none;
  }
  .titlebar-left {
    display: flex;
    align-items: center;
    gap: 9px;
    font-size: 12.5px;
    font-weight: 600;
  }
  .brand-mark {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    background: var(--accent);
    color: #fff;
    display: inline-grid;
    place-items: center;
  }
  .titlebar-actions {
    -webkit-app-region: no-drag;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .lang-btn {
    height: 24px;
    padding: 0 8px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: transparent;
    color: var(--text-secondary);
    text-decoration: none;
    font-size: 11.5px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .lang-btn:hover { background: var(--bg-elevated); color: var(--text-primary); }
  .close-btn {
    -webkit-app-region: no-drag;
    width: 26px;
    height: 26px;
    border-radius: 6px;
    color: var(--text-secondary);
    text-decoration: none;
    display: inline-grid;
    place-items: center;
  }
  .close-btn:hover { background: var(--danger); color: #fff; }
  .hero {
    padding: 16px 20px 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .heading-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  h1 {
    margin: 0;
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .date {
    font-size: 12px;
    color: var(--text-muted);
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-variant-numeric: tabular-nums;
  }
  .ver-strip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 12px;
  }
  .ver-pill {
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--bg-surface);
    color: var(--text-secondary);
  }
  .ver-pill.next {
    background: var(--accent-soft);
    border-color: transparent;
    color: var(--accent);
    font-weight: 600;
  }
  .ver-arrow { color: var(--text-muted); }
  .notes {
    flex: 1;
    min-height: 0;
    margin: 0 20px;
    padding: 14px 16px;
    border-radius: 10px;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    overflow-y: auto;
    scrollbar-width: thin;
    overscroll-behavior: contain;
  }
  .notes h3 {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 650;
    color: var(--text-primary);
  }
  .notes h3:not(:first-child) {
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--border-subtle);
  }
  .notes p {
    margin: 0 0 8px;
    color: var(--text-secondary);
    font-size: 13px;
  }
  .notes ul {
    margin: 0 0 8px;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    color: var(--text-secondary);
    font-size: 13px;
  }
  .notes li strong, .notes p strong { color: var(--text-primary); font-weight: 600; }
  .notes code {
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-size: 11.5px;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
  .footer {
    padding: 12px 20px 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .tip {
    margin: 0;
    font-size: 12px;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .meta {
    font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    font-variant-numeric: tabular-nums;
    color: var(--text-secondary);
    white-space: nowrap;
  }
  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .actions-primary {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 34px;
    padding: 0 13px;
    border-radius: 7px;
    border: 1px solid var(--border-strong);
    background: var(--bg-surface);
    color: var(--text-primary);
    text-decoration: none;
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
  }
  .btn:hover { background: var(--bg-elevated); }
  .btn:focus-visible, .close-btn:focus-visible, .lang-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
  .btn-ghost {
    background: transparent;
    border-color: transparent;
    color: var(--text-secondary);
  }
  .btn-ghost:hover { background: var(--bg-surface); color: var(--text-primary); }
</style>
</head>
<body>
  <div class="shell">
    <div class="titlebar">
      <div class="titlebar-left">
        <span class="brand-mark" aria-hidden="true">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
            <path d="M8 1.5L14 13.5H11.2L8 7L4.8 13.5H2L8 1.5Z" fill="currentColor"/>
          </svg>
        </span>
        <span>${escapeHtml(title)}</span>
      </div>
      <div class="titlebar-actions">
        <a class="lang-btn" href="${ACTION_PREFIX}toggle-lang" aria-label="${escapeHtml(langAriaLabel)}">${escapeHtml(langLabel)}</a>
        <a class="close-btn" href="${ACTION_PREFIX}later" aria-label="${escapeHtml(closeLabel)}">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5"/>
          </svg>
        </a>
      </div>
    </div>
    <div class="hero">
      <div class="heading-row">
        <h1>${escapeHtml(heading)}</h1>
        ${dateText ? `<span class="date">${escapeHtml(dateText)}</span>` : ''}
      </div>
      <div class="ver-strip">
        <span class="ver-pill">v${escapeHtml(currentVersion)}</span>
        <span class="ver-arrow">→</span>
        <span class="ver-pill next">v${escapeHtml(version)}</span>
      </div>
    </div>
    <div class="notes" tabindex="0">${notesHtml}</div>
    <div class="footer">
      <p class="tip">
        <span>${escapeHtml(tip)}</span>
        <span class="meta">${escapeHtml(metaText)}</span>
      </p>
      <div class="actions">
        <a class="btn btn-ghost" href="${ACTION_PREFIX}later">${escapeHtml(btnLater)}</a>
        <div class="actions-primary">
          <a class="btn" href="${ACTION_PREFIX}download">${escapeHtml(btnDownload)}</a>
          <a class="btn btn-primary" href="${ACTION_PREFIX}release">${escapeHtml(btnRelease)}</a>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function showUpdateWindow({ BrowserWindow, nativeTheme }, info, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('later');
    const isDark = nativeTheme ? nativeTheme.shouldUseDarkColors !== false : true;
    const win = new BrowserWindow({
      width: 504,
      height: 510,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      frame: false,
      show: false,
      backgroundColor: isDark ? '#13151b' : '#ffffff',
      title: info.chinese ? 'AntiToken 更新通知' : 'AntiToken Update Available',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: false,
      },
    });

    let currentChinese = Boolean(info.chinese);
    const loadDialog = () => {
      const html = buildUpdateDialogHtml({ ...info, chinese: currentChinese, isDark });
      win.setTitle?.(currentChinese ? 'AntiToken 更新通知' : 'AntiToken Update Available');
      return Promise.resolve(win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`));
    };

    let settled = false;
    const finish = (action, destroy = false) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      try {
        if (!win.isDestroyed?.()) {
          if (destroy && typeof win.destroy === 'function') win.destroy();
          else if (typeof win.close === 'function') win.close();
        }
      } catch {}
      resolve(action);
    };
    const onAbort = () => finish('later', true);
    signal.addEventListener('abort', onAbort, { once: true });

    win.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    win.webContents?.on?.('will-navigate', (event, url) => {
      event?.preventDefault?.();
      if (url === `${ACTION_PREFIX}toggle-lang`) {
        currentChinese = !currentChinese;
        loadDialog().catch(() => finish('later', true));
        return;
      }
      if (url === `${ACTION_PREFIX}release`) finish('release');
      else if (url === `${ACTION_PREFIX}download`) finish('download');
      else if (url === `${ACTION_PREFIX}later`) finish('later');
    });
    win.webContents?.on?.('before-input-event', (_event, input) => {
      if (input?.key === 'Escape') finish('later');
    });
    win.once?.('ready-to-show', () => {
      if (!settled && !signal.aborted) win.show?.();
    });
    win.on?.('closed', () => finish('later'));

    loadDialog().catch(() => finish('later', true));
  });
}

async function promptForUpdate(electron, info, signal) {
  if (typeof electron.BrowserWindow === 'function') {
    return showUpdateWindow(electron, info, signal);
  }
  const { dialog } = electron;
  const { currentVersion, version, body, chinese } = info;
  const notes = summarizeReleaseNotesText(body, chinese);
  const baseDetail = chinese
    ? `当前版本：v${currentVersion}\n下载安装器后，运行并点击“安装 / 更新补丁”。`
    : `Current version: v${currentVersion}\nDownload and run the installer, then click "Install / Update Patch".`;
  const { response: choice } = await dialog.showMessageBox({
    type: 'info',
    title: 'AntiToken',
    message: chinese ? `发现新版本 v${version}` : `New version available: v${version}`,
    detail: notes ? `${baseDetail}\n\n${notes}` : baseDetail,
    buttons: chinese
      ? ['前往发布页查看公告', '直接下载安装器', '稍后']
      : ['View release notes', 'Download installer', 'Later'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
    signal,
  });
  if (choice === 0) return 'release';
  if (choice === 1) return 'download';
  return 'later';
}

// Called after the first desktop UI load; owns one schedule for the whole process.
function startUpdateChecks(electron, currentVersion) {
  if (started) return;
  const { app, net, shell } = electron;
  const current = parseVersion(currentVersion);
  if (!current) throw new Error('Invalid AntiToken package version');
  started = true;

  const promptedVersions = new Set();
  const lifetime = new AbortController();
  let stopped = false;
  let busy = false;
  let request = null;

  async function check() {
    if (stopped || busy) return;
    busy = true;
    request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 15_000);
    try {
      const response = await net.fetch(RELEASE_API, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `AntiToken/${currentVersion}` },
        credentials: 'omit',
        redirect: 'error',
        signal: request.signal,
      });
      if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
      const release = await response.json();
      if (stopped) return;
      if (request.signal.aborted) throw new Error('Update check timed out');
      clearTimeout(timeout);
      if (release?.draft === true || release?.prerelease === true) return;
      if (release?.draft !== false || release?.prerelease !== false ||
          typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
        throw new Error('Invalid release metadata');
      }
      const version = release.tag_name.replace(/^v/, '');
      const next = parseVersion(version);
      if (!next) throw new Error('Invalid release version');
      const difference = next[0] - current[0] || next[1] - current[1] || next[2] - current[2];
      if (difference <= 0 || promptedVersions.has(version)) return;

      const releaseUrl = `${RELEASE_PAGE_ROOT}/${release.tag_name}`;
      if (typeof release.html_url !== 'string' || release.html_url !== releaseUrl) {
        throw new Error('Release page URL is unavailable or invalid');
      }

      const name = `antigravity-token-stats-v${version}-setup.exe`;
      const downloadUrl = `${RELEASE_ROOT}/${release.tag_name}/${name}`;
      const asset = release.assets.find(item => item?.name === name);
      if (asset?.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
          asset.browser_download_url !== downloadUrl) {
        throw new Error('Release installer is unavailable or invalid');
      }

      const chinese = app.getPreferredSystemLanguages()[0]?.toLowerCase().startsWith('zh');
      const action = await promptForUpdate(electron, {
        currentVersion,
        version,
        publishedAt: release.published_at,
        assetSize: asset.size,
        body: release.body,
        chinese,
      }, lifetime.signal);
      promptedVersions.add(version);
      if (!stopped && action === 'release') await shell.openExternal(releaseUrl);
      else if (!stopped && action === 'download') await shell.openExternal(downloadUrl);
    } catch (error) {
      if (!stopped) console.warn('[TokenStats Update]', error.message);
    } finally {
      clearTimeout(timeout);
      request = null;
      busy = false;
    }
  }

  const initialTimer = setTimeout(check, 10_000);
  const interval = setInterval(check, 6 * 60 * 60 * 1000);
  app.once('will-quit', () => {
    stopped = true;
    clearTimeout(initialTimer);
    clearInterval(interval);
    request?.abort();
    lifetime.abort();
  });
}

module.exports = { startUpdateChecks, buildUpdateDialogHtml, renderReleaseNotesHtml, selectLocalizedReleaseNotes };
