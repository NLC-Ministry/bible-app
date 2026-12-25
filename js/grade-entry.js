// js/grade-entry.js — 「線上簡答批改」獨立頁 (grade.html) 的進入點。
// 設計文件：docs/exam-online-grading-design.md
//
// 批改人員 = 一般 NLC 會友（不需 admin 角色）。連結：/grade?paper=<id>。
// 點進來 → SSO 登入 → 只看到指派給自己的名單。
// 只載入需要的核心（config / state / auth / db），不載 app 的 router / views /
// PWA / Tailwind / Chart。與 js/exam-entry.js 同一套前置。

import '../config.js';
import './data/bible_data.js';
import './data/bible_verse_counts.js';
import './copy/zh-Hant.js';
import './data/church_campaign.js';
import './design/design-tokens.js';
import './design/design-system-helpers.js';
import './design/icon-registry.js';
import './design/icons.js';
import './state.js';
import './auth.js';
import './auth-launch.mjs';
import './db.js';
import './utils.js';
import './gamification.js';
import { mountGradingWorkspace } from './modules/grading.js';
import { ensureStandaloneLogin, useSignedInDataClient } from './standalone-login.mjs';

const boot = document.getElementById('grade-boot');
const setBoot = (msg) => { if (boot) boot.textContent = msg; };

(async () => {
  try { window.initTheme?.(); } catch (_) {}

  // 沒登入就帶著「登入完回這張卷」去登入（#789）。
  if (!await ensureStandaloneLogin({ boot })) return;

  // 取得 state.currentUser（宣示畫面要顯示姓名）；失敗不致命。skipReadingLogs：
  // 這頁不顯示閱讀紀錄/進度，不用連帶抓那份資料。
  try {
    if (typeof window.db.loadUserData === 'function') await window.db.loadUserData(true, { skipReadingLogs: true });
  } catch (err) {
    console.warn('[grade-entry] loadUserData failed', err);
  }
  useSignedInDataClient();

  const qs = new URLSearchParams(location.search);
  const paperId = qs.get('paper') || null;
  const attemptId = qs.get('attempt') || null;
  if (!paperId) {
    setBoot('連結缺少試卷代碼（?paper=…）。請向管理員索取正確的批改連結。');
    return;
  }
  boot?.remove();
  mountGradingWorkspace({ paperId, attemptId });
})();
