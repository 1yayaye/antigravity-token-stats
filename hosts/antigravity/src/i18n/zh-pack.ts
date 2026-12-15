/**
 * Optional Chinese translation pack entry. Built as its own IIFE bundle
 * (dist-bundle/antigravity-stats-zh-pack.js) and injected before the main bundle;
 * loaders and the installer may skip this file, in which case the UI falls back
 * to English (see antigravity-ui-i18n.ts and LanguageContext.tsx).
 */
import { WINDOW_FRAME_I18N, WINDOW_ZH_PACK } from '../../../../src/injection-contract.cjs';
import { zhTranslations } from '../../../../src/i18n/translations-zh';
import { UI_EXACT_MAP, UI_DYNAMIC_RULES, EXCLUSION_SELECTORS } from './antigravity-ui-dict';
import { AntigravityUITranslator } from './antigravity-ui-i18n';

const win = window as unknown as Record<string, unknown>;
win[WINDOW_ZH_PACK] = {
  statsTranslations: zhTranslations,
  uiDict: {
    exactMap: UI_EXACT_MAP,
    dynamicRules: UI_DYNAMIC_RULES,
    exclusionSelectors: EXCLUSION_SELECTORS,
  },
};

// In plugin:// child frames (such as swarm_board), the main React bundle is not
// loaded; start a lightweight DOM translator directly when running inside one.
if (typeof window !== 'undefined' && window.location?.protocol === 'plugin:') {
  const prevTranslator = win[WINDOW_FRAME_I18N] as AntigravityUITranslator | undefined;
  if (prevTranslator && typeof prevTranslator.stop === 'function') {
    prevTranslator.stop();
  }
  const frameTranslator = new AntigravityUITranslator();
  win[WINDOW_FRAME_I18N] = frameTranslator;
  if (frameTranslator.getLanguage() === 'zh') {
    frameTranslator.start();
  }
}
