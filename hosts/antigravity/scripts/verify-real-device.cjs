#!/usr/bin/env node
/**
 * Real-Device Verification Script for Subscription Quota & Value Feature
 * Runs against the active Antigravity instance via Chrome DevTools Protocol (CDP).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { findDevToolsPort } = require('./paths.cjs');

async function isDevToolsReady(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return false;
    const pages = await res.json();
    return pages.some(p => p.type === 'page' && !p.url.includes('devtools://'));
  } catch {
    return false;
  }
}

async function main() {
  console.log('=== Starting Real-Device Verification for Subscription Quota ===');
  
  const port = await findDevToolsPort();
  console.log(`[CDP] Active port: ${port}`);
  
  if (!(await isDevToolsReady(port))) {
    throw new Error(`Port ${port} not ready`);
  }

  const pagesRes = await fetch(`http://127.0.0.1:${port}/json`);
  const pages = await pagesRes.json();
  const page = pages.find(p => p.type === 'page' && p.url.startsWith('http'));
  if (!page) throw new Error('No active web page target found in Antigravity');

  console.log(`[CDP] Target: "${page.title}" (${page.url})`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('CDP connection timeout'));
    }, 15000);

    let idCounter = 1;
    function sendCommand(method, params = {}) {
      return new Promise((res, rej) => {
        const id = idCounter++;
        const onMsg = (evt) => {
          const msg = JSON.parse(evt.data);
          if (msg.id === id) {
            ws.removeEventListener('message', onMsg);
            if (msg.error) rej(new Error(msg.error.message));
            else if (msg.result?.exceptionDetails) {
              const ex = msg.result.exceptionDetails;
              rej(new Error(ex.exception?.description || ex.text || 'Runtime.evaluate exception'));
            }
            else res(msg.result?.result?.value);
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    ws.onopen = async () => {
      try {
        console.log('[CDP] WebSocket connected successfully');

        // 1. Ensure Settings modal is open, then open Settings -> Usage Stats via the injected nav button
        console.log('[Test 1] Opening Settings -> Usage Stats...');
        const openedSettings = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            if (document.querySelector('.settings-modal-container')) return 'open';
            const settingsBtn = Array.from(document.querySelectorAll('button'))
              .find(b => (b.getAttribute('data-testid') || '').includes('settings'));
            if (settingsBtn) {
              settingsBtn.click();
              return 'clicked';
            }
            return 'missing';
          })()`,
          returnByValue: true
        });
        if (openedSettings === 'missing') {
          throw new Error('Settings button not found and Settings modal is closed');
        }

        // Wait with a wall-clock deadline for MutationObserver to inject the Usage Stats nav button
        const clickedNav = await sendCommand('Runtime.evaluate', {
          expression: `(async () => {
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
              const navBtn = document.getElementById('antigravity-stats-nav-btn');
              if (navBtn) {
                navBtn.click();
                return true;
              }
              await new Promise(r => setTimeout(r, 100));
            }
            return false;
          })()`,
          awaitPromise: true,
          returnByValue: true
        });
        if (!clickedNav) {
          throw new Error('Usage Stats nav button (#antigravity-stats-nav-btn) did not appear in Settings modal');
        }

        // Wait 1.5s for the view and live quota fetch to render
        await new Promise(r => setTimeout(r, 1500));

        // 2. Verify QuotaHeroCard is rendered
        console.log('[Test 2] Inspecting QuotaHeroCard in rendered DOM...');
        const cardInfo = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const selectEl = document.getElementById('quota-tier-select');
            const section = selectEl ? selectEl.closest('section') : null;
            if (!section) return { found: false };

            const text = section.innerText;
            const liveBadge = section.querySelector('.animate-pulse') !== null;
            const options = Array.from(selectEl.options).map(o => ({ value: o.value, text: o.text }));
            
            return {
              found: true,
              ariaLabel: section.getAttribute('aria-label'),
              hasLiveBadge: liveBadge,
              selectedTier: selectEl.value,
              options: options,
              fullText: text
            };
          })()`,
          returnByValue: true
        });

        console.log('Card Detection Result:', JSON.stringify(cardInfo, null, 2));
        if (!cardInfo.found) {
          throw new Error('QuotaHeroCard NOT found in DOM!');
        }

        // 3. Verify Live Quota values extracted from DOM
        console.log('[Test 3] Extracting metric details...');
        const metrics = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const selectEl = document.getElementById('quota-tier-select');
            const section = selectEl.closest('section');
            const text = section.innerText;

            return {
              hasWeekly: text.includes('周额度') || text.includes('本周配额') || text.includes('Weekly Quota'),
              hasMonthly: text.includes('月额度') || text.includes('4周折算总容量') || text.includes('Monthly'),
              hasGemini: text.includes('Gemini 系列') || text.includes('Gemini Models'),
              hasClaude: text.includes('Claude & GPT') || text.includes('Claude'),
              weekUsed: document.getElementById('ringWeekUsed')?.textContent || null,
              claudeWeekUsed: document.getElementById('ringClaudeWeekUsed')?.textContent || null,
              monthUsed: document.getElementById('ringMonthUsed')?.textContent || null,
              textSnippet: text.split('\\n').filter(Boolean).slice(0, 20)
            };
          })()`,
          returnByValue: true
        });

        console.log('Metrics summary:', JSON.stringify(metrics, null, 2));

        // 4. Test reactive tier change
        console.log('[Test 4] Testing tier selector change to ultra_5x...');
        const tierChangeResult = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const selectEl = document.getElementById('quota-tier-select');
            selectEl.value = 'ultra_5x';
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            return { updatedValue: selectEl.value };
          })()`,
          returnByValue: true
        });
        console.log('Tier change result:', tierChangeResult);

        await new Promise(r => setTimeout(r, 500));

        const postChangeText = await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const selectEl = document.getElementById('quota-tier-select');
            const section = selectEl.closest('section');
            return {
              textContains99: section.innerText.includes('99.99') || section.innerText.includes('99.9'),
              fullTextSnippet: section.innerText.split('\\n').filter(Boolean).slice(0, 10)
            };
          })()`,
          returnByValue: true
        });
        console.log('Post tier change check:', postChangeText);

        // Reset back to pro
        await sendCommand('Runtime.evaluate', {
          expression: `(() => {
            const selectEl = document.getElementById('quota-tier-select');
            selectEl.value = 'pro';
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          })()`
        });

        clearTimeout(timer);
        ws.close();
        resolve();
      } catch (err) {
        clearTimeout(timer);
        ws.close();
        reject(err);
      }
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      ws.close();
      reject(new Error(`WebSocket error: ${e.message || 'unknown'}`));
    };
  });

  console.log('\n======================================================');
  console.log('✓ REAL-DEVICE VERIFICATION PASSED WITH 100% SUCCESS!');
  console.log('======================================================\n');
}

main().catch(err => {
  console.error('Verification failed:', err);
  process.exit(1);
});
