import { getResponsePayloadBytes, networkMetrics } from './performance/network-metrics.mjs';
import { fetchNlcTracked } from './diagnostics/report-diagnostics.mjs';
import { expandReadingLogDigest, fetchPlanReadingLogs, fetchPlanStatsRoster } from './data/reading-log-batches.mjs';
import { createReadCoalescer } from './data/nlc-read-coalescer.mjs';
import { createLeaderboardCache } from './data/leaderboard-cache.mjs';
import {
  BOOT_SNAPSHOT_KEY,
  BOOT_SNAPSHOT_STORE,
  bootSnapshotToLoadResults,
  buildBootSnapshot,
  isUsableBootSnapshot
} from './data/boot-snapshot.mjs';
import { HIGHLIGHTS_MERGED_EVENT, highlightKey, mergeServerHighlights } from './data/highlight-merge.mjs';
import { DEFAULT_PAGE_SIZE, isLastPage, normalizePageSize } from './data/pagination.mjs';
import { serverOrgFromProfile } from './data/profile-org-display.mjs';
import { filterLogsToPlanBooks, getConfirmedReadingRound, getCurrentRoundChapterProgress } from './data/current-round-progress.mjs';
import {
  buildMergedUserFromRosterSummary,
  fetchPlanStatsRosterSummary,
  rosterSummaryPlan,
  rosterSummaryProfile,
  rosterSummaryStats
} from './data/plan-stats-roster-summary.mjs';
import { isPlanProgressLocked } from './data/plan-progress-availability.mjs';
import { pastoralZoneRequiredMessage, retryAfterMemberHubSync } from './data/pastoral-zone-gate.mjs';
import { PLAN_CHECKIN_CLOSED_CODE, isPlanCheckInClosed, isPlanCheckInClosedForEveryone, isPlanMakeupOpen, normalizeGraceDays } from './data/plan-checkin-window.mjs';
import {
  READING_LOG_DIGEST_RPC,
  READING_LOG_SELECT,
  addLoadedPlanToScope,
  applyOpenReadingLogFilter,
  collectReadDateKeys,
  createPlanReadingLogLoader,
  createReadingLogScope,
  digestRoundLogs,
  filterOpenScopeLogs,
  getLazilyLoadedPlanIds,
  isPlanReadingLogsLoaded,
  legacyReadingLogCacheKey,
  loadBootReadingLogs,
  mergeOpenScopeReadingLogs,
  mergePlanReadingLogs,
  parseReadingLogScope,
  parseStoredReadingLogDigest,
  readingLogCacheKeys,
  readingLogOpenCacheKey,
  readingLogPlanCacheKey,
  removePlanFromDigest
} from './data/reading-log-scope.mjs';
import {
  buildPersonalPlanFields,
  buildPersonalPlanInsert,
  canCreatePersonalPlan,
  isPersonalPlan,
  normalizePersonalPlanName,
  personalPlanErrorMessage,
  validatePersonalPlanName
} from './data/personal-plans.mjs';
import { getUserOnboardingBlock } from './member-journey.mjs';
import { BOOT_ACTIONS } from './auth/boot-state.mjs';
import { fetchAuthSession, recordSilentUpgradeError, resolveBootAction } from './auth/boot-session.mjs';
import { clearPendingLogout, hasPendingLogout, postAuthLogout } from './auth/app-ticket.mjs';
import { getBootCardCopy } from './auth/boot-copy.mjs';
import { globalPlanScheduleFields, resolveGlobalPlanCampaign } from '../supabase/functions/_shared/progress/plan-schedule.mjs';
import {
  OFFLINE_IDENTITY_KEY,
  buildOfflineIdentity,
  parseOfflineIdentity,
  resolveUsableOfflineIdentity
} from './data/offline-identity.mjs';
import { resolveEnrollmentPlanId } from './modules/admin-user-directory-filter.mjs';
import {
  ADMIN_USER_DIRECTORY_RPC,
  adminUserDirectoryFromDigest,
  buildPresetKeyToPlanId,
  isAdminUserDirectoryDigest,
  managedScopeProfilesFromDigest
} from './data/admin-user-directory.mjs';
import {
  BIBLE_HUB_CONTINUE_RETURN_TO,
  applyLoginGateView,
  consumeBibleHubResume,
  getLoginGateCopy,
  launchMemberHubContinue
} from './login-onboarding-gate.mjs';
import { maybeAutoRedirectToSso } from './login-auto-redirect.mjs';
import { clearPageLoginError, LOGIN_FLOW_STARTED_AT_KEY, setPageLoginError } from './login-retry-hint.mjs';
import { rememberLoginMethod, renderLoginMethodHint } from './login-method-memory.mjs';
import { renderStandaloneLoginHint } from './standalone-login-hint.mjs';
import { abandonPlanRecovery, finishPlanRecoveryAfterCallback } from './plan-recovery.mjs';
import { SESSION_EXPIRED_MESSAGE, isAuthExpiredError } from './copy/auth-messages.mjs';
import { BOOT_FETCH_TIMEOUT_MS, DATA_READ_TIMEOUT_MS, fetchWithTimeout, withSoftTimeout } from './net-timeout.mjs';
import {
  COMMENTARY_INDEX_CACHE_KEY,
  normalizeTopicTags,
  normalizeVerseRange,
  parseTermAliases
} from './data/passage-commentary.mjs';
import { createCommentaryRepository } from './data/commentary-repository.mjs';
import { buildPlanGroups } from './data/plan-groups.mjs';
import { commentaryReviewErrorMessage, toBellNotification } from './data/commentary-review.mjs';

// #738：上次跟伺服器確認新登入會員狀態的時間（refreshAppSessionState 的節流）。
const APP_SESSION_CHECKED_KEY = "nlc_app_session_checked_at";
const APP_SESSION_RECHECK_MS = 60 * 60 * 1000;

window.__nlcNetworkMetrics = Object.freeze({
  snapshot: () => networkMetrics.snapshot(),
  summary: () => networkMetrics.summary()
});

const _storageDebounceTimers = {};

export function safeStorageSet(key, value, debounceMs = 0) {
  const doWrite = () => {
    try {
      const strVal = typeof value === "string" ? value : JSON.stringify(value);
      localStorage.setItem(key, strVal);
    } catch (err) {
      if (err && (err.name === "QuotaExceededError" || err.code === 22)) {
        console.warn("[Storage] QuotaExceededError detected! Clearing non-critical caches...");
        try {
          localStorage.removeItem("nlc_all_users_cache");
          localStorage.removeItem("nlc_all_users_cache_ts");
          localStorage.removeItem("church_announcements");
          const strVal = typeof value === "string" ? value : JSON.stringify(value);
          localStorage.setItem(key, strVal);
        } catch (e) {
          console.error("[Storage] Emergency purge failed:", e);
        }
      }
    }
  };

  if (debounceMs > 0) {
    if (_storageDebounceTimers[key]) clearTimeout(_storageDebounceTimers[key]);
    _storageDebounceTimers[key] = setTimeout(doWrite, debounceMs);
  } else {
    setTimeout(doWrite, 0);
  }
}
if (typeof window !== "undefined") {
  window.safeStorageSet = safeStorageSet;
}

// Relative-time label for the offline-mode banner — tells the user how
// stale the cached plan/reading-log snapshot they're looking at actually is.
export function formatOfflineSnapshotSyncedAt(isoString) {
  if (!isoString) return "（尚未有可用的離線快照）";
  const syncedAtMs = Date.parse(isoString);
  if (!Number.isFinite(syncedAtMs)) return "（尚未有可用的離線快照）";
  const diffMs = Date.now() - syncedAtMs;
  if (diffMs < 60000) return "（資料同步於剛剛）";
  const diffMinutes = Math.floor(diffMs / 60000);
  if (diffMinutes < 60) return `（資料同步於 ${diffMinutes} 分鐘前）`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `（資料同步於 ${diffHours} 小時前）`;
  const diffDays = Math.floor(diffHours / 24);
  return `（資料同步於 ${diffDays} 天前）`;
}
if (typeof window !== "undefined") {
  window.formatOfflineSnapshotSyncedAt = formatOfflineSnapshotSyncedAt;
}
/**
 * 依計畫名稱查找目前階段定義的 key。
 * @param {string} name
 * @returns {string|null}
 */
function getPresetKeyByName(name) {
  if (!name) return null;
  const target = String(name).trim();
  const match = Object.entries(CHURCH_PLAN_PRESETS).find(([, preset]) =>
    String(preset.name || "").trim() === target
  );
  return match ? match[0] : null;
}

const OWN_READING_PLAN_COLUMNS = "id, user_id, global_plan_id, name, start_date, end_date, target_books, preset_key, current_round, upgrade_prompt_handled, current_round_started_at, is_fixed, reading_days_per_week, rest_weekdays, created_at";

// #748 makeup_open：正式站前端可能比 migration 早上線，查不到這欄就退回不含它的查詢
//（計畫清單照常載入，只是還沒有補讀開關）。
const GLOBAL_PLAN_BASE_COLUMNS = "id, name, description, start_date, end_date, grace_days, target_books, is_hidden, is_fixed, plan_kind, rules, rule_version, published_at, audience_regions";
const GLOBAL_PLAN_COLUMNS = `${GLOBAL_PLAN_BASE_COLUMNS}, makeup_open`;

function isMissingMakeupOpenColumn(error) {
  if (!error) return false;
  return /makeup_open/.test(`${error.message || ""} ${error.details || ""} ${error.hint || ""}`);
}

function isMissingPersonalPlanColumn(error) {
  if (!error) return false;
  return String(error.code || "") === "42703" || /is_personal/.test(String(error.message || ""));
}

function isUuid(value) {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function quotePostgrestValue(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Supabase/PostgREST caps rows per request (the project's configured
// db.max_rows, commonly 1000; the nlc-data Edge Function clamps any .range()
// span to 1000 — 200 before #399 — see supabase/functions/nlc-data/index.ts).
// Pages advance by the rows actually received and only stop on an empty page
// or one shorter than the old 200 cap (js/data/pagination.mjs), so a 1000-row
// request against a not-yet-redeployed nlc-data still fetches everything.
// Any "fetch every row" query — e.g. the admin member directory — that
// doesn't paginate silently truncates once real data passes that cap, so
// counts/lists quietly stop growing instead of erroring. buildQuery must be
// a factory that returns a *fresh* query builder each call (chainable
// builders here are single-use), since .range() is appended per page.
//
// Every page is also ordered by a unique tie-breaker (#351), appended after
// whatever .order() the caller already set. Without a unique order, each
// page is a separate request that PostgreSQL may answer in a different row
// order (a different plan on another pooled connection, or rows moved by an
// UPDATE such as nlc-session touching profiles on every login), so pages
// overlap and some rows are never fetched — #348 showed 421 chapters coming
// back as 374/375/418. `orderBy` defaults to the primary key `id`; a table
// without an `id` column must pass its own unique key (reading_team_members:
// ["team_id", "user_id"]). scripts/paginated-stable-order.test.mjs enforces it.
const READING_TEAM_MEMBERS_ORDER = ["team_id", "user_id"]; // composite PK, no id column
async function fetchAllRows(buildQuery, { orderBy = ["id"], pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const size = normalizePageSize(pageSize);
  const rows = [];
  let from = 0;
  while (true) {
    let query = buildQuery();
    if (typeof query.order === "function") {
      for (const column of orderBy) query = query.order(column, { ascending: true });
    }
    const { data, error } = await query.range(from, from + size - 1);
    if (error) return { data: rows, error };
    const page = data || [];
    rows.push(...page);
    if (isLastPage(page.length, size)) break;
    from += page.length;
  }
  return { data: rows, error: null };
}

// PostgREST encodes an `.in()` filter's values directly into the request
// URL (`id=in.(uuid,uuid,...)`). Once the church has accumulated enough
// reading_teams across every quarterly stage, an unbounded id list here can
// make that URL long enough to trip an HTTP/2 request-size limit somewhere
// in the path (Cloudflare/PostgREST/the Edge Runtime's own HTTP client) —
// surfacing as a bare "stream error … unspecific protocol error", not a
// normal Postgres error. Chunk the ids and merge results instead of sending
// one giant filter.
async function fetchRowsInChunks(buildQueryForChunk, ids, chunkSize = 100) {
  const uniqueIds = Array.from(new Set(ids));
  const rows = [];
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const { data, error } = await buildQueryForChunk(chunk);
    if (error) return { data: rows, error };
    rows.push(...(data || []));
  }
  return { data: rows, error: null };
}

function createEmptyOrgStructure(revision = 0) {
  return {
    regions: [],
    zones: {},
    groups: {},
    rawRegions: [],
    rawZones: [],
    rawGroups: [],
    // 大區/牧區顯示順序統一以 great_regions/pastoral_zones.sort_order 為
    // 唯一來源（見 migration 0133），不在前端寫死清單——name -> sort_order。
    regionSortOrder: {},
    zoneSortOrder: {},
    revision
  };
}

// 依 sort_order 排序，找不到對應值的名稱一律排到最後，彼此之間再照字母排序，
// 確保沒被登記的大區/牧區還是會出現，不會被排序邏輯悄悄吃掉。
function compareByOrgDisplayOrder(sortOrderMap) {
  return (a, b) => {
    const aOrder = Object.prototype.hasOwnProperty.call(sortOrderMap, a) ? sortOrderMap[a] : Infinity;
    const bOrder = Object.prototype.hasOwnProperty.call(sortOrderMap, b) ? sortOrderMap[b] : Infinity;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return String(a).localeCompare(String(b), "zh-Hant");
  };
}
if (typeof window !== "undefined") {
  window.compareByOrgDisplayOrder = compareByOrgDisplayOrder;
}

/**
 * A plan can be referenced by a global UUID, its current stage key, or its
 * display name. Keep those aliases together so statistics stay plan-specific.
 */
function getPlanFilterAliases(filterValue) {
  if (!filterValue) return [];

  const aliases = new Set([String(filterValue)]);
  const activePlan = state.activePlan || null;
  const activeIdentifiers = activePlan
    ? [activePlan.id, activePlan.globalPlanId, activePlan.presetKey, activePlan.name].filter(Boolean).map(String)
    : [];

  const presetKey = CHURCH_PLAN_PRESETS[filterValue]
    ? String(filterValue)
    : getPresetKeyByName(filterValue);

  const activePresetKey = activePlan
    ? (CHURCH_PLAN_PRESETS[activePlan.presetKey] ? activePlan.presetKey : getPresetKeyByName(activePlan.name))
    : null;
  const matchesActivePlan = activeIdentifiers.includes(String(filterValue))
    || (presetKey && activePresetKey === presetKey);

  if (matchesActivePlan) {
    activeIdentifiers.forEach(value => aliases.add(value));
  }

  const resolvedPresetKey = presetKey || (matchesActivePlan ? activePresetKey : null);
  if (resolvedPresetKey && CHURCH_PLAN_PRESETS[resolvedPresetKey]) {
    aliases.add(resolvedPresetKey);
    aliases.add(CHURCH_PLAN_PRESETS[resolvedPresetKey].name);
  }

  (state.globalPlans || []).forEach(plan => {
    const planIdentifiers = [plan.id, plan.globalPlanId, plan.presetKey, plan.name].filter(Boolean).map(String);
    const planPresetKey = plan.presetKey && CHURCH_PLAN_PRESETS[plan.presetKey]
      ? plan.presetKey
      : getPresetKeyByName(plan.name);
    if (planIdentifiers.some(value => aliases.has(value)) || (resolvedPresetKey && planPresetKey === resolvedPresetKey)) {
      planIdentifiers.forEach(value => aliases.add(value));
    }
  });

  return Array.from(aliases);
}

function mapGlobalPlanRecord(dbPlan) {
  // 哪種計畫、掛哪份活動定義、起訖／書卷／預設代號：規則和伺服器共用（#564，plan-schedule.mjs）。
  // 延後大區梯次（church_campaign_stage_cohort）：**只沿用獎勵，其他都獨立**。
  // 它是一個普通的固定日期計畫（自己的名稱 / 起訖 / 經卷），排程走一般路徑；
  // 唯一跟正式階段共用的是「完成給哪個獎」——靠 stageNo / awardName 帶著，
  // 不掛 campaignDefinition，不進 campaign 排程機制。
  // 總表沒存規則時退回 window.CHURCH_CAMPAIGN（本機模式可能被管理員存的版本換掉）。
  const resolved = resolveGlobalPlanCampaign(dbPlan, { masterDefinition: window.CHURCH_CAMPAIGN });
  const { isCampaignMaster, isCampaignStage, isCohortStage, campaignDefinition, cohortStageNo, cohortSourceStage } = resolved;
  if (isCohortStage && !cohortStageNo) {
    console.error(
      `[cohort] global_plan ${dbPlan.id} 找不到來源階段序（rules 缺 stageNo / cohortSourceStageNo）；` +
      `發獎會失效。rules keys=${dbPlan.rules ? Object.keys(dbPlan.rules).join(",") : "(none)"}`
    );
  }

  const useCampaignSchedule = Boolean(campaignDefinition);
  const scheduleFields = globalPlanScheduleFields(dbPlan, resolved);
  return {
    id: dbPlan.id,
    globalPlanId: dbPlan.id,
    parentCampaignId: campaignDefinition
      ? campaignDefinition.parentCampaignId
      : (cohortSourceStage && cohortSourceStage.parentCampaignId) || null,
    name: isCampaignMaster ? "教會階段規則設定" : (useCampaignSchedule ? campaignDefinition.name : dbPlan.name),
    description: useCampaignSchedule ? campaignDefinition.description : dbPlan.description,
    startDate: scheduleFields.startDate,
    endDate: scheduleFields.endDate,
    books: scheduleFields.books,
    presetKey: scheduleFields.presetKey,
    audienceRegions: Array.isArray(dbPlan.audience_regions) && dbPlan.audience_regions.length
      ? dbPlan.audience_regions.slice() : null,
    isHidden: Boolean(dbPlan.is_hidden),
    isFixed: dbPlan.is_fixed !== false,
    is_fixed: dbPlan.is_fixed !== false,
    graceDays: normalizeGraceDays(dbPlan.grace_days),
    makeupOpen: dbPlan.makeup_open === true,
    planKind: isCampaignMaster ? "church_campaign"
      : (isCampaignStage ? "church_campaign_stage"
      : (isCohortStage ? "church_campaign_stage_cohort" : (dbPlan.plan_kind || "standard"))),
    // cohort：階段序 / 獎名 / 輪次沿用來源正式階段（發獎靠這些），其餘獨立。
    stageNo: campaignDefinition ? Number(campaignDefinition.stageNo) : (cohortStageNo || null),
    roundNo: campaignDefinition
      ? Number(campaignDefinition.roundNo)
      : (cohortSourceStage && Number(cohortSourceStage.roundNo)) || null,
    phase: campaignDefinition
      ? campaignDefinition.phase
      : (cohortSourceStage && cohortSourceStage.phase) || null,
    awardName: campaignDefinition
      ? campaignDefinition.awardName
      : (cohortSourceStage && cohortSourceStage.awardName) || null,
    // cohort 的考試日期由該大區領袖日後自訂——建立時不帶。
    examDate: campaignDefinition ? campaignDefinition.examDate : null,
    // 鎖住時是否仍出現在探索清單（月度期末賽 = true；第三階段之後 = 無此旗標 → 完全隱藏）
    discoverWhenLocked: Boolean(dbPlan.rules && dbPlan.rules.discoverWhenLocked),
    ruleVersion: Number(dbPlan.rule_version || (campaignDefinition && campaignDefinition.version) || 1),
    publishedAt: dbPlan.published_at || null,
    campaignDefinition
  };
}

function migrateLocalChurchCampaignToStages(plans, logs) {
  const list = Array.isArray(plans) ? plans : [];
  const legacyPlans = list.filter(plan =>
    plan && (plan.planKind === "church_campaign"
      || plan.presetKey === window.CHURCH_CAMPAIGN_PRESET_KEY
      || plan.id === window.CHURCH_CAMPAIGN_ID
      || plan.globalPlanId === window.CHURCH_CAMPAIGN_ID
      || String(plan.name || "").replace(/[–—]/g, "-").trim() === "2026-2029 新生生命聖經速讀計畫")
  );
  if (legacyPlans.length === 0) return { plans: list, logs: Array.isArray(logs) ? logs : [], migrated: false };

  const sourceDefinition = legacyPlans.find(plan => plan.campaignDefinition && Array.isArray(plan.campaignDefinition.stages));
  const masterDefinition = sourceDefinition ? sourceDefinition.campaignDefinition : window.CHURCH_CAMPAIGN;
  const stages = window.createChurchCampaignStageDefinitions(masterDefinition);
  const legacyIdentifiers = new Set(legacyPlans.flatMap(plan => [plan.id, plan.globalPlanId, plan.presetKey, plan.name]).filter(Boolean).map(String));
  const retainedPlans = list.filter(plan => !legacyPlans.includes(plan));
  const existingStageKeys = new Set(retainedPlans.flatMap(plan => [plan.id, plan.globalPlanId, plan.presetKey]).filter(Boolean).map(String));
  const scheduleSource = legacyPlans[0] || {};

  stages.forEach(stage => {
    if ([stage.id, stage.presetKey].some(key => existingStageKeys.has(String(key)))) return;
    const stagePlan = generatePlanObject(stage.name, stage.startDate, stage.endDate, stage.books, stage.presetKey, true, {
      readingDaysPerWeek: scheduleSource.readingDaysPerWeek || scheduleSource.reading_days_per_week,
      restWeekdays: scheduleSource.restWeekdays || scheduleSource.rest_weekdays
    });
    stagePlan.id = stage.id;
    stagePlan.globalPlanId = stage.id;
    stagePlan.presetKey = stage.presetKey;
    retainedPlans.push(stagePlan);
  });

  const migratedLogs = (Array.isArray(logs) ? logs : []).map(log => {
    const belongsToLegacy = [log.plan_id, log.presetKey].filter(Boolean).map(String).some(value => legacyIdentifiers.has(value));
    if (!belongsToLegacy) return log;
    const stage = stages.find(item => item.books.includes(log.book));
    return stage ? { ...log, plan_id: stage.id, presetKey: stage.presetKey } : log;
  });

  return { plans: retainedPlans, logs: migratedLogs, migrated: true };
}


const db = {
  _mergedUsersCache: {},
  _mergedUsersPromise: {},
  _adminUserDirectoryCache: null,
  _adminUserDirectoryPromise: null,
  _adminUserDirectoryGeneration: 0,
  _orgStructurePromise: null,
  _orgStructurePromiseKey: "",
  _orgStructureSnapshotKey: "",
  _orgStructureRequestId: 0,

  // 保持登入並允許離線閱讀已不是可關閉的使用者偏好——是系統設計，一律套用。
  // 身分快照、資料層 client 用來認人的鍵：舊版是 Logto sub，新登入（#738）是 profile id。
  _identitySubject() {
    if (typeof auth === "undefined") return null;
    if (typeof auth.getIdentitySubject === "function") return auth.getIdentitySubject();
    return typeof auth.getLogtoSubject === "function" ? auth.getLogtoSubject() : null;
  },

  // 快照記住是哪個 Logto 帳號（#417），見 js/data/offline-identity.mjs。
  storeOfflineIdentity(profile = null) {
    const sourceProfile = profile || (() => {
      try { return JSON.parse(localStorage.getItem("nlc_supabase_profile") || "null"); } catch { return null; }
    })();
    const identity = buildOfflineIdentity({
      profile: sourceProfile,
      lockedFields: (() => {
        try { return JSON.parse(localStorage.getItem("nlc_profile_locked_fields") || "[]"); } catch { return []; }
      })(),
      logtoSub: this._identitySubject()
    });
    if (!identity) return;
    localStorage.setItem(OFFLINE_IDENTITY_KEY, JSON.stringify(identity));
  },

  // 目前可以用的身分快照：手機上有 token 時必須是同一個 Logto 帳號（#417）。
  _readUsableOfflineIdentity() {
    const hasTokens = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
    const currentSub = hasTokens ? this._identitySubject() : null;
    return resolveUsableOfflineIdentity(
      parseOfflineIdentity(localStorage.getItem(OFFLINE_IDENTITY_KEY)),
      { hasTokens, currentSub }
    );
  },

  // Distinguishes "the network genuinely could not be reached" from any other
  // failure (rejected/expired session, malformed response, server-side error).
  // Only the former justifies falling back to the cached offline snapshot —
  // everything else has a real answer (login gate, retry, error banner) and
  // must not be silently disguised as "offline reading mode".
  isNetworkUnreachableError(err) {
    if (!err) return false;
    // auth.getValidAccessToken() sets this specifically when Logto's token
    // endpoint could not be reached at all (see auth.js refreshTokens()) —
    // as opposed to a reachable endpoint that rejected the refresh token.
    if (err.code === "OFFLINE_AUTH_UNAVAILABLE") return true;
    // A bare fetch() throws TypeError when the request never reaches a
    // server (DNS failure, no connection, blocked preflight) — unlike an
    // HTTP error response (401/409/500/…), which proves the network path
    // works and the failure is coming from the server itself.
    if (err instanceof TypeError) return true;
    // A reachable server answering with a 5xx (site under maintenance,
    // deploy in progress, Supabase/Edge Function outage) leaves the caller
    // in the same position as a dead connection: there is no real answer
    // about this account right now. Treat it the same way — fall back to
    // the cached identity instead of blocking on/showing the login gate.
    // Deliberately excludes 401/403/409/etc: those ARE a real, reachable
    // answer about this specific token/account and must still gate normally.
    if (typeof err.status === "number" && err.status >= 500 && err.status < 600) return true;
    return false;
  },

  // Locks every tab except the Bible reader while state.offlineMode is true —
  // offline data is only ever the small cached snapshot, so plans/stats/admin
  // views would otherwise show confusingly empty or stale content. Only the
  // reader is safe to leave open, since it already serves whatever chapters
  // were actually downloaded for offline use.
  setOfflineNavLock(locked) {
    document.body.classList.toggle("offline-mode", !!locked);
    document.querySelectorAll(".mobile-nav-btn, .tab-btn").forEach(btn => {
      const isReaderTab = btn.getAttribute("data-target") === "reader-view";
      if (locked && !isReaderTab) {
        btn.setAttribute("aria-disabled", "true");
      } else {
        btn.removeAttribute("aria-disabled");
      }
    });
    if (locked) {
      const syncedAtEl = document.getElementById("offline-mode-banner-synced-at");
      if (syncedAtEl) {
        syncedAtEl.textContent = formatOfflineSnapshotSyncedAt(localStorage.getItem("offline_snapshot_synced_at"));
      }
    }
  },

  // Shared by tryRestoreOfflineSession() (genuinely offline) and the
  // optimistic-boot path in init() (online, but the 10-min edge-session
  // cache already expired and we'd rather not block first paint on a
  // network round trip that measured 3.5-5.2s in production). Same
  // "trust a recently-verified local identity" logic either way — only
  // the offline-specific chrome/lock differs.
  applyCachedIdentitySnapshot({ markAsOffline }) {
    const identity = this._readUsableOfflineIdentity();
    if (!identity) return false;

    if (markAsOffline) state.offlineMode = true;
    this.useNlcDataClient(identity.profile.id);
    this.applyNlcProfile(identity.profile, identity.lockedFields || []);
    if (markAsOffline) {
      document.documentElement.dataset.appConnection = "offline-reader";
      const statusBadge = document.getElementById("connection-status");
      if (statusBadge) {
        statusBadge.className = "status-badge offline";
        const label = statusBadge.querySelector(".status-text");
        if (label) label.textContent = "離線閱讀";
      }
    }
    this.updateAuthUI({ user: { id: identity.profile.id, offline: markAsOffline } });
    this.refreshRoleDependentUI();
    if (markAsOffline) this.setOfflineNavLock(true);
    return true;
  },

  tryRestoreOfflineSession() {
    return this.applyCachedIdentitySnapshot({ markAsOffline: true });
  },

  loadOfflineSnapshot() {
    const identity = this._readUsableOfflineIdentity();
    if (identity?.profile) this.applyNlcProfile(identity.profile, identity.lockedFields || []);
    try {
      const plans = JSON.parse(localStorage.getItem("active_reading_plans") || "[]");
      const logs = JSON.parse(localStorage.getItem("reading_logs") || "[]");
      const { digest, scope } = this.restoreReadingLogOfflineSnapshot();
      state.activePlans = Array.isArray(plans) ? plans : [];
      state.readingLogs = Array.isArray(logs) ? logs : [];
      state.readingLogScope = scope;
      state.readingLogDigest = digest;
      state.activePlan = selectMostRecentActivePlan(state.activePlans);
      if (typeof calculateAllPlansProgress === "function") calculateAllPlansProgress();
      this["calculateStreak"]();
    } catch (error) {
      console.warn("Offline reading snapshot could not be restored", error);
      state.activePlans = [];
      state.readingLogs = [];
      state.readingLogScope = null;
      state.readingLogDigest = null;
      state.activePlan = null;
    }
    return true;
  },

  // Initialize Supabase Connection
  async init() {
    const urlParams = new URLSearchParams(window.location.search);
    const returnedWithAuthError = urlParams.has("auth_error");
    const hostname = window.location.hostname;
    const isLocalhost = hostname === 'localhost' ||
                        hostname === '127.0.0.1' ||
                        hostname === '::1' ||
                        hostname.startsWith('192.168.') ||
                        hostname.startsWith('10.') ||
                        hostname.startsWith('172.') ||
                        hostname.endsWith('.local');
    const sbUrl = typeof SUPABASE_CONFIG !== 'undefined' && SUPABASE_CONFIG.url ? SUPABASE_CONFIG.url.trim() : "";
    const sbKey = typeof SUPABASE_CONFIG !== 'undefined' && SUPABASE_CONFIG.anonKey ? SUPABASE_CONFIG.anonKey.trim() : "";
    const statusBadge = document.getElementById("connection-status");
    const authSection = document.getElementById("sb-auth-section");
    const placeholder = document.getElementById("sb-disconnected-placeholder");
    const allowGoogleLogin = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1" || window.location.hostname === "::1";
    const btnGoogleGateEarly = document.getElementById("btn-gate-google-login");
    if (btnGoogleGateEarly) {
      btnGoogleGateEarly.style.display = allowGoogleLogin ? "inline-flex" : "none";
      btnGoogleGateEarly.disabled = !allowGoogleLogin;
      btnGoogleGateEarly.addEventListener("click", async (e) => {
        e.preventDefault();
        if (state.supabase) {
          loader.show("引導至 Google 登入中...");
          try {
            const { error } = await state.supabase.auth.signInWithOAuth({
              provider: 'google',
              options: {
                redirectTo: window.location.origin
              }
            });
            if (error) throw error;
          } catch (err) {
            alert(`Google 登入失敗: ${err.message || err}`);
            loader.hide();
          }
        } else {
          alert("Supabase 尚未初始化！");
        }
      });
    }



    // ── NLC SSO button wiring (always, even before Supabase) ──
    const btnNlcGate = document.getElementById("btn-gate-nlc-login");
    if (btnNlcGate) {
      btnNlcGate.addEventListener("click", (e) => {
        e.preventDefault();
        const mode = btnNlcGate.dataset.loginGateMode || "sso";
        if (mode === "offline") {
          window.location.reload();
          return;
        }
        // #738 新登入：會員狀態是伺服器在登入時（之後每 24 小時）向會員中心查的，nlc-session 用短效票
        // 問不到會員中心。剛註冊好要重新確認＝悄悄再登入一次（Logto 直接放行），伺服器會重查。
        const appSession = typeof auth !== "undefined" && typeof auth.isAppSessionActive === "function" && auth.isAppSessionActive();
        if (appSession && btnNlcGate.dataset.loginGateReason === "member_not_registered") {
          if (mode === "retry-sync") {
            btnNlcGate.disabled = true;
            auth.startInteractiveLogin({ intent: "login", returnTo: BIBLE_HUB_CONTINUE_RETURN_TO });
            return;
          }
          if (mode === "hub-continue") {
            launchMemberHubContinue(auth);
            return;
          }
        }
        if (mode === "hub-continue") {
          // 「沒註冊」：送去會員中心前先強制確認一次，已經註冊好了就直接進 App（#650）。
          if (btnNlcGate.dataset.loginGateReason === "member_not_registered") {
            btnNlcGate.disabled = true;
            this.syncNlcSessionWithSupabase(true)
              .catch((err) => {
                console.warn("[LoginOnboardingGate] Pre-hub sync failed:", err);
              })
              .then(() => {
                btnNlcGate.disabled = false;
                const block = getUserOnboardingBlock(state.currentUser);
                if (block?.reason === "member_not_registered") {
                  launchMemberHubContinue(typeof auth !== "undefined" ? auth : null);
                } else {
                  this.applyLoginOnboardingGate();
                }
              });
            return;
          }
          launchMemberHubContinue(typeof auth !== "undefined" ? auth : null);
          return;
        }
        if (mode === "retry-sync") {
          this.syncNlcSessionWithSupabase(true)
            .catch((err) => {
              console.warn("[LoginOnboardingGate] Retry sync failed:", err);
            })
            .then(() => this.applyLoginOnboardingGate());
          return;
        }
        if (typeof authLaunch !== "undefined" && typeof authLaunch.startInteractiveAuth === "function") {
          authLaunch.startInteractiveAuth({ intent: "login", returnTo: "/" });
        } else if (typeof auth !== "undefined") {
          auth.login();
        } else {
          alert("NLC SSO 模組尚未載入，請重新整理頁面。");
        }
      });
    }
    // #645：缺姓名／會籍畫面上的「以前登入過？改用原本的方式登入」
    const switchAccountLink = document.querySelector("#login-gate [data-login-switch-account]");
    if (switchAccountLink) {
      switchAccountLink.addEventListener("click", (e) => {
        e.preventDefault();
        switchAccountLink.disabled = true;
        if (typeof auth !== "undefined" && typeof auth.logoutToSwitchAccount === "function") auth.logoutToSwitchAccount();
        else if (typeof auth !== "undefined") auth.logout();
      });
    }
    this.bindLoginGateHubReturnSync();



    if (sbUrl && sbKey) {
      try {
        // Initialize Supabase SDK
        state.supabaseConfig = { url: sbUrl, anonKey: sbKey, allowGoogleLogin };
        state.supabase = this.createSupabaseClient();
        state.isSupabaseMode = true;

        // Update Status Badge
        statusBadge.className = "status-badge online";
        statusBadge.querySelector(".status-text").textContent = "線上模式";
        if (placeholder) placeholder.classList.add("hidden");

        const hasOAuthCallback = urlParams.has("code") || urlParams.has("state") || urlParams.has("error") || urlParams.has("error_description");
        // 上次按了找回計畫卻沒有回來（#664）：這次的登入流程不留到下一步。
        if (!hasOAuthCallback) abandonPlanRecovery();

        if (navigator.onLine === false && this.tryRestoreOfflineSession()) {
          return true;
        }

        // #738 新登入：這台裝置還沒在用（沒有 app session 標記）就先問伺服器一次——
        // 進 App 用短效票、會員中心擋下的卡、悄悄升級，或退回下面原本的流程。
        // 已經在用的直接往下走：跟舊版一樣先開畫面再同步，資料請求自己會拿票。
        // 放在「從瀏覽器接續登入」之前：接續時就知道該走新登入還是舊登入。
        // 剛從舊版 Logto 登入回來（有 code／state）不問：讓下面的 handleCallback 收尾。
        // 已經在用的裝置：會員狀態的重查在開機完成後背景做（app.js 呼叫 refreshAppSessionState）。
        if (!hasOAuthCallback && typeof auth !== "undefined" && typeof auth.isAppSessionActive === "function") {
          if (!auth.isAppSessionActive()) {
            const appBoot = await this._bootAppSession();
            if (appBoot !== undefined) return appBoot;
          } else {
            // 網址上的 /?auth_error=… 不留著（重新整理不會再看到）
            this._consumeAuthError();
          }
        }

        if (!hasOAuthCallback && typeof authLaunch !== "undefined" && typeof authLaunch.maybeResumeInteractiveAuthFromBridge === "function") {
          const resumed = await authLaunch.maybeResumeInteractiveAuthFromBridge();
          if (resumed) {
            return false;
          }
        }

        // 快速啟動聖經不再走這裡：開著時 index.html 一開頭就轉到獨立讀經頁 /read（#416）。

        // ── OIDC Callback: Handle Logto redirect ──
        if (typeof auth !== "undefined") {
          window.__bootMark?.("auth-handle-callback-start");
          const callbackHandled = await auth.handleCallback();
          window.__bootMark?.("auth-handle-callback-done");
          if (callbackHandled) {
            console.log("Logto OIDC callback handled successfully.");
          }
          // 找回計畫（#664）：顯示確認畫面，不等會友回答，開機照原本的登入狀態走下去，
          // 否則開機保底會在 20 秒後蓋上來。確認並找回後會重新載入。不會丟例外。
          void finishPlanRecoveryAfterCallback();

          // Sync Logto login through the Edge Function so Supabase RLS can resolve profiles.
          if (auth.isLoggedIn()) {
            if (navigator.onLine === false && this.tryRestoreOfflineSession()) {
              return true;
            }

            // Optimistic boot: the 10-min edge-session cache below already
            // expired (so the sync would have to pay the full, measured
            // 3.5-5.2s nlc-session round trip), but we still have a
            // recently-verified (<=30 day) local identity. Show the app
            // immediately with that cached identity instead of blocking
            // first paint on the network call; the real sync still runs,
            // just in the background — see startBackgroundSessionReconciliation().
            const cachedExpiresAt = Number(localStorage.getItem("nlc_edge_session_expires_at") || "0");
            const edgeCacheFresh = cachedExpiresAt > Date.now() + 60000;
            if (!edgeCacheFresh && this.applyCachedIdentitySnapshot({ markAsOffline: false })) {
              window.__bootMark?.("optimistic-shell-shown");
              state.optimisticBootPending = true;
              this.startBackgroundSessionReconciliation();
              return true;
            }

            // 從會員中心回來（?resume=plan）：會友可能剛在那邊註冊好，不能用 10 分鐘暫存（#650）。
            const returnedFromHub = consumeBibleHubResume(window.location.search);
            let sessionSync = null;
            window.__bootMark?.("nlc-session-sync-start");
            try {
              // force=false: trust the 10-minute edge-session cache when
              // fresh instead of always re-hitting nlc-session, whose own
              // round trip measured 3.5-5.2s in production (mostly Member
              // Hub / Platform org calls this app can't speed up).
              sessionSync = await this.syncNlcSessionWithSupabase(returnedFromHub);
            } catch (syncErr) {
              console.warn("⚠️ NLC session sync warning:", syncErr);
              // Only a genuine connectivity failure falls back to the cached
              // offline snapshot. A rejected/expired session (auth.js already
              // cleared the stored tokens in that case) or a server-side
              // error must fall through to the real login gate below instead
              // of being silently disguised as "offline reading mode".
              if (this.isNetworkUnreachableError(syncErr) && this.tryRestoreOfflineSession()) return true;
            }
            window.__bootMark?.("nlc-session-sync-done");
            const block = getUserOnboardingBlock(state.currentUser);
            const hasValidTokens = auth.isLoggedIn();
            const copy = getLoginGateCopy(block, { hasTokens: hasValidTokens, returnedFromHub });
            const loginGate = document.getElementById("login-gate");
            const appLayout = document.querySelector(".app-layout");
            const titleEl = loginGate && loginGate.querySelector(".login-title");
            const subtitleEl = document.getElementById("login-gate-subtitle");
            const buttonEl = document.getElementById("btn-gate-nlc-login");
            if (copy.enterApp) {
              const userId = state.currentProfileId || (typeof auth.getLogtoSubject === "function" ? auth.getLogtoSubject() : null);
              this.updateAuthUI({ user: { id: userId || "authenticated-user" } });
              this.refreshRoleDependentUI();
              return Boolean(userId || (sessionSync && sessionSync.edge_session));
            }
            applyLoginGateView({
              block,
              hasTokens: hasValidTokens,
              loginGate,
              appLayout,
              titleEl,
              subtitleEl,
              buttonEl,
              refreshActionsEl: document.getElementById("login-gate-refresh-actions"),
              returnedFromHub
            });
            if (buttonEl) buttonEl.dataset.loginGateMode = copy.mode;
            return false;
          }
        }

        // #645：token 已失效（被拒時清掉了）但這台裝置登入過 → 直接轉 SSO，不先顯示登入卡；
        // 上次確認身分超過 14 天就先顯示登入卡（#677，見 login-auto-redirect.mjs）。
        // 剛從 Logto 回來（取消或失敗）不轉，免得又被送回去。
        if (!hasOAuthCallback && !returnedWithAuthError && typeof auth !== "undefined" && !auth.isLoggedIn() && this.autoRedirectToSso()) {
          return false;
        }

        // Fallback: Standard Supabase email/Google session
        // supabase-js 的 getSession() 內部也搶 navigator.locks，卡住時這裡會一直等＝白屏。
        // 等太久就當作沒有 session，直接顯示登入卡（#415）。
        const { data: { session } } = await withSoftTimeout(
          state.supabase.auth.getSession(),
          BOOT_FETCH_TIMEOUT_MS,
          { data: { session: null } }
        );
        this.updateAuthUI(session);

        // Setup session listener
        state.supabase.auth.onAuthStateChange(async (event, session) => {
          try {
            console.log("Auth state changed:", event, !!session);
            this.updateAuthUI(session);
            await this.loadUserData();
            if (typeof updateAdminNavVisibility === 'function') updateAdminNavVisibility();

            if (appRouter.currentTab === "dashboard-view") {
              if (typeof updateDashboardView === 'function') updateDashboardView();
            } else if (appRouter.currentTab === "plan-view") {
              if (typeof window.renderPlanView === 'function') window.renderPlanView();
            } else if (appRouter.currentTab === "profile-view") {
              if (typeof renderProfileView === 'function') renderProfileView();
            }
          } catch (err) {
            console.error("Error in onAuthStateChange callback:", err);
          }
        });
        return false;
      } catch (e) {
        console.error("Supabase connection failed:", e);
        // Same rule as above: only fall back to offline mode when the network
        // itself is actually unreachable, not for a server-side/config error.
        if (this.isNetworkUnreachableError(e) && this.tryRestoreOfflineSession()) return true;
        const message = SESSION_EXPIRED_MESSAGE + "\uFF08" + (e.message || e) + "\uFF09";
        this.showConnectionError(message);
        return false;
      }
    } else {
      console.error("Supabase config is missing or invalid!");
      this.showConnectionError();
      return false;
    }
  },

  createSupabaseClient(externalJwt = null) {
    const cfg = state.supabaseConfig || {};
    const options = {
      auth: {
        detectSessionInUrl: !!cfg.allowGoogleLogin,
        persistSession: !!cfg.allowGoogleLogin,
        autoRefreshToken: !!cfg.allowGoogleLogin
      }
    };

    if (externalJwt) {
      options.accessToken = async () => externalJwt;
      options.global = {
        headers: {
          Authorization: "Bearer " + externalJwt
        }
      };
      options.auth.persistSession = false;
      options.auth.autoRefreshToken = false;
      options.auth.detectSessionInUrl = false;
      options.auth.storageKey = "nlc-external-supabase-session";
    }

    return supabase.createClient(cfg.url, cfg.anonKey, options);
  },

  createNlcDataClient() {
    const cfg = state.supabaseConfig || {};
    const callEdge = async (request) => {
      if (typeof auth === "undefined") throw new Error("NLC auth client is missing.");
      // 讀取（select／batch）才加逾時：寫入被中斷時伺服器可能已經寫好，重送會變成重複資料（#415）。
      const isReadRequest = !request.action || request.action === "select" || request.action === "batch";
      const send = async (forceRefresh = false) => {
        const accessToken = await auth.getValidAccessToken(forceRefresh);
        const startedAt = performance.now();
        const url = cfg.url.replace(/\/+$/, "") + "/functions/v1/nlc-data";
        const init = {
          method: "POST",
          headers: {
            apikey: cfg.anonKey,
            Authorization: "Bearer " + accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(request)
        };
        const response = await fetchNlcTracked(url, init, request, isReadRequest
          ? (input, options) => fetchWithTimeout(input, options, DATA_READ_TIMEOUT_MS)
          : (input, options) => fetch(input, options));
        const headersAt = performance.now();
        const payload = await response.json().catch(() => ({}));
        const completedAt = performance.now();
        const metricLabel = request.action === "batch"
          ? `batch:${Array.isArray(request.queries) ? request.queries.length : "?"}`
          : `${request.action || "select"}:${request.table || request.function || "unknown"}`;
        networkMetrics.record({
          name: metricLabel,
          status: response.status,
          ttfbMs: headersAt - startedAt,
          totalMs: completedAt - startedAt,
          payloadBytes: getResponsePayloadBytes(response)
        });
        return { response, payload };
      };

      let { response, payload } = await send(false);
      // #738：Edge Function 還不收短效票：退回舊路徑，有舊 token 就重送一次
      if (payload?.error === "app_ticket_not_configured" && auth.handleAppTicketUnsupported?.()) {
        ({ response, payload } = await send(false));
      }
      const tokenRejected = response.status === 401
        || payload?.error === "invalid_logto_token"
        || payload?.error === "invalid_token"
        || payload?.message === "invalid_logto_token"
        || payload?.message === "invalid_token"
        || payload?.message?.includes("invalid_token")
        || payload?.message?.includes("Invalid token");
      if (tokenRejected) {
        ({ response, payload } = await send(true));
      }

      // ── 503 / Edge Runtime 暫時中斷：指数退避重試（最多 3 次）──
      const mayRetry = isReadRequest;
      const isServiceDegraded = mayRetry && !tokenRejected && (
        response.status === 503 ||
        payload?.code === "SUPABASE_EDGE_RUNTIME_SERVICE_DEGRADED" ||
        (response.status >= 500 && response.status < 600)
      );

      if (isServiceDegraded) {
        const MAX_RETRIES = 2;
        const RETRY_DELAYS_MS = [400, 1200];
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          const delayMs = RETRY_DELAYS_MS[attempt] ?? 1200;
          await new Promise(resolve => setTimeout(resolve, delayMs));
          try {
            ({ response, payload } = await send(false));
            // 重試成功，離開迴圈
            if (response.ok) break;
            // 如果還是 5xx，繼續重試
            const stillDegraded =
              response.status === 503 ||
              payload?.code === "SUPABASE_EDGE_RUNTIME_SERVICE_DEGRADED" ||
              (response.status >= 500 && response.status < 600);
            if (!stillDegraded) break;
          } catch (_retryErr) {
            // 網路錯誤，繼續等候下一次重試
          }
        }
      }

      if (!response.ok) return { data: null, error: payload };
      if (payload.profile) this.applyNlcProfile(payload.profile, payload.locked_fields || null);
      return {
        data: payload.data,
        error: null,
        profile: payload.profile || null,
        profile_id: payload.profile_id || null,
        project_url: payload.project_url || null,
        locked_fields: payload.locked_fields || null
      };
    };

    // 同一瞬間的讀取（select、首頁的唯讀 RPC）併成一支 batch 送出；相同讀取 3 秒內共用結果（#631）
    const readCoalescer = createReadCoalescer({
      sendOne: callEdge,
      sendBatch: queries => callEdge({ action: "batch", queries })
    });

    class NlcQueryBuilder {
      constructor(table) {
        this.request = { table, action: null, filters: [] };
      }
      select(columns = "*") {
        if (!this.request.action) this.request.action = "select";
        this.request.select = columns;
        return this;
      }
      insert(payload) {
        this.request.action = "insert";
        this.request.payload = payload;
        return this;
      }
      update(payload) {
        this.request.action = "update";
        this.request.payload = payload;
        return this;
      }
      delete() {
        this.request.action = "delete";
        return this;
      }
      upsert(payload, options) {
        this.request.action = "upsert";
        this.request.payload = payload;
        this.request.options = options || null;
        return this;
      }
      eq(column, value) {
        this.request.filters.push({ type: "eq", column, value });
        return this;
      }
      is(column, value) {
        this.request.filters.push({ type: "is", column, value });
        return this;
      }
      in(column, value) {
        this.request.filters.push({ type: "in", column, value });
        return this;
      }
      or(expression) {
        this.request.or = expression;
        return this;
      }
      // Chained .order() calls accumulate, like supabase-js (#351). `orders`
      // carries all of them; `order` keeps the first one for an nlc-data
      // deployed before multi-column support, which reads only `order`.
      order(column, options = {}) {
        const entry = { column, ascending: options.ascending !== false };
        this.request.orders = [...(this.request.orders || []), entry];
        if (!this.request.order) this.request.order = entry;
        return this;
      }
      limit(count) {
        this.request.limit = count;
        return this;
      }
      range(from, to) {
        this.request.range = { from, to };
        return this;
      }
      single() {
        this.request.returning = "single";
        return this;
      }
      maybeSingle() {
        this.request.returning = "maybeSingle";
        return this;
      }
      async execute() {
        if (!this.request.action) this.request.action = "select";
        return readCoalescer.send(this.request);
      }
      then(resolve, reject) {
        return this.execute().then(resolve, reject);
      }
    }

    return {
      async saveProfile(payload) {
        readCoalescer.invalidate();
        try {
          return await callEdge({ action: "save_profile", payload });
        } finally {
          readCoalescer.invalidate();
        }
      },
      // 繞過這個客戶端的寫入（exam-write、send_care_reminder）完成後呼叫
      invalidateReads() {
        readCoalescer.invalidate();
      },
      from(table) {
        return new NlcQueryBuilder(table);
      },
      // Send many read-only .from(...).select() builders as ONE nlc-data POST
      // (one Logto verification, one round trip). Returns an array of
      // { data, error } in the SAME order as `builders` — a drop-in replacement
      // for `await Promise.all([builder1, builder2, ...])`.
      async batchSelect(builders) {
        const list = Array.isArray(builders) ? builders : [];
        const queries = list.map((builder) => {
          const request = builder && builder.request;
          if (!request || !request.table) {
            throw new Error("batchSelect expects NlcQueryBuilder select instances");
          }
          if (request.action && request.action !== "select") {
            throw new Error("batchSelect is read-only");
          }
          return request;
        });
        if (!queries.length) return [];
        const { data, error } = await callEdge({ action: "batch", queries });
        if (Array.isArray(data)) {
          return queries.map((_, index) => {
            const row = data[index] || { error: "batch_result_missing" };
            if (row.error) {
              return { data: null, error: { message: row.error, code: row.code || null } };
            }
            return { data: row.data, error: null };
          });
        }
        // No results array. If the deployed nlc-data doesn't know `action:"batch"`
        // yet it answers with missing_table / unsupported_action — signal the
        // caller to fall back to individual queries (deploy-order safety: the
        // frontend switch can ship before the Edge Function does).
        const code = error && (error.error || error.message || error);
        if (code === "missing_table" || code === "unsupported_action") {
          const unsupported = new Error("nlc_data_batch_unsupported");
          unsupported.batchUnsupported = true;
          throw unsupported;
        }
        // A real batch-level failure (auth rejected, 503 after retries). Surface
        // it on every slot — retrying 5 individual calls would hit the same wall.
        return queries.map(() => ({ data: null, error: error || { message: "batch_failed" } }));
      },
      // 管理分頁的計畫總覽（只有數字）與名單（#564／#570）：範圍由 nlc-data 依登入者決定
      planReport(action, args = {}) {
        if (action !== "plan_summary" && action !== "plan_roster") {
          return Promise.resolve({ data: null, error: { message: "unsupported_action" } });
        }
        return callEdge({ action, args });
      },
      rpc(functionName, args = {}) {
        return {
          execute: () => readCoalescer.send({ action: "rpc", function: functionName, args }),
          then(resolve, reject) {
            return this.execute().then(resolve, reject);
          }
        };
      },
      auth: {
        async getUser() {
          return { data: { user: state.currentProfileId ? { id: state.currentProfileId, oidc: true } : null }, error: null };
        },
        async getSession() {
          return { data: { session: auth && auth.isLoggedIn() ? { user: { id: state.currentProfileId } } : null }, error: null };
        },
        onAuthStateChange() {
          return { data: { subscription: { unsubscribe() {} } } };
        }
      }
    };
  },

  // 同一個人一直用同一個 client（#672）：讀取合併器和 3 秒內共用的結果都在 client 裡，
  // 每次重建就等於沒有合併。只有確定是同一個身分（Logto sub＋profile id 都一樣）、
  // 而且目前用的就是這個 client 才沿用；換人、認不出身分、state.supabase 被換掉都建新的，
  // 共用結果不可能跨帳號。登出一定整頁重載，這裡不用處理。
  _heldNlcClient: null,
  useNlcDataClient(profileId) {
    const subject = this._identitySubject();
    const owner = subject && profileId ? `${subject}|${profileId}` : null;
    const held = this._heldNlcClient;
    if (owner && held && held.owner === owner && state.supabase === held.client) return held.client;
    const client = this.createNlcDataClient();
    this._heldNlcClient = owner ? { owner, client } : null;
    state.supabase = client;
    return client;
  },

  // Collapse `Promise.all([ builder1, builder2, ... ])` of read-only
  // `state.supabase.from(t).select(...)` calls into ONE request when the NLC
  // data-layer shim is active (one Logto verification + one HTTP round trip on
  // the nlc-data Edge Function). On the real Supabase client (localhost dev) it
  // transparently falls back to running the builders individually. Returns an
  // array of `{ data, error }` in the same order as `builders`.
  _batchSelectUnsupported: false,
  async batchSelect(builders) {
    const list = Array.isArray(builders) ? builders : [];
    if (!list.length) return [];
    const client = state.supabase;
    const runIndividually = () => Promise.all(list.map(async (builder) => {
      try {
        return await builder;
      } catch (error) {
        return { data: null, error };
      }
    }));
    // Real Supabase client / demo, or a prior call proved the Edge Function
    // doesn't know `action:"batch"` yet → run each builder on its own.
    if (this._batchSelectUnsupported || !client || typeof client.batchSelect !== "function") {
      return runIndividually();
    }
    try {
      return await client.batchSelect(list);
    } catch (err) {
      if (err && err.batchUnsupported) {
        this._batchSelectUnsupported = true;
        console.warn("[db] nlc-data 尚未支援 batch，改用逐筆查詢（部署 nlc-data 後即生效）。");
        return runIndividually();
      }
      throw err;
    }
  },

  // In-flight read de-duplication: while a call keyed by `key` is still pending,
  // every other call with the same key shares that one promise instead of firing
  // a second identical request. The entry clears as soon as it settles, so a
  // genuinely later refresh (foreground, user action) still re-fetches. Used for
  // the notification-badge reads that get triggered twice on a cold load (the
  // boot badge refresh + a near-simultaneous foreground/notification-centre one).
  _inflightReads: {},
  _dedupRead(key, factory) {
    const existing = this._inflightReads[key];
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(factory)
      .finally(() => {
        if (this._inflightReads[key] === promise) delete this._inflightReads[key];
      });
    this._inflightReads[key] = promise;
    return promise;
  },
  // 剛寫入完要重新讀：不要再共用寫入前就送出的那一次（#768）
  forgetInflightReads() {
    this._inflightReads = {};
  },

  applyNlcProfile(profile, lockedFields = null) {
    if (!profile) return;
    state.currentProfileId = profile.id;
    state.currentUser.id = profile.id;
    state.currentUser.name = (typeof getDisplayName === "function"
      ? getDisplayName(profile)
      : String(profile.name || "").trim()) ||
      (typeof getDisplayName === "function"
        ? getDisplayName(state.currentUser)
        : String(state.currentUser.name || "").trim()) ||
      "";
    // Same reasoning as `name` above: a partial/incomplete sync response
    // (more likely now that resyncs happen automatically and more often —
    // see retryPlanEligibilityQuietly) must never
    // silently blank out org placement the user already had. Only replace
    // it when the fresh payload actually supplies a value.
    state.currentUser.great_region = profile.great_region || state.currentUser.great_region || "";
    state.currentUser.pastoral_zone = profile.pastoral_zone || state.currentUser.pastoral_zone || "";
    state.currentUser.small_group = profile.small_group || state.currentUser.small_group || "";
    // 個人頁顯示用的伺服器原值（#711）：空值也要記，加入計畫／團隊的檢查看的就是這份。
    state.currentUser.server_org = serverOrgFromProfile(profile) || state.currentUser.server_org || null;
    const roleCode = profile.role_definition?.code || (typeof getRoleDefinition === "function" ? getRoleDefinition(profile.role_id)?.code : "") || "";
    state.currentUser.managed_regions = profile.managed_regions || (roleCode === "great_zone_leader" ? (profile.great_region || "") : "") || state.currentUser.managed_regions || "";
    state.currentUser.managed_zones = profile.managed_zones || (roleCode === "zone_leader" ? (profile.pastoral_zone || "") : "") || state.currentUser.managed_zones || "";
    state.currentUser.managed_groups = profile.managed_groups || (roleCode === "group_leader" ? (profile.small_group || "") : "") || state.currentUser.managed_groups || "";
    state.currentUser.role_id = profile.role_id || "10000000-0000-4000-8000-000000000001";
    state.currentUser.role_definition = profile.role_definition || getRoleDefinition(state.currentUser.role_id);
    if (profile.email) state.currentUser.email = profile.email;
    if (profile.phone) state.currentUser.phone = profile.phone;
    if (profile.membership_status) state.membershipStatus = profile.membership_status;
    // 換登入方式提示（#615）用；舊版 nlc-session 沒回這個欄位就保留原值。
    if (profile.created_at) state.currentUser.account_created_at = profile.created_at;
    state.currentUser.member_context_synced_at = profile.member_context_synced_at || "";
    state.currentUser.member_context_sync_attempted_at = profile.member_context_sync_attempted_at || "";
    state.currentUser.member_context_sync_status = profile.member_context_sync_status || "";
    state.currentUser.member_context_sync_error = profile.member_context_sync_error || "";
    state.currentUser.member_context_contract_version = profile.member_context_contract_version || "";
    state.currentUser.member_context_membership_lifecycle_state = profile.member_context_membership_lifecycle_state || "";
    state.currentUser.member_context_placement_state = profile.member_context_placement_state || "";
    state.currentUser.member_context_placement_workflow_state = profile.member_context_placement_workflow_state || "";
    state.currentUser.member_context_has_required_placement = profile.member_context_has_required_placement || "";
    state.currentUser.member_context_required_action = profile.member_context_required_action || "";
    state.currentUser.member_context_required_action_url = profile.member_context_required_action_url || "";
    state.currentUser.member_context_leadership_display_label = profile.member_context_leadership_display_label || "";
    state.currentUser.member_context_leadership_primary_assignment_id = profile.member_context_leadership_primary_assignment_id || "";
    state.currentUser.member_context_leadership_assignments = Array.isArray(profile.member_context_leadership_assignments)
      ? profile.member_context_leadership_assignments
      : [];
    if (profile.avatar_url) state.currentUser.avatar_url = profile.avatar_url;
    if (Array.isArray(lockedFields)) state.profileLockedFields = lockedFields;

    this.refreshRoleDependentUI();
  },

  refreshRoleDependentUI() {
    if (typeof updateAdminNavVisibility === "function") {
      updateAdminNavVisibility();
    }
    if (typeof updateHeaderAvatar === "function") {
      updateHeaderAvatar();
    }
    if (typeof refreshUserAvatars === "function") {
      refreshUserAvatars();
    }
  },

  async syncNlcSessionWithSupabase(force = false) {
    if (typeof auth === "undefined" || !auth.isLoggedIn()) return null;

    const cachedExpiresAt = Number(localStorage.getItem("nlc_edge_session_expires_at") || "0");
    const cachedProfile = localStorage.getItem("nlc_supabase_profile");
    if (!force && cachedExpiresAt > Date.now() + 60000) {
      const profile = cachedProfile ? JSON.parse(cachedProfile) : null;
      this.useNlcDataClient(profile?.id || state.currentProfileId);
      const cachedLockedFields = JSON.parse(localStorage.getItem("nlc_profile_locked_fields") || "[]");
      if (profile) this.applyNlcProfile(profile, cachedLockedFields);
      return { edge_session: true, profile, locked_fields: cachedLockedFields };
    }

    // #398: one nlc-session round trip at a time. A boot with an expired
    // edge cache used to fire two in parallel (background reconciliation's
    // force=true + loadUserData's force=false), each ~3.5s of Member Hub
    // work. Later callers share the in-flight promise; a force=false caller
    // may ride a force=true call (it's at least as fresh), but a force=true
    // caller never rides a force=false one — it starts its own.
    const inFlight = this._nlcSessionSyncInFlight;
    if (inFlight && (inFlight.force || !force)) return inFlight.promise;
    const entry = { force, promise: null };
    entry.promise = this._requestNlcSession().finally(() => {
      if (this._nlcSessionSyncInFlight === entry) this._nlcSessionSyncInFlight = null;
    });
    this._nlcSessionSyncInFlight = entry;
    return entry.promise;
  },

  // The real nlc-session round trip behind syncNlcSessionWithSupabase().
  // Call that instead — it dedupes concurrent callers.
  async _requestNlcSession({ retriedWithLegacy = false } = {}) {
    // `force` here only means "skip the local edge-session cache and hit
    // nlc-session for fresh member_context" — it must NOT also force a
    // Logto token refresh. getValidAccessToken(true) always attempts a
    // refresh even when the current token is still valid, and treats a
    // failed attempt (e.g. a flaky network dropping the refresh call) as a
    // real auth failure, wiping stored tokens. Automated background/quiet
    // retries (member-context staleness, plan-tab refocus) now call this
    // with force=true far more often than the old user-initiated-only
    // retry button did, so that coupling turned transient network hiccups
    // into full silent logouts. Let auth decide on its own whether the
    // token actually needs refreshing.
    const accessToken = await auth.getValidAccessToken(false);
    // #738：用新登入時不送舊的 id_token（舊 token 啟用時已清；萬一還在也可能是另一個帳號）
    const appSessionActive = typeof auth.isAppSessionActive === "function" && auth.isAppSessionActive();
    const idToken = appSessionActive ? null : localStorage.getItem(auth.keys.idToken);
    // 開機保底（index.html）以「多久沒有進展」判斷卡住：拿到 token 算一步，
    // 這樣續期和 nlc-session 各自有完整的逾時時間，不會被加總誤判（#415）。
    window.__bootMark?.("nlc-session-token-ready");

    const cfg = state.supabaseConfig || {};
    const functionUrl = cfg.url.replace(/\/+$/, "") + "/functions/v1/nlc-session";
    // 逾時丟 TypeError：isNetworkUnreachableError() 當成連不上，走離線快照或「重試」，
    // 不會變成「請重新登入」（#415）。
    const response = await fetchWithTimeout(functionUrl, {
      method: "POST",
      headers: {
        apikey: cfg.anonKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        access_token: accessToken,
        id_token: idToken
      })
    }, BOOT_FETCH_TIMEOUT_MS);

    const payload = await response.json().catch(() => ({}));
    // #738：Edge Function 還不收短效票（沒設公鑰）：整個退回舊路徑，有舊 token 就用它重送一次。
    if (payload?.error === "app_ticket_not_configured" && !retriedWithLegacy) {
      if (auth.handleAppTicketUnsupported?.()) return this._requestNlcSession({ retriedWithLegacy: true });
      // 沒有舊 token 可退：當成登入過期，讓會友用舊的登入方式再登入一次
      auth._resetAppAuthState?.();
      auth._signalSessionExpired?.();
      const unsupportedErr = new Error("app_ticket_not_configured");
      unsupportedErr.status = 401;
      throw unsupportedErr;
    }
    if (!response.ok || !payload.edge_session) {
      // Only the status/error code/message — never the raw payload. The
      // nlc-session edge function no longer returns a stack trace, but this
      // must not become a place that re-leaks server internals if that ever
      // changes again.
      console.error("❌ NLC Session Sync Failed:", response.status, payload.error || payload.message || "unknown");
      // Special case: the server detected a known sub but couldn't resolve the profile.
      // This typically means the Logto sub changed between devices or tokens are mismatched.
      // Show a specific error and prompt re-login instead of crashing.
      if (response.status === 409 && payload.error === "profile_resolution_failed") {
        // 文字由前端決定（#648），不沿用伺服器的 payload.message。
        const msg = "找不到你的帳號資料，請再登入一次。還是不行請找教會同工。";
        this.showConnectionError(msg);
        const profileErr = new Error(msg);
        profileErr.status = response.status;
        throw profileErr;
      }
      const syncErr = new Error(payload.message || payload.error || "NLC session sync failed: " + response.status);
      // Tag the HTTP status so isNetworkUnreachableError() can tell "server
      // reachable but erroring (5xx — maintenance, deploy in progress,
      // backend outage)" apart from a real per-account decision (401/403).
      syncErr.status = response.status;
      throw syncErr;
    }


    // #738：第一次用短效票同步成功＝新登入整條路都通了，舊版的 Logto token 可以清掉
    if (payload.session_source === "app_ticket") auth.retireLegacyTokens?.();
    localStorage.removeItem("nlc_supabase_access_token");
    localStorage.removeItem("nlc_supabase_expires_at");
    localStorage.setItem("nlc_edge_session_expires_at", String(Date.now() + 10 * 60 * 1000));
    if (payload.profile) {
      if (payload.membership_status) {
        payload.profile.membership_status = payload.membership_status;
      }
      localStorage.setItem("nlc_supabase_profile", JSON.stringify(payload.profile));
    }
    localStorage.setItem("nlc_profile_locked_fields", JSON.stringify(payload.locked_fields || []));

    this.useNlcDataClient(payload.profile?.id || state.currentProfileId);
    // 剛跟伺服器確認過身分，角色／牧區可能變了：之後的讀取重新抓
    state.supabase.invalidateReads?.();
    state.offlineMode = false;
    document.documentElement.dataset.appConnection = "online";
    // tryRestoreOfflineSession() flips this badge to "離線閱讀" styling; any
    // successful sync (reconnect, manual retry, focus refresh) must flip it
    // back, or the app can be fully back online — correct data, correct
    // permissions — while the badge still visually claims offline.
    const statusBadge = document.getElementById("connection-status");
    if (statusBadge) {
      statusBadge.className = "status-badge online";
      const label = statusBadge.querySelector(".status-text");
      if (label) label.textContent = "線上模式";
    }
    this.applyNlcProfile(payload.profile, payload.locked_fields || []);
    this.storeOfflineIdentity(payload.profile);
    this.setOfflineNavLock(false);
    return payload;
  },

  // Runs after the optimistic boot path in init() has already shown the app
  // with a cached identity. Does the real, force=true nlc-session round trip
  // in the background and reconciles the result:
  //  - confirmed + unchanged  → nothing visible happens
  //  - confirmed + changed    → re-apply the fresh profile (role/org/status)
  //  - transient network fail → leave the optimistic view alone, same
  //    tolerance the offline fallback already has for connectivity blips
  //  - genuinely rejected     → downgrade gracefully via showConnectionError
  //    instead of yanking the user out; nlc-data still re-verifies every
  //    real write server-side regardless of what this shows, so a few
  //    seconds of a stale optimistic view is a display-only risk, not a
  //    security one.
  async startBackgroundSessionReconciliation() {
    if (this._backgroundReconcilePending) return;
    this._backgroundReconcilePending = true;
    let succeeded = false;
    try {
      window.__bootMark?.("background-reconcile-start");
      const sessionSync = await this.syncNlcSessionWithSupabase(true);
      const block = getUserOnboardingBlock(state.currentUser);
      const hasValidTokens = typeof auth !== "undefined" && auth.isLoggedIn();
      const copy = getLoginGateCopy(block, { hasTokens: hasValidTokens });
      if (copy.enterApp) {
        const userId = state.currentProfileId || (typeof auth !== "undefined" && typeof auth.getLogtoSubject === "function" ? auth.getLogtoSubject() : null);
        this.updateAuthUI({ user: { id: userId || "authenticated-user" } });
        this.refreshRoleDependentUI();
        succeeded = Boolean(userId || (sessionSync && sessionSync.edge_session));
      } else if (block?.reason === "member_context_unavailable") {
        // Same caution as applyLoginOnboardingGate()'s retry-once handling:
        // this reason is frequently a transient backend hiccup, not a real
        // denial. Don't yank an already-rendered optimistic view over it.
        console.warn("[BackgroundReconcile] member_context_unavailable after live check — keeping optimistic view.", block);
      } else {
        // 會員中心阻擋狀態（缺姓名、缺會籍…）：跟冷啟動同一套畫面，按鈕帶去會員中心（#645）。
        console.warn("[BackgroundReconcile] Member Hub block after live check:", block);
        this.applyLoginOnboardingGate();
      }
    } catch (syncErr) {
      if (this.isNetworkUnreachableError(syncErr)) {
        console.warn("[BackgroundReconcile] Network unreachable (kept optimistic view):", syncErr);
      } else {
        // Reachable but rejected (invalid/expired token, server-side error)
        // — not a connectivity blip, so the optimistic view is actually
        // wrong. Downgrade gracefully instead of leaving stale state up.
        console.warn("[BackgroundReconcile] Session sync rejected after live check:", syncErr);
        const sessionLost = syncErr?.status === 401
          || (typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && !auth.isLoggedIn());
        if (sessionLost) this.showSessionLostGate();
        else this.showConnectionError();
      }
    } finally {
      window.__bootMark?.("background-reconcile-done");
      this._backgroundReconcilePending = false;
      state.optimisticBootPending = false;
      window.dispatchEvent(new CustomEvent("auth:background-sync-settled", { detail: { success: succeeded } }));
    }
  },

  async getCurrentDbUser() {
    if (typeof auth !== "undefined" && auth.isLoggedIn()) {
      // #398: during optimistic boot the identity was already restored from
      // the recently-verified cached snapshot, and
      // startBackgroundSessionReconciliation() is doing the real sync (and
      // handles role/org changes and real session expiry). Don't make data
      // loading wait ~3.5s for it. This id is not an authorization basis —
      // nlc-data verifies the Logto token on every request.
      if (state.optimisticBootPending && state.currentProfileId) {
        return { id: state.currentProfileId, oidc: true };
      }
      await this.syncNlcSessionWithSupabase();
      if (state.currentProfileId) return { id: state.currentProfileId, oidc: true };
    }

    const { data: { user } } = await state.supabase.auth.getUser();
    return user;
  },

  // token \u5931\u6548\uff08\u88ab Logto \u62d2\u7d55\u3001nlc-session 401\uff09\uff1a\u767b\u5165\u904e\u7684\u4eba\u76f4\u63a5\u8f49 SSO\uff0c5 \u5206\u9418\u5167\u7b2c\u4e8c\u6b21\u624d\u986f\u793a\u767b\u5165\u5361\uff08#645\uff09\u3002
  showSessionLostGate(message = SESSION_EXPIRED_MESSAGE) {
    if (this.autoRedirectToSso()) return;
    this.showConnectionError(message);
  },

  autoRedirectToSso() {
    return maybeAutoRedirectToSso({ beforeLaunch: () => this.showSignInGate() });
  },

  // #738：還沒在用新登入的裝置開機時問一次伺服器（判斷見 js/auth/boot-state.mjs）。
  // 回傳 true／false＝init() 的結果；undefined＝繼續原本的流程（舊路徑或已啟用的新 session）。
  async _bootAppSession() {
    if (typeof auth.getAppTicketClient !== "function") return undefined;
    window.__bootMark?.("app-session-check-start");
    const online = navigator.onLine !== false;
    // /api/auth/callback 失敗會導回 /?auth_error=<代碼>：每一種結果都要把它從網址拿掉，
    // 並記在悄悄升級的退避標記上（同一個錯誤不會每次開機都再導一次）。
    const authError = this._consumeAuthError();
    if (authError) {
      try { localStorage.removeItem(LOGIN_FLOW_STARTED_AT_KEY); } catch (_) {}
      try { sessionStorage.removeItem(LOGIN_FLOW_STARTED_AT_KEY); } catch (_) {}
      recordSilentUpgradeError(localStorage, authError);
    }
    // 上次登出時伺服器沒撤銷成功：先補送；還是不成功就不信伺服器的 signed_in（不自己登回去）
    let pendingLogout = hasPendingLogout(localStorage);
    if (pendingLogout && online && await postAuthLogout()) {
      clearPendingLogout(localStorage);
      pendingLogout = false;
    }
    let decision;
    try {
      decision = await resolveBootAction({
        online,
        fetchImpl: (...args) => fetch(...args),
        ticketClient: auth.getAppTicketClient(),
        auth,
        localStorage,
        sessionStorage,
        location: window.location,
        navigate: (url) => this._navigateForAuth(url),
        pendingLogout,
        wasOnAppSession: this._offlineIdentityIsAppSession()
      });
    } catch (err) {
      console.warn("[auth] app session check failed; using the existing sign-in path", err);
      return undefined;
    }
    window.__bootMark?.("app-session-check-done");
    if (decision.loginAvailable) auth.setAppLoginAvailable(true);

    // 剛才的新登入被伺服器以「帳號停用」擋下：顯示無法使用，不是登入卡（進得去的話就照常進）
    if (authError === "account_inactive"
      && decision.action !== BOOT_ACTIONS.ENTER_APP && decision.action !== BOOT_ACTIONS.SILENT_UPGRADE) {
      this._showBootBlockCard({ reason: "inactive_membership" });
      return false;
    }
    if (authError && decision.action !== BOOT_ACTIONS.ENTER_APP && decision.action !== BOOT_ACTIONS.SILENT_UPGRADE) {
      setPageLoginError(authError);
    }

    switch (decision.action) {
      case BOOT_ACTIONS.SILENT_UPGRADE:
        // 已經整頁導去 /api/auth/login；畫面維持開機狀態
        return false;
      case BOOT_ACTIONS.ENTER_APP:
        auth.activateAppSession({ profileId: decision.profileId });
        this._markAppSessionChecked();
        return undefined;
      case BOOT_ACTIONS.REGISTRATION_CARD:
      case BOOT_ACTIONS.INACTIVE_CARD:
        if (decision.useAppSession) auth.activateAppSession({ profileId: decision.profileId });
        this._showBootBlockCard(decision.block);
        return false;
      case BOOT_ACTIONS.OFFLINE:
        // 連不上又沒有任何登入憑證：有身分快照就離線讀，沒有就說暫時連不上（不叫登入）
        if (this.tryRestoreOfflineSession()) return true;
        this._showBootOfflineCard();
        return false;
      default:
        // LOGIN_CARD／LEGACY：原本的流程（沒有 token 會顯示登入卡；登入按鈕依 loginAvailable 走新或舊登入）
        return undefined;
    }
  },

  _navigateForAuth(url) {
    window.location.assign(url);
  },

  // 身分快照是新登入時存的（profile:<id>）：這台裝置用過新登入，開機連不上時離線讀，不走舊路徑。
  _offlineIdentityIsAppSession() {
    try {
      const snapshot = JSON.parse(localStorage.getItem(OFFLINE_IDENTITY_KEY) || "null");
      return typeof snapshot?.logtoSub === "string" && snapshot.logtoSub.startsWith("profile:");
    } catch (_) {
      return false;
    }
  },

  _markAppSessionChecked(now = Date.now()) {
    try { localStorage.setItem(APP_SESSION_CHECKED_KEY, String(now)); } catch (_) {}
  },

  // #738：用新登入的裝置，開機時只看標記就進 App，會員狀態要另外跟伺服器確認：
  // GET /api/auth/session 會在快照超過 24 小時時重查會員中心（停用、還沒註冊、伺服器 session 被撤銷）。
  // 開機完成後和回前景時呼叫（app.js），最多每 APP_SESSION_RECHECK_MS 問一次；連不上就下次再問。
  refreshAppSessionState({ force = false, now = Date.now() } = {}) {
    if (typeof auth === "undefined" || typeof auth.isAppSessionActive !== "function" || !auth.isAppSessionActive()) {
      return Promise.resolve(null);
    }
    if (navigator.onLine === false) return Promise.resolve(null);
    if (!force) {
      let last = 0;
      try { last = Number(localStorage.getItem(APP_SESSION_CHECKED_KEY) || 0); } catch (_) {}
      // 時間在未來（裝置時鐘被調過）不算
      if (last && last <= now && now - last < APP_SESSION_RECHECK_MS) return Promise.resolve(null);
    }
    if (this._appSessionRefreshInFlight) return this._appSessionRefreshInFlight;
    this._appSessionRefreshInFlight = (async () => {
      const session = await fetchAuthSession({ fetchImpl: (...args) => fetch(...args) });
      // 連不上、伺服器故障：不能當成登出，下次再問
      if (!session.ok) return session;
      // 等回應的時候登出了
      if (!auth.isAppSessionActive()) return session;
      this._markAppSessionChecked();
      if (session.state === "signed_out") {
        // 伺服器的 session 沒了（到期、被撤銷）：跟拿票拿到 401 一樣，請會友重新登入（走新登入）
        auth.deactivateAppSession();
        auth.setAppLoginAvailable?.(true);
        auth._resetAppAuthState?.();
        auth._signalSessionExpired?.();
      } else if (session.state === "needs_registration" || session.state === "inactive") {
        this._showBootBlockCard(session.block
          || { reason: session.state === "inactive" ? "inactive_membership" : "member_not_registered" });
      }
      return session;
    })().catch((err) => {
      console.warn("[auth] app session recheck failed", err);
      return null;
    }).finally(() => {
      this._appSessionRefreshInFlight = null;
    });
    return this._appSessionRefreshInFlight;
  },

  // /api/auth/callback 失敗時導回 /?auth_error=<代碼>：讀一次就從網址拿掉，重新整理不會再看到。
  _consumeAuthError() {
    try {
      const url = new URL(window.location.href);
      const code = url.searchParams.get("auth_error");
      if (!code) return "";
      url.searchParams.delete("auth_error");
      window.history.replaceState(window.history.state, document.title, `${url.pathname}${url.search}${url.hash}`);
      return code;
    } catch (_) {
      return "";
    }
  },

  // 伺服器說「還沒註冊」或「目前無法使用」：沿用現有的卡（getLoginGateCopy，文字同 APP_COPY.authStates）。
  _showBootBlockCard(block) {
    const loginGate = document.getElementById("login-gate");
    const buttonEl = document.getElementById("btn-gate-nlc-login");
    const copy = applyLoginGateView({
      block: block || { reason: "member_not_registered" },
      hasTokens: true,
      loginGate,
      appLayout: document.querySelector(".app-layout"),
      titleEl: loginGate && loginGate.querySelector(".login-title"),
      subtitleEl: document.getElementById("login-gate-subtitle"),
      buttonEl,
      refreshActionsEl: document.getElementById("login-gate-refresh-actions"),
      returnedFromHub: consumeBibleHubResume(window.location.search)
    });
    if (buttonEl) buttonEl.dataset.loginGateMode = copy.mode;
  },

  // 開機連不上、也沒有身分快照：說明暫時連不上，按鈕重新整理（getBootCardCopy 的離線卡）。
  _showBootOfflineCard() {
    const loginGate = document.getElementById("login-gate");
    const appLayout = document.querySelector(".app-layout");
    const card = getBootCardCopy(BOOT_ACTIONS.OFFLINE);
    if (!loginGate || !card) return;
    applyLoginGateView({
      block: null,
      hasTokens: false,
      loginGate,
      appLayout,
      titleEl: loginGate.querySelector(".login-title"),
      subtitleEl: document.getElementById("login-gate-subtitle"),
      buttonEl: document.getElementById("btn-gate-nlc-login"),
      refreshActionsEl: document.getElementById("login-gate-refresh-actions")
    });
    const titleEl = loginGate.querySelector(".login-title");
    const subtitleEl = document.getElementById("login-gate-subtitle");
    const buttonEl = document.getElementById("btn-gate-nlc-login");
    if (titleEl) titleEl.textContent = card.title;
    if (subtitleEl) subtitleEl.textContent = card.subtitle;
    if (buttonEl) {
      buttonEl.textContent = card.button;
      buttonEl.dataset.loginGateMode = card.mode;
      buttonEl.dataset.loginGateReason = "";
    }
    // 這張不是登入：不提醒上次的登入方式、不顯示換帳號
    loginGate.querySelectorAll("[data-login-method-hint], [data-login-retry-hint], [data-login-switch-account], [data-login-standalone-hint]")
      .forEach((el) => el.classList.add("hidden"));
  },

  // 一般登入畫面（歡迎詞＋登入按鈕），跟第一次來的人看到的一樣。
  showSignInGate() {
    const loginGate = document.getElementById("login-gate");
    applyLoginGateView({
      block: null,
      hasTokens: false,
      loginGate,
      appLayout: document.querySelector(".app-layout"),
      titleEl: loginGate && loginGate.querySelector(".login-title"),
      subtitleEl: document.getElementById("login-gate-subtitle"),
      buttonEl: document.getElementById("btn-gate-nlc-login"),
      refreshActionsEl: document.getElementById("login-gate-refresh-actions")
    });
    window.__bootMark?.("login-gate-shown");
  },

  showConnectionError(message = SESSION_EXPIRED_MESSAGE) {
    state.isSupabaseMode = true;

    const btnNlcGate = document.getElementById("btn-gate-nlc-login");
    if (btnNlcGate) {
      btnNlcGate.disabled = false;
      btnNlcGate.style.opacity = "1";
      btnNlcGate.style.cursor = "pointer";
      btnNlcGate.textContent = "\u91cd\u65b0\u767b\u5165";
      // \u4e4b\u524d\u82e5\u986f\u793a\u904e\u6703\u54e1\u4e2d\u5fc3\u963b\u64cb\u756b\u9762\uff0c\u6309\u9215\u9084\u505c\u5728 hub-continue\uff1b\u9019\u88e1\u662f\u771f\u7684\u8981\u91cd\u65b0\u767b\u5165\uff08#645\uff09\u3002
      btnNlcGate.dataset.loginGateMode = "sso";
    }
    const welcome = getLoginGateCopy(null, { hasTokens: false });
    const gateTitle = document.querySelector("#login-gate .login-title");
    if (gateTitle) gateTitle.textContent = welcome.title;
    const gateSubtitle = document.getElementById("login-gate-subtitle");
    if (gateSubtitle) gateSubtitle.textContent = welcome.subtitle;
    document.querySelector("#login-gate [data-login-switch-account]")?.classList.add("hidden");
    document.getElementById("login-gate-refresh-actions")?.classList.add("hidden");
    document.getElementById("gate-status-container")?.classList.remove("hidden");
    const loginGate = document.getElementById("login-gate");
    renderLoginMethodHint(loginGate);
    renderStandaloneLoginHint(loginGate);

    const btnGoogleGate = document.getElementById("btn-gate-google-login");
    if (btnGoogleGate) {
      btnGoogleGate.disabled = true;
      btnGoogleGate.style.opacity = "0.5";
      btnGoogleGate.style.cursor = "not-allowed";
    }

    const gateDot = document.getElementById("gate-status-dot");
    const gateText = document.getElementById("gate-status-text");
    if (gateDot && gateText) {
      gateDot.style.backgroundColor = "var(--color-danger)";
      gateText.textContent = message;
    }

    const appLayout = document.querySelector(".app-layout");
    if (loginGate) loginGate.classList.remove("hidden");
    if (appLayout) appLayout.classList.add("hidden");
  },

  applyLoginOnboardingGate() {
    const hasTokens = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
    const block = hasTokens ? getUserOnboardingBlock(state.currentUser) : null;
    // A failed/slow sync (e.g. under backend load) falls through to whatever
    // state.currentUser already holds, which can be a stale localStorage
    // snapshot from an earlier session — including one taken during a brief
    // real inactive_membership blip that has since resolved. Don't take that
    // at face value: retry once quietly first, and only actually gate the
    // user out if the fresh result still says inactive. This mirrors
    // retryPlanEligibilityQuietly()'s handling of member_context_unavailable
    // in js/app.js, applied here to the harder-blocking inactive_membership
    // reason on the global login gate.
    if (block && block.reason === "inactive_membership" && !this._loginGateInactiveRetryPending) {
      this._loginGateInactiveRetryPending = true;
      this.syncNlcSessionWithSupabase(true)
        .then(() => this.applyLoginOnboardingGate())
        .catch(err => console.warn("[LoginOnboardingGate] inactive_membership re-check failed:", err))
        .finally(() => { this._loginGateInactiveRetryPending = false; });
      // Fall through and still render the gate immediately below with the
      // (possibly stale) current block — the retry above will silently
      // re-render a moment later if it turns out to be wrong. This avoids
      // leaving the screen blank while the retry is in flight.
    }
    const copy = getLoginGateCopy(block, { hasTokens });
    const loginGate = document.getElementById("login-gate");
    const appLayout = document.querySelector(".app-layout");
    const titleEl = loginGate && loginGate.querySelector(".login-title");
    const subtitleEl = document.getElementById("login-gate-subtitle");
    const buttonEl = document.getElementById("btn-gate-nlc-login");
    if (copy.enterApp) {
      const userId = state.currentProfileId
        || (typeof auth !== "undefined" && typeof auth.getLogtoSubject === "function" ? auth.getLogtoSubject() : null);
      this.updateAuthUI({ user: { id: userId || "authenticated-user" } });
      this.refreshRoleDependentUI();
      return copy;
    }
    applyLoginGateView({
      block,
      hasTokens,
      loginGate,
      appLayout,
      titleEl,
      subtitleEl,
      buttonEl,
      refreshActionsEl: document.getElementById("login-gate-refresh-actions")
    });
    window.__bootMark?.("login-gate-shown");
    if (buttonEl) buttonEl.dataset.loginGateMode = copy.mode;
    return copy;
  },

  // app.js 包住 db.init() 的 catch 會呼叫這裡：init 在打開畫面前出錯，主畫面和登入卡
  // 都沒顯示（＝白屏）時，至少給一張能操作的登入卡（#415）。手機上還有 token 就用
  // 「重試」模式——按下去是重新同步會員資料，不是清掉還有效的 token 重跑整個 Logto 登入。
  showBootFailureGate() {
    const loginGate = document.getElementById("login-gate");
    const appLayout = document.querySelector(".app-layout");
    const shellVisible = !!appLayout && !appLayout.classList.contains("hidden");
    const gateVisible = !!loginGate && !loginGate.classList.contains("hidden");
    if (shellVisible || gateVisible) return null;
    const hasTokens = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
    const block = hasTokens
      ? { reason: "member_context_unavailable", requiredAction: "", requiredActionUrl: null }
      : null;
    const copy = applyLoginGateView({
      block,
      hasTokens,
      loginGate,
      appLayout,
      titleEl: loginGate && loginGate.querySelector(".login-title"),
      subtitleEl: document.getElementById("login-gate-subtitle"),
      buttonEl: document.getElementById("btn-gate-nlc-login"),
      refreshActionsEl: document.getElementById("login-gate-refresh-actions")
    });
    window.__bootMark?.("login-gate-shown");
    return copy.mode;
  },

  bindLoginGateHubReturnSync() {
    // 回前景時 login-gate 的重同步已由 app.js 的 onAppForeground() 統一處理，
    // 這裡不再各自掛 visibilitychange 監聽器（效能重構 A1）。
  },

  // Handle Supabase Auth UI Switches
  updateAuthUI(session) {
    const loginGate = document.getElementById("login-gate");
    const appLayout = document.querySelector(".app-layout");

    const isLoggedIn = !!(session && session.user);

    if (isLoggedIn) {
      clearPageLoginError();
      // Online mode: Hide login gate, show app container
      if (state.isSupabaseMode) {
        if (loginGate) loginGate.classList.add("hidden");
        if (appLayout) appLayout.classList.remove("hidden");
        window.__bootMark?.("app-shell-shown");
        // app.js waits for this before pushing its back-button history entry (#389).
        window.dispatchEvent(new CustomEvent("app:shell-shown"));
      }
    } else {
      // Online mode: Show login gate, hide app container
      if (state.isSupabaseMode) {
        applyLoginGateView({
          block: null,
          hasTokens: false,
          loginGate,
          appLayout,
          titleEl: loginGate && loginGate.querySelector(".login-title"),
          subtitleEl: document.getElementById("login-gate-subtitle"),
          buttonEl: document.getElementById("btn-gate-nlc-login"),
          refreshActionsEl: document.getElementById("login-gate-refresh-actions")
        });
        window.__bootMark?.("login-gate-shown");
      } else {
        // Not in Supabase mode (offline fallback): keep the app visible
        if (loginGate) loginGate.classList.add("hidden");
        if (appLayout) appLayout.classList.remove("hidden");
        window.__bootMark?.("app-shell-shown");
      }
    }

    if (typeof updateHeaderAvatar === 'function') {
      updateHeaderAvatar();
    }
  },

  // Load User Data (either Supabase or LocalStorage fallbacks)
  _userDataPromise: null,
  // scope（#474）：開機範圍的資料只換掉 open 計畫＋無歸屬紀錄，按需載入過的已關閉計畫
  // 紀錄留著；沒給 scope ＝ 整包換掉（原本的行為）。
  applyReadingLogsSnapshot(rawLogs, { notify = false, source = "initial", scope = null, keepOtherPlans = false } = {}) {
    state.readingLogs = mergeOpenScopeReadingLogs(state.readingLogs, rawLogs, scope, { keepOtherPlans });
    if (state.currentUser) state.currentUser.chapters_read = state.readingLogs.length;
    if (notify) {
      window.dispatchEvent(new CustomEvent("app:dataRefresh", {
        detail: { scope: "plan", source: `repository-${source}` }
      }));
    }
    return state.readingLogs;
  },

  // ── 打卡紀錄按需載入（#474）──────────────────────────────────────────────
  // 開機（拿到計畫清單之後）：還能打卡的計畫＋無歸屬紀錄抓逐筆，已關閉計畫只拿摘要；
  // 摘要拿不到就把已關閉計畫照舊抓逐筆（scope 退回 all）。規則見 js/data/reading-log-scope.mjs。
  // 分頁一定要有唯一且固定的排序（#348）。沒排序時，小組長以上經過 nlc-data forced
  // scope 的查詢在不同連線上會走不同索引、回傳順序不同，前後頁接不起來 → 有的紀錄抓
  // 兩次、有的沒抓到，累積章數每次重整都不一樣。
  // window.readingLogRepository 只在 js/app.js 跑過才有；沒有時也要分頁（fetchAllRows）——
  // 讀完一遍就是 1,189 章，超過 PostgREST 預設的 1000 列，不分頁會悄悄截斷。
  loadBootReadingLogs(user, enrollments, globalPlanRows) {
    const repository = window.readingLogRepository || null;
    const buildQuery = (table, applyFilter) => applyFilter(
      table.select(READING_LOG_SELECT).eq("user_id", user.id)
    ).order("id", { ascending: true });
    const fetchLogs = ({ cacheKey, applyFilter, onData }) => repository
      ? repository.fetch({ cacheKey, query: table => buildQuery(table, applyFilter), onData })
      : fetchAllRows(() => buildQuery(state.supabase.from("reading_logs"), applyFilter));
    return loadBootReadingLogs({
      enrollments,
      globalPlanRows,
      fetchOpenLogs: openPlanIds => fetchLogs({
        cacheKey: readingLogOpenCacheKey(user.id),
        applyFilter: query => applyOpenReadingLogFilter(query, openPlanIds),
        // SWR 快取先到時只換掉開機範圍、其他計畫的紀錄先留著：這時摘要和計畫清單
        // 還沒套上，不能讓已關閉計畫的進度暫時歸零（獎章會把 0 寫回本機快取）。
        onData: (rows, meta) => this.applyReadingLogsSnapshot(rows, {
          notify: true,
          source: meta.source,
          scope: createReadingLogScope({ mode: "open", openPlanIds }),
          keepOtherPlans: true
        })
      }),
      fetchDigest: closedPlanIds => this.fetchReadingLogDigest(closedPlanIds),
      fetchClosedLogs: closedPlanIds => fetchLogs({
        cacheKey: null,
        applyFilter: query => query.in("plan_id", closedPlanIds)
      })
    });
  },

  // 已關閉計畫的已讀章節摘要（get_my_reading_log_digest，nlc-data 注入 p_actor_id）。
  // dev 模式的真 Supabase client 沒有權限（只給 service_role）→ 回錯誤，呼叫端走退路。
  async fetchReadingLogDigest(planIds) {
    if (!state.isSupabaseMode || !state.supabase || typeof state.supabase.rpc !== "function") {
      return { data: null, error: { message: "reading_log_digest_unavailable" } };
    }
    return state.supabase.rpc(READING_LOG_DIGEST_RPC, { p_plan_ids: planIds });
  },

  // 點進已結束計畫的詳情／統計時才抓那個計畫的逐筆紀錄（日曆、日期相關統計要用）。
  // 回傳 Promise<boolean>：有載入新資料 → 呼叫端重畫。已載入、還能打卡的計畫、
  // 本機模式 → false，不發請求。
  _planReadingLogLoader: null,
  ensurePlanReadingLogs(plan) {
    const planId = plan && plan.id;
    if (!planId || !state.isSupabaseMode || !state.supabase || state.offlineMode) return Promise.resolve(false);
    if (!this._planReadingLogLoader) {
      this._planReadingLogLoader = createPlanReadingLogLoader({
        isLoaded: id => isPlanReadingLogsLoaded(state.readingLogScope, id),
        fetchPlanLogs: async id => {
          const user = await this.getCurrentDbUser();
          if (!user || !user.id) return { data: null, error: { message: "no_user" } };
          const query = table => table.select(READING_LOG_SELECT)
            .eq("user_id", user.id).eq("plan_id", id).order("id", { ascending: true });
          const repository = window.readingLogRepository || null;
          // 已關閉計畫的紀錄不會再變，SWR 快取一份，第二次點進去不必再等網路。
          return repository
            ? repository.fetch({ cacheKey: readingLogPlanCacheKey(user.id, id), query })
            : fetchAllRows(() => query(state.supabase.from("reading_logs")));
        },
        applyPlanLogs: (id, rows) => this.applyPlanReadingLogs(id, rows)
      });
    }
    return this._planReadingLogLoader(planId);
  },

  applyPlanReadingLogs(planId, rows) {
    state.readingLogs = mergePlanReadingLogs(state.readingLogs, rows, planId);
    state.readingLogScope = addLoadedPlanToScope(state.readingLogScope, planId);
    // 已完成的遍要照實際打卡日期鋪日程（摘要沒有日期）→ 有逐筆紀錄後重排一次。
    const plan = (state.activePlans || []).find(item => item && String(item.id) === String(planId));
    if (plan && typeof rebuildPlanSchedule === "function") rebuildPlanSchedule(plan);
    if (typeof calculateAllPlansProgress === "function") calculateAllPlansProgress();
    this.invalidateMergedUsersCache();
    window.dispatchEvent(new CustomEvent("app:dataRefresh", {
      detail: { scope: "plan", source: "plan-reading-logs" }
    }));
  },

  // 離線快照（#474）：只存還能打卡的計畫＋無歸屬紀錄，另外存摘要和 scope——
  // 不存摘要的話，離線時已結束計畫的進度歸零，獎章會熄。
  saveReadingLogOfflineSnapshot() {
    const scope = state.readingLogScope || createReadingLogScope();
    safeStorageSet("reading_logs", filterOpenScopeLogs(state.readingLogs, scope), 300);
    if (scope.mode === "open" && state.readingLogDigest) {
      safeStorageSet("reading_log_digest", state.readingLogDigest, 300);
      safeStorageSet("reading_log_scope", { mode: "open", openPlanIds: scope.openPlanIds }, 300);
    } else {
      try {
        localStorage.removeItem("reading_log_digest");
        localStorage.removeItem("reading_log_scope");
      } catch (_) {}
    }
  },

  restoreReadingLogOfflineSnapshot() {
    let digest = null;
    let scope = createReadingLogScope();
    try {
      digest = parseStoredReadingLogDigest(JSON.parse(localStorage.getItem("reading_log_digest") || "null"));
      scope = parseReadingLogScope(JSON.parse(localStorage.getItem("reading_log_scope") || "null"));
    } catch (_) {}
    // 舊快照（#474 之前）沒有摘要：裡面就是全部紀錄。
    if (!digest || scope.mode !== "open") return { digest: null, scope: createReadingLogScope() };
    return { digest, scope };
  },

  // skipReadingLogs: for standalone pages (exam.html/grade.html) that only
  // call this to populate state.currentUser (and, for the exam page,
  // state.globalPlans) — they never display reading logs or plan progress,
  // so there's no reason to pay for that fetch, and no window.readingLogRepository
  // exists there anyway (it's only created by app.js, which those pages
  // deliberately don't load) to make it safe/paginated. See exam-entry.js /
  // grade-entry.js's loadUserData call sites.
  // ── 開機快照（#630）：快取先畫、背景更新 ──────────────────────────────────
  _liveUserDataApplied: false,
  saveBootSnapshot(user, { globalPlans, profile, plans }) {
    const store = window.pwaDataStore;
    const snapshot = buildBootSnapshot({
      userId: user && user.id,
      globalPlans,
      profile,
      plans,
      roleDefinitions: state.roleDefinitions
    });
    if (!store || !snapshot) return;
    store.put(BOOT_SNAPSHOT_STORE, snapshot).catch(error => {
      console.warn("[BootSnapshot] save failed:", error && error.message);
    });
  },

  clearBootSnapshot() {
    const store = window.pwaDataStore;
    if (!store) return Promise.resolve();
    return store.delete(BOOT_SNAPSHOT_STORE, BOOT_SNAPSHOT_KEY).catch(() => {});
  },

  // 用上次的快照把開機資料先套上，讓首頁不用等網路就能畫。回傳有沒有套用。
  // 任何一個條件不成立、或套用途中出錯，都回 false，呼叫端照舊等網路資料。
  async applyBootSnapshot() {
    try {
      const store = window.pwaDataStore;
      const userId = state.currentProfileId;
      const loggedIn = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
      if (!store || !userId || !loggedIn || state.offlineMode || !state.isSupabaseMode || this._liveUserDataApplied) return false;
      const snapshot = await store.get(BOOT_SNAPSHOT_STORE, BOOT_SNAPSHOT_KEY);
      if (!isUsableBootSnapshot(snapshot, { userId })) return false;
      let logs = [];
      try { logs = JSON.parse(localStorage.getItem("reading_logs") || "[]"); } catch (_) {}
      const { digest, scope } = this.restoreReadingLogOfflineSnapshot();
      const results = bootSnapshotToLoadResults(snapshot, { logs, scope, digest });
      // 讀 IndexedDB 的這段時間網路資料可能已經先到了
      if (!results || this._liveUserDataApplied || state.currentProfileId !== userId) return false;
      if (!(state.roleDefinitions || []).length && snapshot.roleDefinitions.length) {
        state.roleDefinitions = snapshot.roleDefinitions;
      }
      await this._applyLoadedUserData({ id: userId, oidc: true }, results, { fromSnapshot: true });
      return true;
    } catch (error) {
      console.warn("[BootSnapshot] apply failed, waiting for live data:", error && error.message);
      return false;
    }
  },

  // loadUserData 抓完資料之後的套用段。開機快照（#630）也走這裡，畫面用的計畫／進度
  // 組法只有一份。fromSnapshot：資料來自本機上次的快照，不寫回任何快取、不算獎章——
  // 那些等背景這次的網路資料回來、再跑一次這裡時才做。
  async _applyLoadedUserData(user, { globalPlansResult, profileResult, plansResult, bootLogs }, { skipReadingLogs = false, fromSnapshot = false } = {}) {
    // 網路資料一旦套用過，就不再讓開機快照蓋上去（快照讀得比網路慢的極端情況）
    if (!fromSnapshot) this._liveUserDataApplied = true;
    const logsResult = bootLogs ? bootLogs.logsResult : { data: [], error: null };
    const logsLoaded = Boolean(bootLogs && !logsResult.error);

    // Only message/code — never the raw error object. A PostgrestError
    // can echo back query/row context that shouldn't reach the browser
    // console in production.
    const summarizeLoadError = (error) => error ? { message: error.message, code: error.code } : null;
    if (globalPlansResult.error) console.error("❌ global_plans load failed:", summarizeLoadError(globalPlansResult.error));
    if (profileResult.error) console.error("❌ profile load failed:", summarizeLoadError(profileResult.error));
    if (logsResult.error) console.error("❌ reading_logs load failed:", summarizeLoadError(logsResult.error));
    if (plansResult.error) console.error("❌ reading_plans load failed:", summarizeLoadError(plansResult.error));
    const initialDataLoadSucceeded = ![
      globalPlansResult,
      profileResult,
      logsResult,
      plansResult
    ].some(result => result.error);

    // 處理 global_plans
    // ⚠️ 只有在這次查詢真的成功時才覆蓋既有資料。閒置一段時間後 session
    // 過期、edge function 暫時降級等暫時性失敗，都不該把畫面砍成空白
    // 「未選擇計畫」——寧可暫時顯示上一次成功載入的舊資料，也不要用一次
    // 失敗的查詢結果洗掉使用者原本看得到的內容。
    if (!globalPlansResult.error) {
      state.globalPlans = globalPlansResult.data ? globalPlansResult.data.map(mapGlobalPlanRecord) : [];
    }

    // 同一台裝置換過使用者（登出後換人登入、共用平板、忘記登出）時，
    // localStorage 裡的 bible_highlights 是上一位留下來的——本機優先的合併
    // 邏輯會把它當成「我自己剛存的、還沒同步成功」保留下來，導致畫面出現
    // 不是自己的螢光紀錄，甚至之後編輯到那一筆時還會用目前這個帳號把它
    // 寫回伺服器。用一個「這份本機快取屬於誰」的標記比對，對不上就整包
    // 丟掉，只信任伺服器這份。logout() 也會清，這裡是清不乾淨時的最後防線。
    const highlightsOwnerKey = "bible_highlights_owner";
    let cachedHighlightsOwner = null;
    try { cachedHighlightsOwner = localStorage.getItem(highlightsOwnerKey); } catch (_) {}
    if (cachedHighlightsOwner && cachedHighlightsOwner !== user.id) {
      state.highlights = {};
      state.highlightTimestamps = {};
      // 本機那份也要清：伺服器資料晚到（#779），在那之前重新整理會把上一位的標註讀回來，
      // 而 owner 已經改成這一位，之後就認不出來了。
      try {
        localStorage.removeItem("bible_highlights");
        localStorage.removeItem("bible_highlight_timestamps");
      } catch (_) {}
    }
    this._highlightsOwnerId = user.id;
    try { localStorage.setItem(highlightsOwnerKey, user.id); } catch (_) {}

    // 伺服器的螢光筆不在這裡合併：它不影響首頁進度，回來後由 _mergeHighlightsWhenReady 補上（#779）。

    // 1. Load / sync profile
    if (!user.oidc) {
      // Standard Supabase auth: load profile from our profiles table
      const profile = profileResult.data;
      if (profile) {
        state.currentUser.name = profile.name;
        state.currentUser.great_region = profile.great_region;
        state.currentUser.pastoral_zone = profile.pastoral_zone;
        state.currentUser.small_group = profile.small_group;
        state.currentUser.role_id = profile.role_id || "10000000-0000-4000-8000-000000000001";
        state.currentUser.role_definition = profile.role_definition || getRoleDefinition(state.currentUser.role_id);

      } else {
        // First-time login: create profile without local org placement (Hub-owned).
        state.currentUser.name = (typeof getDisplayName === "function"
          ? getDisplayName(user.user_metadata && user.user_metadata.full_name)
          : String((user.user_metadata && user.user_metadata.full_name) || "").trim()) || "";
        state.currentUser.great_region = "";
        state.currentUser.pastoral_zone = "";
        state.currentUser.small_group = "";
        state.currentUser.role_id = "10000000-0000-4000-8000-000000000001";
        state.currentUser.role_definition = getRoleDefinition(state.currentUser.role_id);


        try {
          await state.supabase.from("profiles").insert({
            id: user.id,
            name: state.currentUser.name || null,
            great_region: "",
            pastoral_zone: "",
            small_group: "",
            role_id: state.currentUser.role_id
          });
        } catch (dbErr) {
          console.error("Failed to auto-create user profile in Supabase:", dbErr);
        }
      }
    } else {
      // OIDC profiles are created and updated by the nlc-session Edge Function.
      const profile = profileResult.data;
      const localSyncedAt = state.currentUser.member_context_synced_at || "";
      const remoteSyncedAt = profile?.member_context_synced_at || "";
      if (profile && (!localSyncedAt || (remoteSyncedAt && remoteSyncedAt >= localSyncedAt))) {
        this.applyNlcProfile(profile);
      }
    }

    // 2. Load Reading Logs
    // ⚠️ 查詢失敗時保留既有的 state.readingLogs，不要用空陣列洗掉打卡紀錄。
    // skipReadingLogs：logsResult 是空 stub，不是「查了、剛好沒有」，所以
    // 不要呼叫 applyReadingLogsSnapshot（會把 state.readingLogs/chapters_read
    // 洗成空/0）——直接維持呼叫前的既有值，跟完全沒查過一樣。
    // #474：按需載入過、而且還是已關閉的計畫，逐筆紀錄留著（重新整理不必再抓）。
    // 只留「真的按需載入過」的（不在上一次 open 範圍裡）——上次還能打卡、這次關閉的
    // 計畫，逐筆紀錄不一定在記憶體裡（例如從離線快照接手），一律改看摘要。
    if (logsLoaded) {
      const nextScope = bootLogs.scope.mode === "open"
        ? createReadingLogScope({
          mode: "open",
          openPlanIds: bootLogs.scope.openPlanIds,
          loadedPlanIds: getLazilyLoadedPlanIds(state.readingLogScope)
            .filter(id => bootLogs.closedPlanIds.includes(id))
        })
        : bootLogs.scope;
      state.readingLogScope = nextScope;
      state.readingLogDigest = bootLogs.digest;
      this.applyReadingLogsSnapshot(logsResult.data || [], { scope: nextScope });
      // #474 之前整包紀錄的 IndexedDB 快取用不到了，順手清掉。
      if (!fromSnapshot) window.readingLogRepository?.deleteCache(legacyReadingLogCacheKey(user.id)).catch(() => {});
    }

    // 3. Load Active Reading Plans
    // ⚠️ 同理：查詢失敗（例如背景 session 過期）時保留既有的
    // state.activePlans / state.activePlan，避免畫面短暫變成「未選擇計畫」，
    // 誤導使用者以為計畫真的不見了。只有真的拿到新資料時才重建整個列表。
    if (!plansResult.error) {
      const plans = plansResult.data || [];
      state.activePlans = [];
      if (plans && plans.length > 0) {
        const visibleGlobalPlanKeys = new Set((state.globalPlans || []).flatMap(plan =>
          [plan.id, plan.globalPlanId, plan.presetKey].filter(Boolean).map(String)
        ));
        const canViewHiddenStages = typeof canManageHiddenPlans === "function" && canManageHiddenPlans();

        plans.forEach(dbPlan => {
          try {
            const globalPlanId = dbPlan.global_plan_id || null;
            // 個人計畫（#473）只看 is_personal 標記：不掛教會計畫，名字是使用者自己取的，
            // 不能拿名字去對應教會計畫（同名就會被當成那個計畫）。key 用自己的 id。
            const isPersonal = dbPlan.is_personal === true;
            const key = isPersonal
              ? dbPlan.id
              : (dbPlan.preset_key
                || (globalPlanId ? globalPlanId : null)
                || getPresetKeyByName(dbPlan.name));
            const presetStageMatch = String(dbPlan.preset_key || "").match(/^church_stage_(\d{2})$/);
            const idStageMatch = String(globalPlanId || "").match(/^00000000-0000-0000-c026-(\d{12})$/);
            const campaignStageNo = Number(presetStageMatch && presetStageMatch[1]
              || idStageMatch && idStageMatch[1]
              || 0);
            const enrollmentKeys = [globalPlanId, dbPlan.preset_key].filter(Boolean).map(String);
            const hasVisibleStageDefinition = enrollmentKeys.some(item => visibleGlobalPlanKeys.has(item));
            if (!canViewHiddenStages
              && campaignStageNo >= 2
              && campaignStageNo <= 10
              && !hasVisibleStageDefinition) {
              return;
            }

            const isFixed = dbPlan.is_fixed !== false;
            const storedRound = Number(dbPlan.current_round || 1);
            // 逐筆紀錄還沒載入的已關閉計畫（#474）：用摘要裡的遍數確認。
            const planLogs = isPlanReadingLogsLoaded(state.readingLogScope, dbPlan.id)
              ? (state.readingLogs || []).filter(log => log.plan_id === dbPlan.id)
              : digestRoundLogs(state.readingLogDigest, dbPlan.id);
            const confirmedRound = getConfirmedReadingRound({
              currentRound: storedRound,
              upgradePromptHandled: dbPlan.upgrade_prompt_handled,
              logs: planLogs
            });
            const linkedGlobalPlan = isPersonal
              ? null
              : (state.globalPlans || []).find(p => p.id === globalPlanId || p.presetKey === key || p.name === dbPlan.name);
            // 延後大區梯次是普通固定日期計畫：排程靠 target_books。enrollment 自己
            // 沒帶書卷時，退回對應 global_plan 的 books（來源正式階段的經卷）。
            const effectiveBooks = (Array.isArray(dbPlan.target_books) && dbPlan.target_books.length > 0)
              ? dbPlan.target_books
              : (linkedGlobalPlan && Array.isArray(linkedGlobalPlan.books) && linkedGlobalPlan.books.length
                ? linkedGlobalPlan.books
                : dbPlan.target_books);
            const planObj = generatePlanObject(dbPlan.name, dbPlan.start_date, dbPlan.end_date, effectiveBooks, key, isFixed, {
              readingDaysPerWeek: dbPlan.reading_days_per_week,
              restWeekdays: dbPlan.rest_weekdays,
              planId: dbPlan.id,
              presetKey: key,
              currentRound: confirmedRound,
              currentRoundStartedAt: dbPlan.current_round_started_at || null
            });
            planObj.id = dbPlan.id;
            planObj.currentRoundStartedAt = dbPlan.current_round_started_at || null;
            planObj.globalPlanId = globalPlanId;  // ⚠️ UUID 關聯
            planObj.isPersonal = isPersonal;
            planObj.isFixed = isFixed;
            planObj.is_fixed = isFixed;
            planObj.isHidden = Boolean(linkedGlobalPlan && (linkedGlobalPlan.isHidden || linkedGlobalPlan.is_hidden));
            planObj.graceDays = normalizeGraceDays(linkedGlobalPlan?.graceDays);
            planObj.makeupOpen = isPlanMakeupOpen(linkedGlobalPlan);
            planObj.planKind = linkedGlobalPlan?.planKind || (campaignStageNo >= 1 ? "church_campaign_stage" : "standard");
            planObj.stageNo = linkedGlobalPlan?.stageNo || campaignStageNo || null;
            // cohort：獎名 / 輪次 / 母 campaign 沿用來源正式階段（發獎 + 詳情頁獎章用）。
            if (linkedGlobalPlan) {
              if (linkedGlobalPlan.awardName) planObj.awardName = linkedGlobalPlan.awardName;
              if (linkedGlobalPlan.roundNo) planObj.roundNo = linkedGlobalPlan.roundNo;
              if (linkedGlobalPlan.parentCampaignId) planObj.parentCampaignId = linkedGlobalPlan.parentCampaignId;
            }
            planObj.currentRound = confirmedRound;
            planObj.upgradePromptHandled = !!dbPlan.upgrade_prompt_handled;
            state.activePlans.push(planObj);
          } catch (err) {
            console.error("Failed to parse dbPlan:", dbPlan, err);
          }
        });

        state.activePlan = selectMostRecentActivePlan(state.activePlans);
        calculateAllPlansProgress();
      } else {
        state.activePlan = null;
        state.activePlans = [];
      }
      // #677：計畫清單真的拿到了才記登入方式；要靠它判斷是不是分裂開出來的空帳號。
      if (user.oidc && !fromSnapshot) {
        rememberLoginMethod({
          user: state.currentUser,
          accountCreatedAt: state.currentUser?.account_created_at,
          hasAnyPlan: state.activePlans.length > 0,
          profileId: state.currentProfileId
        });
      }
    }

    // Keep a small offline-reading snapshot in sync on every fully
    // successful load. tryRestoreOfflineSession()/loadOfflineSnapshot()
    // fall back to exactly these keys when the network is genuinely
    // unreachable — without writing them here, that fallback used to
    // always show empty plans for real NLC/Supabase-mode users, since
    // nothing in this success path ever touched them.
    // skipReadingLogs loads never reach this point with real reading-log
    // data (logsResult.data is the empty stub above), so never let a
    // lite load overwrite a real cached snapshot with that emptiness.
    if (logsLoaded && !fromSnapshot) {
      safeStorageSet("active_reading_plans", state.activePlans, 300);
      this.saveReadingLogOfflineSnapshot();
      localStorage.setItem("offline_snapshot_synced_at", new Date().toISOString());
      if (user.oidc && initialDataLoadSucceeded) {
        this.saveBootSnapshot(user, {
          globalPlans: globalPlansResult.data,
          profile: profileResult.data,
          plans: plansResult.data
        });
      }
    }

    this.calculateStreak();
    if (!fromSnapshot && typeof checkAchievements !== 'undefined') {
      await checkAchievements(true);
    }
    if (typeof updateAdminNavVisibility === 'function') {
      updateAdminNavVisibility();
    }

    // 💡 0秒秒開效能優化：儲存首屏 Profiles 本地快照
    try {
      if (state.currentUser && state.currentUser.name) {
        localStorage.setItem("cached_user_profile", JSON.stringify({
          name: state.currentUser.name,
          great_region: state.currentUser.great_region,
          pastoral_zone: state.currentUser.pastoral_zone,
          small_group: state.currentUser.small_group,
          server_org: state.currentUser.server_org || null,
          role_id: state.currentUser.role_id,
          role_definition: state.currentUser.role_definition
        }));
      }
    } catch (e) {
      console.warn("Failed to write fast startup cache:", e);
    }

    return initialDataLoadSucceeded;
  },

  // 本機每次標註／清除都記一個遞增序號，合併伺服器回應時用來認出「讀取送出之後才動過」的 key。
  _highlightsOwnerId: null,
  _highlightEditSeq: 0,
  _highlightEdits: new Map(),
  _pendingHighlightDeletes: new Map(), // key → 還沒完成的刪除數
  _highlightReadSeq: 0,
  _noteHighlightEdit(bookName, chapter, verse) {
    this._highlightEdits.set(highlightKey(bookName, chapter, verse), ++this._highlightEditSeq);
  },

  // 螢光筆不擋開機（#779）：打卡和進度先套用，這裡等它自己回來再補進 state，
  // 並通知已經打開的閱讀器／螢光清單就地更新。失敗就維持本機既有的標註。
  async _mergeHighlightsWhenReady(user, { request, readSeq, sinceSeq }) {
    const result = await request;
    if (result.error || !Array.isArray(result.data)) return;
    // 後面又送出一輪讀取：只用最新那輪，不然舊顏色先併進來會被當成本機的，擋掉新的
    if (readSeq !== this._highlightReadSeq) return;
    // 等待期間換了人：這份是上一位的，不能併進來
    if (this._highlightsOwnerId !== user.id || (user.oidc && state.currentProfileId !== user.id)) return;
    // 另一個分頁換了帳號、或帳號資料已被清掉（找回計畫）：localStorage 的 owner 不再是這一位
    try {
      if (localStorage.getItem("bible_highlights_owner") !== user.id) return;
    } catch (_) {}
    const editedKeys = new Set([
      ...this._pendingHighlightDeletes.keys(),
      ...[...this._highlightEdits].filter(([, seq]) => seq > sinceSeq).map(([key]) => key)
    ]);
    const merged = mergeServerHighlights({
      rows: result.data,
      highlights: state.highlights,
      timestamps: state.highlightTimestamps,
      editedKeys
    });
    state.highlights = merged.highlights;
    state.highlightTimestamps = merged.timestamps;
    try {
      localStorage.setItem("bible_highlights", JSON.stringify(state.highlights));
      localStorage.setItem("bible_highlight_timestamps", JSON.stringify(state.highlightTimestamps));
    } catch (_) {}
    window.dispatchEvent(new CustomEvent(HIGHLIGHTS_MERGED_EVENT));
  },

  async loadUserData(force = false, { skipReadingLogs = false } = {}) {
    if (force) {
      this._userDataPromise = null;
    }
    if (this._userDataPromise) {
      return this._userDataPromise;
    }
    this._userDataPromise = (async () => {
      try {
        if (state.offlineMode) {
          return this.loadOfflineSnapshot();
        }
        if (state.isSupabaseMode && state.supabase) {
      let user = null;
      const isOidcMode = typeof auth !== "undefined" && auth.isLoggedIn();
      if (isOidcMode) {
        // 💡 效能優化：不要重複強制同步（force=false），直接使用 db.init() 剛拿到的最新快取。
        // #398：樂觀開機期間 getCurrentDbUser() 不等背景同步，直接用已還原的身分。
        user = await this.getCurrentDbUser();
      }

      if (!user) {
        user = await this.getCurrentDbUser();
      }

      if (user) {
        // 💡 效能優化：平行化載入 global_plans, profiles, reading_plans、highlights。
        // global_plans + profiles + reading_plans 併成 nlc-data 的一個 batch 請求
        // （一次 Logto 驗證、一次往返）。三張都不會超過 supabase-js 無 limit 時的
        // 1000 列預設：global_plans 目前 <100 列（教會活動計畫，每季增幾筆）、
        // profiles 這裡是 .eq(id) 單列、reading_plans 是 user-scoped 個位數。
        // highlights（fetchAllRows，重度使用者可能 >200）維持獨立，而且不等它（#779）：
        // 計畫和報名一回來就讀打卡，螢光筆晚到再併。
        // reading_logs 是第二段（#474）：要先知道哪些計畫還能打卡，才查得出開機要的逐筆紀錄。
        // 獎項分組（#639）跟著平行查，跟打卡一起等——獎章結算要用；失敗只會退回內建分組，不影響開機。
        const plansRequest = this.batchSelect([
          state.supabase.from("global_plans").select(GLOBAL_PLAN_COLUMNS).order("start_date", { ascending: true }),
          state.supabase.from("profiles").select("id, name, email, avatar_url, great_region, pastoral_zone, small_group, role_id, is_active, managed_regions, managed_zones, managed_groups, member_context_synced_at, member_context_sync_attempted_at, member_context_sync_status, member_context_sync_error, member_context_leadership_display_label, member_context_leadership_primary_assignment_id, member_context_leadership_assignments, role_definition:role_definitions!profiles_role_definition_fkey(id, code, label, sort_order, is_assignable, can_manage_plans, can_manage_permissions, scope_type)").eq("id", user.id).maybeSingle(),
          state.supabase.from("reading_plans").select(`${OWN_READING_PLAN_COLUMNS}, is_personal`).eq("user_id", user.id).order("created_at", { ascending: false })
        ]);
        const highlightsRead = skipReadingLogs ? null : {
          readSeq: ++this._highlightReadSeq,
          sinceSeq: this._highlightEditSeq,
          request: this.fetchAllHighlights().catch(error => ({ data: null, error }))
        };
        const planGroupsRequest = this.loadPlanGroups();
        const [globalPlansResult, profileResult, firstPlansResult] = await plansRequest;
        // #748：makeup_open 同理，查不到就退回不含它的 global_plans 查詢。
        const globalPlans = isMissingMakeupOpenColumn(globalPlansResult.error)
          ? await state.supabase.from("global_plans").select(GLOBAL_PLAN_BASE_COLUMNS).order("start_date", { ascending: true })
          : globalPlansResult;
        // #473：is_personal 的 migration 還沒上的環境（前端先部署）查這個欄位會失敗；
        // 退回不含它的查詢，計畫清單照常載入，只是還不會有個人計畫。
        const plansResult = isMissingPersonalPlanColumn(firstPlansResult.error)
          ? await state.supabase.from("reading_plans").select(OWN_READING_PLAN_COLUMNS).eq("user_id", user.id).order("created_at", { ascending: false })
          : firstPlansResult;

        // 計畫清單沒拿到就不查打卡紀錄（不知道哪些計畫還能打卡），保留既有紀錄，
        // 跟原本「查詢失敗時保留既有的 state.readingLogs」一樣。
        if (!skipReadingLogs && !plansResult.error && !state.readingLogDigest) {
          // 開機前先用上一次的離線快照當起點：網路失敗只拿到 SWR 快取的開機範圍紀錄時，
          // 已關閉計畫的進度還有摘要撐著，獎章不會熄。
          const restored = this.restoreReadingLogOfflineSnapshot();
          state.readingLogDigest = restored.digest;
          state.readingLogScope = restored.scope;
        }
        const bootLogsRequest = skipReadingLogs || plansResult.error
          ? null
          : this.loadBootReadingLogs(
            user,
            plansResult.data || [],
            globalPlans.error ? [] : (globalPlans.data || [])
          );
        const [bootLogs] = await Promise.all([bootLogsRequest, planGroupsRequest]);
        const loaded = await this._applyLoadedUserData(user, {
          globalPlansResult: globalPlans, profileResult, plansResult, bootLogs
        }, { skipReadingLogs });
        // 排在套用之後：換人時要先清掉上一位的本機標註，才能併這一位的。
        if (highlightsRead) void this._mergeHighlightsWhenReady(user, highlightsRead);
        return loaded;
      } else {
        // Online mode but not logged in: clear state and return early
        state.currentUser = {
          name: "",
          great_region: "",
          pastoral_zone: "",
          small_group: "",
          role_id: "10000000-0000-4000-8000-000000000001",
          role_definition: getRoleDefinition("10000000-0000-4000-8000-000000000001"),
          chapters_read: 0,
          plan_progress: 0,
          streak: 0,
          last_read: null,
          member_context_synced_at: "",
          member_context_sync_attempted_at: "",
          member_context_sync_status: "",
          member_context_sync_error: ""
        };
        state.readingLogs = [];
        state.readingLogScope = null;
        state.readingLogDigest = null;
        state.activePlans = [];
        state.activePlan = null;
        if (typeof updateAdminNavVisibility === 'function') {
          updateAdminNavVisibility();
        }
        return false;
      }
    }

    // FALLBACK: LocalStorage mode
    await this.loadGlobalPlans();
    const localProfile = localStorage.getItem("user_profile");
    if (localProfile) {
      state.currentUser = JSON.parse(localProfile);
      state.currentUser.member_context_synced_at = state.currentUser.member_context_synced_at || "";
      state.currentUser.member_context_sync_attempted_at = state.currentUser.member_context_sync_attempted_at || "";
      state.currentUser.member_context_sync_status = state.currentUser.member_context_sync_status || "";
      state.currentUser.member_context_sync_error = state.currentUser.member_context_sync_error || "";

      const localLogsStr = localStorage.getItem("reading_logs");
      const rawLocalLogs = localLogsStr ? JSON.parse(localLogsStr) : [];
      const uniqueLocalMap = {};
      rawLocalLogs.forEach(l => {
        const r = l.round || 1;
        const planKey = l.plan_id || l.presetKey || '';
        const key = `${l.book}_${l.chapter}_${planKey}_${r}`;
        if (!uniqueLocalMap[key] || new Date(l.read_at) > new Date(uniqueLocalMap[key].read_at)) {
          uniqueLocalMap[key] = l;
        }
      });
      state.readingLogs = Object.values(uniqueLocalMap);
      state.currentUser.chapters_read = state.readingLogs.length;

      const localPlans = localStorage.getItem("active_reading_plans");
      if (localPlans) {
        state.activePlans = JSON.parse(localPlans);
        const localCampaignMigration = migrateLocalChurchCampaignToStages(state.activePlans, state.readingLogs);
        state.activePlans = localCampaignMigration.plans;
        if (localCampaignMigration.migrated) {
          state.readingLogs = localCampaignMigration.logs;
          safeStorageSet("reading_logs", state.readingLogs, 500);
        }
        state.activePlans.forEach(plan => {
          if (!plan.presetKey) {
            plan.presetKey = getPresetKeyByName(plan.name);
          }
          // Self-heal legacy timezone-offsetted dates and missing year/month properties
          if (plan.presetKey && plan.days && plan.days.length > 0) {
            const isMissingProperties = !plan.days[0].year || !plan.days[0].month;
            if (isMissingProperties && typeof generatePlanObject === 'function') {
              const preset = CHURCH_PLAN_PRESETS[plan.presetKey];
              if (preset) {
                const freshPlan = generatePlanObject(plan.name, plan.startDate, plan.endDate, plan.target_books || preset.books, plan.presetKey, plan.isFixed !== false && plan.is_fixed !== false, {
                  readingDaysPerWeek: plan.readingDaysPerWeek || plan.reading_days_per_week,
                  restWeekdays: plan.restWeekdays || plan.rest_weekdays,
                  currentRound: plan.currentRound || 1,
                  currentRoundStartedAt: plan.currentRoundStartedAt || plan.current_round_started_at || null
                });
                const readKeys = new Set();
                plan.days.forEach(d => {
                  if (d.chapters) {
                    d.chapters.forEach(c => {
                      if (c.isRead) readKeys.add(c.key);
                    });
                  }
                });
                freshPlan.days.forEach(d => {
                  if (d.chapters) {
                    d.chapters.forEach(c => {
                      if (readKeys.has(c.key)) c.isRead = true;
                    });
                  }
                });
                freshPlan.id = plan.id;
                freshPlan.progress = plan.progress;
                freshPlan.completedChapters = plan.completedChapters;
                freshPlan.currentRound = plan.currentRound;
                freshPlan.upgradePromptHandled = !!plan.upgradePromptHandled;
                Object.assign(plan, freshPlan);
              }
            }
          }
        });
        safeStorageSet("active_reading_plans", state.activePlans, 500);
        calculateAllPlansProgress();

        state.activePlan = selectMostRecentActivePlan(state.activePlans);
      } else {
        state.activePlans = [];
        state.activePlan = null;
      }
    } else {
      // First run: default to empty guest profile (no invented display name)
      state.currentUser = {
        name: "",
        great_region: "",
        pastoral_zone: "",
        small_group: "",
        role_id: "10000000-0000-4000-8000-000000000001",
        role_definition: getRoleDefinition("10000000-0000-4000-8000-000000000001"),
        chapters_read: 0,
        plan_progress: 0,
        streak: 0,
        last_read: null,
        member_context_synced_at: "",
        member_context_sync_attempted_at: "",
        member_context_sync_status: "",
        member_context_sync_error: ""
      };
      localStorage.setItem("user_profile", JSON.stringify(state.currentUser));

      state.activePlans = [];
      state.activePlan = null;
      state.readingLogs = [];
      localStorage.setItem("active_reading_plans", "[]");
      localStorage.setItem("reading_logs", "[]");
    }

        this.calculateStreak();
        if (typeof checkAchievements !== 'undefined') {
          await checkAchievements(true);
        }
        if (typeof updateAdminNavVisibility === 'function') {
          updateAdminNavVisibility();
        }
        return false;
      } finally {
        this._userDataPromise = null;
      }
    })();
    return this._userDataPromise;
  },

  // Load Church Organization Structure (from Supabase or Local Mock)
  ensureCurrentUserOrgStructure(orgStructure = state.orgStructure) {
    const user = state.currentUser || {};
    const region = user.great_region || "";
    const zone = user.pastoral_zone || "";
    const group = user.small_group || "";

    if (!orgStructure.regions) orgStructure.regions = [];
    if (!orgStructure.zones) orgStructure.zones = {};
    if (!orgStructure.groups) orgStructure.groups = {};

    if (region && !orgStructure.regions.includes(region)) {
      orgStructure.regions.push(region);
    }
    if (region && zone) {
      if (!orgStructure.zones[region]) orgStructure.zones[region] = [];
      if (!orgStructure.zones[region].includes(zone)) orgStructure.zones[region].push(zone);
    }
    if (zone && group) {
      if (!orgStructure.groups[zone]) orgStructure.groups[zone] = [];
      if (!orgStructure.groups[zone].includes(group)) orgStructure.groups[zone].push(group);
    }
  },

  getOrgStructureOwnerKey() {
    const user = state.currentUser || {};
    const role = (typeof getUserRoleCode === "function" && getUserRoleCode(user))
      || user.role_definition?.code
      || user.role
      || "member";
    return [
      state.isSupabaseMode ? "supabase" : "local",
      user.id || state.currentProfileId || user.email || "anonymous",
      role,
      user.managed_regions || "",
      user.managed_zones || "",
      user.managed_groups || "",
      user.great_region || "",
      user.pastoral_zone || "",
      user.small_group || ""
    ].map(value => String(value)).join("|");
  },

  notifyOrgStructureChanged(status, detail = {}) {
    if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
    window.dispatchEvent(new CustomEvent("org-structure-updated", {
      detail: {
        status,
        revision: Number(state.orgStructure?.revision || 0),
        ...detail
      }
    }));
  },

  resetOrgStructure({ notify = true } = {}) {
    const revision = Number(state.orgStructure?.revision || 0) + 1;
    this._orgStructureRequestId += 1;
    this._orgStructurePromise = null;
    this._orgStructurePromiseKey = "";
    this._orgStructureSnapshotKey = "";
    state.orgStructure = createEmptyOrgStructure(revision);
    if (notify) this.notifyOrgStructureChanged("reset");
  },

  async loadOrgStructure() {
    const ownerKey = this.getOrgStructureOwnerKey();
    if (this._orgStructurePromise && this._orgStructurePromiseKey === ownerKey) {
      return this._orgStructurePromise;
    }

    // A snapshot is safe to keep during a background refresh only when it
    // belongs to this exact user, role and managed scope. Account/permission
    // changes still fail closed so another user's broader filters never leak.
    if (this._orgStructureSnapshotKey !== ownerKey) {
      this.resetOrgStructure();
    }

    const requestId = ++this._orgStructureRequestId;
    const loadPromise = (async () => {
      if (state.isSupabaseMode && state.supabase) {
        try {
          // 首選：一支 RPC 一次回「distinct 大區/牧區/小組 + sort_order」。
          // 以前是掃全教會 profiles（分頁 6-7 個請求）再加 2 個 sort_order 查詢。
          // RPC 不存在 / 出錯（未部署、舊環境）→ 落回下面的舊路徑。
          let users = null;
          let regionSortOrder = {};
          let zoneSortOrder = {};
          let usedRpc = false;
          try {
            const { data: tree, error: treeError } = await state.supabase.rpc("get_org_structure_tree", {});
            if (!treeError && tree && Array.isArray(tree.rows)) {
              users = tree.rows;
              regionSortOrder = tree.regionSort || {};
              zoneSortOrder = tree.zoneSort || {};
              usedRpc = true;
            }
          } catch (_) { /* fall back below */ }

          if (!usedRpc) {
            // ── 舊路徑（fallback）：profiles 分頁掃描 + 2 個 sort_order 查詢 ──
            let usersResult = null;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                usersResult = await fetchAllRows(() => state.supabase
                  .from("profiles")
                  .select("great_region, pastoral_zone, small_group"));
              } catch (error) {
                usersResult = { data: [], error };
              }
              if (!usersResult.error) break;
              if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 400));
            }
            const { data: fallbackUsers, error } = usersResult || { data: [], error: new Error("org_structure_load_failed") };
            if (error) throw error;
            users = fallbackUsers;

            // 大區/牧區顯示順序從 DB sort_order 抓（migration 0133）；抓失敗就退回
            // 字母排序，不讓這個非必要查詢卡住整個組織結構。兩張都是小參考表 →
            // 併成一個 nlc-data batch 請求。
            const [regionSortResult, zoneSortResult] = await this.batchSelect([
              state.supabase.from("great_regions").select("name, sort_order"),
              state.supabase.from("pastoral_zones").select("name, sort_order")
            ]);
            (regionSortResult?.data || []).forEach(row => { regionSortOrder[row.name] = row.sort_order; });
            (zoneSortResult?.data || []).forEach(row => { zoneSortOrder[row.name] = row.sort_order; });
          }

          const regionsSet = new Set();
          const zonesMap = new Map(); // region -> Set of zones
          const groupsMap = new Map(); // zone -> Set of groups

          (users || []).forEach(u => {
            const region = (u.great_region || "").trim();
            const zone = (u.pastoral_zone || "").trim();
            const group = (u.small_group || "").trim();

            if (region) {
              regionsSet.add(region);
              if (zone) {
                if (!zonesMap.has(region)) zonesMap.set(region, new Set());
                zonesMap.get(region).add(zone);

                if (group) {
                  if (!groupsMap.has(zone)) groupsMap.set(zone, new Set());
                  groupsMap.get(zone).add(group);
                }
              }
            }
          });

          const nextOrgStructure = createEmptyOrgStructure(Number(state.orgStructure?.revision || 0) + 1);
          nextOrgStructure.regionSortOrder = regionSortOrder;
          nextOrgStructure.zoneSortOrder = zoneSortOrder;
          nextOrgStructure.regions = Array.from(regionsSet).sort(compareByOrgDisplayOrder(regionSortOrder));
          nextOrgStructure.regions.forEach(region => {
            nextOrgStructure.zones[region] = zonesMap.has(region)
              ? Array.from(zonesMap.get(region)).sort(compareByOrgDisplayOrder(zoneSortOrder))
              : [];
          });
          zonesMap.forEach(zoneSet => {
            zoneSet.forEach(zone => {
              nextOrgStructure.groups[zone] = groupsMap.has(zone)
                ? Array.from(groupsMap.get(zone)).sort()
                : [];
            });
          });

          // Compatibility shapes used by existing permission and selector UI.
          nextOrgStructure.rawRegions = nextOrgStructure.regions.map(region => ({ id: region, name: region }));
          zonesMap.forEach((zoneSet, region) => {
            zoneSet.forEach(zone => {
              nextOrgStructure.rawZones.push({ id: zone, name: zone, great_region_id: region });
            });
          });
          groupsMap.forEach((groupSet, zone) => {
            groupSet.forEach(group => {
              nextOrgStructure.rawGroups.push({ id: group, name: group, pastoral_zone_id: zone });
            });
          });
          this.ensureCurrentUserOrgStructure(nextOrgStructure);

          // Ignore a response from an account/scope that stopped being current
          // while the request was in flight.
          if (requestId !== this._orgStructureRequestId || ownerKey !== this.getOrgStructureOwnerKey()) {
            return false;
          }
          state.orgStructure = nextOrgStructure;
          this._orgStructureSnapshotKey = ownerKey;
          this.notifyOrgStructureChanged("ready");
          return true;
        } catch (err) {
          console.error("Failed to load dynamic org structure from Supabase:", err);
          if (requestId !== this._orgStructureRequestId || ownerKey !== this.getOrgStructureOwnerKey()) {
            return false;
          }

          const preserved = this._orgStructureSnapshotKey === ownerKey;
          if (!preserved) {
            const fallback = createEmptyOrgStructure(Number(state.orgStructure?.revision || 0) + 1);
            this.ensureCurrentUserOrgStructure(fallback);
            state.orgStructure = fallback;
          }
          this.notifyOrgStructureChanged("error", { preserved });
          return false;
        }
      }

      this.loadMockOrgStructure();
      state.orgStructure.revision = Number(state.orgStructure?.revision || 0) + 1;
      this.ensureCurrentUserOrgStructure();
      this._orgStructureSnapshotKey = ownerKey;
      this.notifyOrgStructureChanged("ready");
      return true;
    })();

    this._orgStructurePromise = loadPromise;
    this._orgStructurePromiseKey = ownerKey;
    try {
      return await loadPromise;
    } finally {
      if (this._orgStructurePromise === loadPromise) {
        this._orgStructurePromise = null;
        this._orgStructurePromiseKey = "";
      }
    }
  },

  // syncChurchOrganization removed 2026-09-16: zero callers anywhere in
  // js/ — the DB side of this was already dropped in migration
  // 0176_drop_dead_sync_church_organization.sql; this JS stub (itself
  // already a no-op — "組織架構已改為動態從使用者資料重構") just hadn't been
  // cleaned up to match.

  loadMockOrgStructure() {
    // 優先從 mock_stats.js 動態讀取以避免重複定義
    if (typeof MOCK_GREAT_REGIONS !== 'undefined' && MOCK_GREAT_REGIONS.length > 0) {
      state.orgStructure.regions = [...MOCK_GREAT_REGIONS];
      state.orgStructure.zones = {};
      if (typeof MOCK_PASTORAL_ZONES_BY_REGION !== 'undefined') {
        Object.assign(state.orgStructure.zones, MOCK_PASTORAL_ZONES_BY_REGION);
      }
      state.orgStructure.groups = {};
      if (typeof MOCK_SMALL_GROUPS !== 'undefined') {
        Object.assign(state.orgStructure.groups, MOCK_SMALL_GROUPS);
      }
      return;
    }

    // 當 mock_stats.js 載入失敗或不存在時的後備資料
    state.orgStructure.regions = ["東區", "南區", "西區", "北區", "青少年", "慶典", "創藝"];
    state.orgStructure.zones = {
      "東區": ["大安1", "大安2", "大安6", "信義", "內湖"],
      "南區": ["文山", "中永和", "新店"],
      "西區": ["萬華", "板橋", "新莊"],
      "北區": ["士林", "北投", "天母"]
    };
    state.orgStructure.groups = {
      "大安1": ["馬鈴", "大衛", "約書亞"],
      "大安2": ["雅各", "彼得"],
      "中永和": ["保羅", "提摩太"],
      "文山": ["西面", "路得"],
      "大安6": ["以利亞"]
    };
  },

  // Save log to DB/LocalStorage
  async logChapterRead(book, chapter, isChecked, roundOverride = null, planOverride = null) {
    // Offline reading mode only ever has the cached 30-day-old snapshot —
    // there is no live session to write through, and nothing queues these
    // writes for later (unlike the authenticated-online IndexedDB queue).
    // Fail fast and clearly instead of attempting (and always losing) a
    // network round-trip.
    if (state.offlineMode) {
      const offlineError = new Error("離線閱讀模式無法記錄進度，恢復連線後再試");
      offlineError.code = "OFFLINE_READ_ONLY";
      throw offlineError;
    }
    const todayISO = new Date().toISOString();
    const targetPlan = planOverride || state.activePlan;
    if (isChecked && targetPlan && isPlanProgressLocked(targetPlan, { hidden: window.isPlanHidden?.(targetPlan) })) {
      const progressError = new Error("此階段尚未正式開放，無法記錄已讀");
      progressError.code = "PLAN_PROGRESS_LOCKED";
      throw progressError;
    }
    // #412 截止＋寬限期過後：新增與取消都不行（伺服器觸發器也會擋，這裡先擋省一趟）。
    if (targetPlan && isPlanCheckInClosed(targetPlan)) {
      const closedError = new Error(PLAN_CHECKIN_CLOSED_CODE);
      closedError.code = PLAN_CHECKIN_CLOSED_CODE;
      throw closedError;
    }
    const planId = targetPlan ? targetPlan.id : null;
    const presetKey = targetPlan ? targetPlan.presetKey : null;
    const round = roundOverride || (targetPlan ? (targetPlan.currentRound || 1) : 1);
    const isSamePlanLog = (log) => {
      const logPlanId = log.plan_id || null;
      const logPresetKey = log.presetKey || log.preset_key || null;
      if (planId && logPlanId) return logPlanId === planId;
      if (presetKey && logPresetKey) return logPresetKey === presetKey;
      if (planId && !logPlanId && !logPresetKey) return true;
      if (presetKey && !logPlanId && !logPresetKey) return true;
      return !planId && !presetKey && !logPlanId && !logPresetKey;
    };
    const isSameChapterLog = (log) =>
      log.book === book &&
      Number(log.chapter) === Number(chapter) &&
      (log.round || 1) === round &&
      isSamePlanLog(log);

    if (isChecked) {
      const existingLog = state.readingLogs.find(isSameChapterLog);
      if (!existingLog) {
        state.readingLogs.push({ book, chapter, read_at: todayISO, plan_id: planId, presetKey: presetKey, round: round });
      } else {
        existingLog.read_at = todayISO;
        if (!existingLog.plan_id && planId) existingLog.plan_id = planId;
        if (!existingLog.presetKey && presetKey) existingLog.presetKey = presetKey;
      }

      // The plan UI updates state.readingLogs optimistically before this runs.
      // Always persist independently; local existence does not mean a DB row exists.
      if (state.isSupabaseMode && state.supabase) {
        const user = await this.getCurrentDbUser();
        if (!user || !user.id) {
          const authError = new Error("Unable to persist reading progress: authenticated profile unavailable");
          authError.status = 401;
          throw authError;
        }

        const row = {
          user_id: user.id,
          plan_id: planId,
          book,
          chapter: Number(chapter),
          read_at: todayISO,
          round: Number(round)
        };
        const cacheKeys = readingLogCacheKeys(user.id, planId);
        const repository = window.readingLogRepository || null;
        const throwWriteError = result => {
          if (!result?.error) return result;
          const error = new Error(result.error.message || result.error.error || String(result.error));
          error.status = Number(result.status || result.error.status || 0);
          error.code = result.error.code || null;
          throw error;
        };
        const insertReadingLog = () => repository
          ? repository.insert(row, { invalidate: cacheKeys })
          : state.supabase.from("reading_logs").insert(row);
        const updateReadingLog = id => repository
          ? repository.update({ read_at: todayISO }, query => query.eq("id", id), { invalidate: cacheKeys })
          : state.supabase.from("reading_logs").update({ read_at: todayISO }).eq("id", id);
        const compatiblePlanWrite = async () => {
          const existingResult = await state.supabase.from("reading_logs").select("id")
            .eq("user_id", user.id).eq("plan_id", planId).eq("book", book)
            .eq("chapter", Number(chapter)).eq("round", Number(round)).limit(1);
          throwWriteError(existingResult);
          const existingRow = Array.isArray(existingResult?.data) ? existingResult.data[0] : existingResult?.data;
          return existingRow?.id ? updateReadingLog(existingRow.id) : insertReadingLog();
        };

        let writeResult;
        if (planId) {
          try {
            writeResult = repository
              ? await repository.upsert(row, { onConflict: "user_id,plan_id,book,chapter,round" }, { invalidate: cacheKeys })
              : await state.supabase.from("reading_logs").upsert(row, { onConflict: "user_id,plan_id,book,chapter,round" });
            throwWriteError(writeResult);
          } catch (upsertError) {
            console.warn("[ReadingLog] Upsert failed; retrying with compatible update/insert", {
              planId, book, chapter: Number(chapter), round: Number(round), error: upsertError
            });
            writeResult = await compatiblePlanWrite();
          }
        } else {
          const deleteResult = repository
            ? await repository.delete(query => query.eq("user_id", user.id).eq("book", book)
              .eq("chapter", chapter).eq("round", round).is("plan_id", null), { invalidate: cacheKeys })
            : await state.supabase.from("reading_logs").delete()
              .eq("user_id", user.id).eq("book", book).eq("chapter", chapter)
              .eq("round", round).is("plan_id", null);
          throwWriteError(deleteResult);
          writeResult = await insertReadingLog();
        }
        throwWriteError(writeResult);
        console.info("[ReadingLog] Persisted", { planId, book, chapter: Number(chapter), round: Number(round) });
      }
    } else {
      state.readingLogs = state.readingLogs.filter(l => !isSameChapterLog(l));

      if (state.isSupabaseMode && state.supabase) {
        const user = await this.getCurrentDbUser();
        if (user) {
          const applyDeleteFilters = query => {
            query = query.eq("user_id", user.id).eq("book", book).eq("chapter", chapter).eq("round", round);
            return planId ? query.or(`plan_id.eq.${planId},plan_id.is.null`) : query.is("plan_id", null);
          };
          const deleteResult = window.readingLogRepository
            ? await window.readingLogRepository.delete(applyDeleteFilters, { invalidate: readingLogCacheKeys(user.id, planId) })
            : await applyDeleteFilters(state.supabase.from("reading_logs").delete());
          if (deleteResult && deleteResult.error) {
            throw new Error(deleteResult.error.message || deleteResult.error.error || String(deleteResult.error));
          }
        }
      }
    }

    if (!state.isSupabaseMode) {
      localStorage.setItem("reading_logs", JSON.stringify(state.readingLogs));
    }

    if (targetPlan) this.invalidateLeaderboards(targetPlan);
    this.calculateStreak();
    this.saveLocalUserStats();

    // Reading progress is stored in reading_logs. Never write profile identity
    // fields here; stale tabs must not overwrite newer Member Hub names.
    if (typeof checkAchievements !== 'undefined') {
      await checkAchievements();
    }
  },

  async syncProfileStatsToSupabase() {
    const editedName = state.currentUser.name || "";
    const lockedFields = new Set(state.profileLockedFields || []);

    if (lockedFields.has("name")) {
      return { aborted: true, reason: "member_hub_managed_name" };
    }

    const user = await this.getCurrentDbUser();
    if (!user) {
      throw new Error("Current login session is unavailable. Please sign in again.");
    }

    const displayName = lockedFields.has("name") ? (state.currentUser.name || "") : editedName;
    const profilePayload = {
      id: user.id,
      name: displayName,
      updated_at: new Date().toISOString()
    };

    let verifiedProfile = null;
    if (state.supabase.saveProfile) {
      const saveResult = await state.supabase.saveProfile(profilePayload);
      if (saveResult.error) throw new Error(saveResult.error.message || saveResult.error.error || saveResult.error);
      if (!saveResult.project_url) {
        throw new Error("個人資料暫時無法儲存，請稍後再試。");
      }
      verifiedProfile = saveResult.profile || saveResult.data || null;
    } else {
      const { data, error } = await state.supabase
        .from("profiles")
        .update({ name: displayName, updated_at: profilePayload.updated_at })
        .eq("id", user.id)
        .select("id, name")
        .single();
      if (error) throw new Error(error.message || error.error || error);
      verifiedProfile = data || null;
    }

    if (!verifiedProfile || verifiedProfile.id !== user.id) {
      const verifyResult = await state.supabase
        .from("profiles")
        .select("id, name")
        .eq("id", user.id)
        .maybeSingle();
      if (verifyResult.error) throw new Error(verifyResult.error.message || verifyResult.error.error || verifyResult.error);
      verifiedProfile = verifyResult.data || null;
    }

    if (!verifiedProfile || verifiedProfile.id !== user.id) {
      throw new Error("個人資料尚未成功儲存，請稍後再試。");
    }
    this.invalidateAdminUserDirectoryCache();

    if (typeof auth !== "undefined" && auth.isLoggedIn()) {
      const cachedProfile = localStorage.getItem("nlc_supabase_profile");
      if (cachedProfile) {
        try {
          const merged = { ...JSON.parse(cachedProfile), name: verifiedProfile.name };
          localStorage.setItem("nlc_supabase_profile", JSON.stringify(merged));
          this.applyNlcProfile(merged, state.profileLockedFields);
          return { profile: merged };
        } catch (_err) {
          // fall through to verified profile
        }
      }
    }

    state.currentUser.name = verifiedProfile.name || state.currentUser.name;
    return { profile: verifiedProfile };
  },

  // Calculate streak based on reading logs
  // 首頁連續天數跨所有計畫算：已載入紀錄的日期 ∪ 已關閉計畫摘要的打卡日期（#474）。
  calculateStreak() {
    const digestDates = (state.readingLogDigest && state.readingLogDigest.readDates) || [];
    if (state.readingLogs.length === 0 && digestDates.length === 0) {
      state.currentUser.streak = 0;
      return;
    }

    const toLocalYYYYMMDD = (val) => {
      if (!val) return "";
      const date = val instanceof Date ? val : new Date(val);
      if (Number.isNaN(date.getTime())) return "";
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const dates = collectReadDateKeys(state.readingLogs, state.readingLogDigest, toLocalYYYYMMDD);

    if (dates.length === 0) {
      state.currentUser.streak = 0;
      return;
    }

    const todayStr = toLocalYYYYMMDD(new Date());
    const yesterdayStr = toLocalYYYYMMDD(new Date(Date.now() - 86400000));

    if (dates[0] !== todayStr && dates[0] !== yesterdayStr) {
      state.currentUser.streak = 0;
      state.currentUser.last_read = dates[0];
      this.saveLocalUserStats();
      return;
    }

    let streak = 1;
    let currentDate = new Date(dates[0]);

    for (let i = 1; i < dates.length; i++) {
      const nextDate = new Date(dates[i]);
      const diffTime = Math.abs(currentDate - nextDate);
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      if (diffDays === 1) {
        streak++;
        currentDate = nextDate;
      } else if (diffDays > 1) {
        break;
      }
    }

    state.currentUser.streak = streak;
    state.currentUser.last_read = dates[0];
    this.saveLocalUserStats();
  },

  saveLocalUserStats() {
    state.currentUser.chapters_read = state.readingLogs.length;
    if (state.activePlan) {
      state.currentUser.plan_progress = state.activePlan.progress;
    }
    if (!state.isSupabaseMode) {
      localStorage.setItem("user_profile", JSON.stringify(state.currentUser));
    }
  },

  // 使用者基本資料與權限管理共用的名單（#395）：一次 RPC、存一份快取（含進行中的
  // promise，同時呼叫只發一次）。失敗回 null 且不快取，呼叫端退回舊的分頁查詢，
  // 所以 RPC 還沒部署、或本機開發用真的 Supabase client（這支只給 service_role）都照常運作。
  async fetchAdminUserDirectoryDigest({ maxAgeMs = 60000 } = {}) {
    if (this._adminUserDirectoryPromise) return this._adminUserDirectoryPromise;
    const cached = this._adminUserDirectoryCache;
    if (cached && Date.now() - cached.timestamp < maxAgeMs) return cached.data;

    const generation = this._adminUserDirectoryGeneration;
    const promise = (async () => {
      if (!state.supabase || typeof state.supabase.rpc !== "function") return null;
      try {
        const { data, error } = await state.supabase.rpc(ADMIN_USER_DIRECTORY_RPC, {});
        if (error || !isAdminUserDirectoryDigest(data)) {
          if (error) console.warn("Admin user directory RPC failed; falling back to paged queries.", error);
          return null;
        }
        // 請求途中被 invalidate（例如剛改了管理範圍）就不寫回，避免舊資料蓋掉。
        if (generation === this._adminUserDirectoryGeneration) {
          this._adminUserDirectoryCache = { data, timestamp: Date.now() };
        }
        return data;
      } catch (err) {
        console.warn("Admin user directory RPC threw; falling back to paged queries.", err);
        return null;
      }
    })();
    this._adminUserDirectoryPromise = promise;
    promise.finally(() => {
      if (this._adminUserDirectoryPromise === promise) this._adminUserDirectoryPromise = null;
    });
    return promise;
  },

  // 會改 profiles 的管理動作成功後呼叫，下一次讀取一定重抓。
  invalidateAdminUserDirectoryCache() {
    this._adminUserDirectoryCache = null;
    this._adminUserDirectoryPromise = null;
    this._adminUserDirectoryGeneration += 1;
  },

  async fetchAdminUserProfiles() {
    if (!state.isSupabaseMode || !state.supabase) {
      return { data: [], error: new Error("admin_user_directory_requires_supabase") };
    }
    if (getUserRoleCode(state.currentUser) !== "admin") {
      return { data: [], error: new Error("admin_user_directory_admin_required") };
    }
    const digest = await this.fetchAdminUserDirectoryDigest();
    // e = false 表示伺服器沒給報名／隊伍明細（不是 admin），交給舊路徑照原本的權限處理。
    if (digest && digest.e === true) {
      return { data: adminUserDirectoryFromDigest(digest, buildPresetKeyToPlanId(state.globalPlans)), error: null };
    }
    return this._fetchAdminUserProfilesPaged();
  },

  async _fetchAdminUserProfilesPaged() {
    try {
      let profiles = [];

      const { data: pData, error: pError } = await fetchAllRows(() => state.supabase
        .from("profiles")
        .select("id, name, email, great_region, pastoral_zone, small_group, is_active, member_context_synced_at, member_context_sync_status, role_id, role_definition:role_definitions(id, code, label)")
        .order("name", { ascending: true }));

      if (pError) {
        const { data: fallbackProfiles, error: fbErr } = await fetchAllRows(() => state.supabase
          .from("profiles")
          .select("id, name, email, great_region, pastoral_zone, small_group, is_active, member_context_synced_at, member_context_sync_status, role_id")
          .order("name", { ascending: true }));
        if (fbErr) return { data: [], error: fbErr };
        profiles = fallbackProfiles || [];
      } else {
        profiles = pData || [];
      }

      // 計畫參與：一次抓全部報名紀錄，後台切換計畫時不必重新查詢。舊的列可能只有
      // preset_key 沒有 global_plan_id，依 state.globalPlans 的 presetKey 對回計畫。
      const { data: enrollmentsResult } = await fetchAllRows(() => state.supabase
        .from("reading_plans")
        .select("user_id, global_plan_id, preset_key"));

      const presetKeyToPlanId = buildPresetKeyToPlanId(state.globalPlans);
      const joinedPlanIdsByUser = new Map();
      (enrollmentsResult || []).forEach(enrollment => {
        const planId = resolveEnrollmentPlanId(enrollment, presetKeyToPlanId);
        if (!planId || !enrollment.user_id) return;
        const userId = String(enrollment.user_id);
        if (!joinedPlanIdsByUser.has(userId)) joinedPlanIdsByUser.set(userId, new Set());
        joinedPlanIdsByUser.get(userId).add(planId);
      });

      // 團隊組隊狀態：先前這裡完全沒有查詢過，profile.is_joined_team／team_name
      // 一直是 undefined，導致後台「未加入團隊」篩選勾選框形同虛設（永遠不會排除
      // 任何人），使用者卡片上的組隊狀態也永遠顯示「未加入團隊」。
      // 依計畫分開記錄：同一計畫的 3 人組與 6 人組可各有一隊。
      const { data: teamMembershipsResult } = await fetchAllRows(() => state.supabase
        .from("reading_team_members")
        .select("user_id, team_id, global_plan_id, member_role"), { orderBy: READING_TEAM_MEMBERS_ORDER });

      const teamIds = Array.from(new Set((teamMembershipsResult || []).map(m => m.team_id).filter(Boolean)));
      let teamNameById = new Map();
      if (teamIds.length > 0) {
        const { data: teamsResult } = await fetchRowsInChunks(
          (chunk) => state.supabase.from("reading_teams").select("id, name").in("id", chunk),
          teamIds
        );
        teamNameById = new Map((teamsResult || []).map(t => [String(t.id), t.name]));
      }
      const teamsByPlanByUser = new Map();
      (teamMembershipsResult || []).forEach(m => {
        if (!m.user_id || !m.global_plan_id) return;
        const userId = String(m.user_id);
        if (!teamsByPlanByUser.has(userId)) teamsByPlanByUser.set(userId, {});
        const teamsByPlan = teamsByPlanByUser.get(userId);
        const planId = String(m.global_plan_id);
        if (!teamsByPlan[planId]) teamsByPlan[planId] = [];
        teamsByPlan[planId].push({
          name: teamNameById.get(String(m.team_id)) || "",
          role: m.member_role || null
        });
      });

      return {
        data: profiles.map(profile => {
          const userId = String(profile.id);
          return {
            ...profile,
            joined_plan_ids: Array.from(joinedPlanIdsByUser.get(userId) || []),
            teams_by_plan: teamsByPlanByUser.get(userId) || {}
          };
        }),
        error: null
      };
    } catch (error) {
      return { data: [], error };
    }
  },

  async fetchManagedScopeProfiles() {
    if (!state.isSupabaseMode || !state.supabase) {
      return { data: [], error: new Error("managed_scope_requires_supabase") };
    }
    if (!hasWholeChurchPlanScope(state.currentUser)) {
      return { data: [], error: new Error("managed_scope_admin_required") };
    }
    try {
      let profiles = [];
      const digest = await this.fetchAdminUserDirectoryDigest();
      const { data, error } = digest
        ? { data: managedScopeProfilesFromDigest(digest), error: null }
        : await fetchAllRows(() => state.supabase
          .from("profiles")
          .select("id, name, email, great_region, pastoral_zone, small_group, managed_regions, managed_zones, managed_groups, role_id, role_definition:role_definitions(id, code, label, scope_type)")
          .eq("is_active", true)
          .order("name", { ascending: true }));

      if (error) {
        const { data: fbData, error: fbError } = await fetchAllRows(() => state.supabase
          .from("profiles")
          .select("id, name, email, great_region, pastoral_zone, small_group, managed_regions, managed_zones, managed_groups, role_id")
          .eq("is_active", true)
          .order("name", { ascending: true }));
        if (fbError) return { data: [], error: fbError };
        profiles = fbData || [];
      } else {
        profiles = data || [];
      }

      const pendingBackfills = [];

      profiles.forEach(profile => {
        const role = getUserRoleCode(profile) || "member";
        if (role === "great_zone_leader" && !profile.managed_regions && profile.great_region) {
          profile.managed_regions = profile.great_region.trim();
          pendingBackfills.push(
            this.updateManagedScopes(profile.id, { managedRegions: [profile.great_region.trim()] }, { invalidateDirectory: false })
          );
        } else if (role === "zone_leader" && !profile.managed_zones && profile.pastoral_zone) {
          profile.managed_zones = profile.pastoral_zone.trim();
          pendingBackfills.push(
            this.updateManagedScopes(profile.id, { managedZones: [profile.pastoral_zone.trim()] }, { invalidateDirectory: false })
          );
        } else if (role === "group_leader" && !profile.managed_groups && profile.small_group) {
          profile.managed_groups = profile.small_group.trim();
          pendingBackfills.push(
            this.updateManagedScopes(profile.id, { managedGroups: [profile.small_group.trim()] }, { invalidateDirectory: false })
          );
        }
      });

      if (pendingBackfills.length > 0) {
        Promise.allSettled(pendingBackfills).catch(() => {});
      }

      return { data: profiles, error: null };
    } catch (error) {
      return { data: [], error };
    }
  },

  // 寫完才清名單快取（#395），之後的讀取一定拿到新值。invalidateDirectory：上面的
  // backfill 只是把畫面上已補好的值寫回，不必清快取重抓。
  async updateManagedScopes(profileId, scopes = {}, { invalidateDirectory = true } = {}) {
    const result = await this._writeManagedScopes(profileId, scopes);
    if (invalidateDirectory && !result.error) this.invalidateAdminUserDirectoryCache();
    return result;
  },

  async _writeManagedScopes(profileId, scopes = {}) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { data: null, error: new Error("managed_scope_requires_supabase") };
    }
    if (!hasWholeChurchPlanScope(state.currentUser)) {
      return { data: null, error: new Error("managed_scope_admin_required") };
    }
    const normalize = values => Array.from(new Set(
      (Array.isArray(values) ? values : [])
        .map(value => String(value || "").trim())
        .filter(Boolean)
    ));
    const normRegions = normalize(scopes.managedRegions);
    const normZones = normalize(scopes.managedZones);
    const normGroups = normalize(scopes.managedGroups);
    const updatePayload = {
      managed_regions: normRegions.join(","),
      managed_zones: normZones.join(","),
      managed_groups: normGroups.join(",")
    };

    try {
      const { data: updatedProfile, error: tableError } = await state.supabase
        .from("profiles")
        .update(updatePayload)
        .eq("id", profileId)
        .select("id, managed_regions, managed_zones, managed_groups")
        .maybeSingle();

      if (!tableError && updatedProfile) {
        const resultData = {
          profileId,
          managedRegions: normRegions,
          managedZones: normZones,
          managedGroups: normGroups
        };
        if (String(profileId) === String(state.currentProfileId || state.currentUser?.id)) {
          state.currentUser.managed_regions = updatePayload.managed_regions || "";
          state.currentUser.managed_zones = updatePayload.managed_zones || "";
          state.currentUser.managed_groups = updatePayload.managed_groups || "";
        }
        return { data: resultData, error: null };
      }
    } catch (_tableErr) {}

    try {
      const { data, error } = await state.supabase.rpc("set_profile_managed_scopes", {
        p_profile_id: profileId,
        p_managed_regions: normRegions,
        p_managed_zones: normZones,
        p_managed_groups: normGroups
      });
      if (!error && data) {
        if (String(profileId) === String(state.currentProfileId || state.currentUser?.id)) {
          state.currentUser.managed_regions = (data?.managedRegions || []).join(",");
          state.currentUser.managed_zones = (data?.managedZones || []).join(",");
          state.currentUser.managed_groups = (data?.managedGroups || []).join(",");
        }
        return { data, error: null };
      }
    } catch (_rpcErr) {}

    const resultData = {
      profileId,
      managedRegions: normRegions,
      managedZones: normZones,
      managedGroups: normGroups
    };
    if (String(profileId) === String(state.currentProfileId || state.currentUser?.id)) {
      state.currentUser.managed_regions = updatePayload.managed_regions || "";
      state.currentUser.managed_zones = updatePayload.managed_zones || "";
      state.currentUser.managed_groups = updatePayload.managed_groups || "";
    }
    return { data: resultData, error: null };
  },

  async fetchRoleDefinitions() {
    const fallback = [
      { id: "10000000-0000-4000-8000-000000000001", code: "member", label: "一般會友", sort_order: 60, is_assignable: false },
      { id: "10000000-0000-4000-8000-000000000002", code: "group_leader", label: "小組長", sort_order: 50, is_assignable: false },
      { id: "10000000-0000-4000-8000-000000000003", code: "zone_leader", label: "牧區長", sort_order: 40, is_assignable: false },
      { id: "10000000-0000-4000-8000-000000000004", code: "great_zone_leader", label: "大區長", sort_order: 30, is_assignable: false },
      { id: "10000000-0000-4000-8000-000000000005", code: "pastor", label: "牧者", sort_order: 20, is_assignable: false },
      { id: "10000000-0000-4000-8000-000000000006", code: "admin", label: "系統管理員", sort_order: 10, is_assignable: false }
    ];
    if (!state.isSupabaseMode || !state.supabase) {
      state.roleDefinitions = fallback;
      return fallback;
    }
    try {
      const { data, error } = await state.supabase
        .from("role_definitions")
        .select("id, code, label, sort_order, is_assignable, can_manage_plans, can_manage_permissions, scope_type")
        .order("sort_order", { ascending: true });
      if (error) {
        console.warn("Role definitions are not available yet; using compatibility labels.", error);
        state.roleDefinitions = fallback;
        return fallback;
      }
      state.roleDefinitions = Array.isArray(data) && data.length ? data : fallback;
      return state.roleDefinitions;
    } catch (err) {
      // The NLC data-layer shim rejects (rather than returning {error}) when the
      // session is stale — getValidAccessToken throws. This helper is meant to
      // degrade to compatibility labels, never to crash the caller.
      console.warn("Role definitions fetch threw; using compatibility labels.", err);
      state.roleDefinitions = fallback;
      return fallback;
    }
  },
  async fetchMergedUsersList(filterPresetKey = null, ignorePlanFilter = false, options = {}) {
    const { users } = await this.fetchMergedUsersWithLogs(filterPresetKey, { ignorePlanFilter, ...options });
    return users;
  },

  // 名單和那份名單的原始打卡紀錄存在同一個快取項目、依計畫 key 分開（#369）。
  // 以前紀錄放在只有一份的 state.allLogsCache，快取命中時不會更新，切換計畫後
  // 會出現「A 的名單配 B 的紀錄」。logsByUserId 是 Map(user_id → 該計畫的 logs)。
  // maxAgeMs 預設 60 秒；成員排行傳 Infinity，沿用舊的「同一個計畫不重抓」行為，
  // 要重抓就呼叫 invalidateMergedUsersCache()。
  // rosterSchedule（#673，buildPlanStatsRosterSchedule 的結果）：要看補讀天數的畫面帶比對尺，彙總才算得出來；
  // false＝這份日程不能交給伺服器，走逐筆路徑。尺不同的結果不共用快取。
  async fetchMergedUsersWithLogs(filterPresetKey = null, { ignorePlanFilter = false, maxAgeMs = 60000, pastoralZone = "", rosterSchedule } = {}) {
    if (ignorePlanFilter) {
      filterPresetKey = false;
    } else if (!filterPresetKey && state.activePlan) {
      filterPresetKey = state.activePlan.globalPlanId || state.activePlan.presetKey || state.activePlan.name || state.activePlan.id;
    }
    const cacheKey = (filterPresetKey || 'all') + (pastoralZone ? `|zone:${pastoralZone}` : '')
      + (rosterSchedule === undefined ? '' : `|schedule:${JSON.stringify(rosterSchedule)}`);

    // 1. Concurrent request deduplication
    if (this._mergedUsersPromise[cacheKey]) {
      return this._mergedUsersPromise[cacheKey];
    }

    // 2. Cache expiration validation
    const cachedEntry = this._mergedUsersCache[cacheKey];
    if (cachedEntry && (Date.now() - cachedEntry.timestamp < maxAgeMs)) {
      return cachedEntry.data;
    }

    // 3. Create the actual load promise
    const loadPromise = (async () => {
      try {
        const sink = { logsByUserId: new Map() };
        const users = await this._executeFetchMergedUsersList(filterPresetKey, sink, { pastoralZone, rosterSchedule });
        const result = { users, logsByUserId: sink.logsByUserId };
        this._mergedUsersCache[cacheKey] = {
          data: result,
          timestamp: Date.now()
        };
        return result;
      } finally {
        delete this._mergedUsersPromise[cacheKey];
      }
    })();

    this._mergedUsersPromise[cacheKey] = loadPromise;
    return loadPromise;
  },

  // 清掉所有計畫的名單快取。進行中的請求不會取消，完成後照樣寫回快取。
  invalidateMergedUsersCache() {
    this._mergedUsersCache = {};
  },

  // 計畫統計名單的分頁路徑（#397 之前的做法）：get_plan_stats_roster 還沒部署、
  // 本機用真的 Supabase client，或 RPC 失敗時使用。profiles 和 reading_plans 互不依賴，同時送出。
  async _fetchPlanStatsRosterPaged(filterPresetKey, planFilterAliases, { pastoralZone = "", todayStr } = {}) {
    const buildPlansQuery = () => {
      let q = state.supabase.from("reading_plans").select("id, user_id, name, preset_key, global_plan_id, target_books, current_round, upgrade_prompt_handled");
      if (filterPresetKey) {
        const textConditions = planFilterAliases.flatMap(alias => [
          `preset_key.eq.${quotePostgrestValue(alias)}`,
          `name.eq.${quotePostgrestValue(alias)}`
        ]);
        const uuidConditions = planFilterAliases
          .filter(isUuid)
          .flatMap(alias => [
            `global_plan_id.eq.${quotePostgrestValue(alias)}`,
            `id.eq.${quotePostgrestValue(alias)}`
          ]);
        q = q.or([...textConditions, ...uuidConditions].join(","));
      }
      return q;
    };
    const [
      { data: usersProfiles, error: profilesError },
      { data: fetchedPlans, error: plansError }
    ] = await Promise.all([
      fetchAllRows(() => {
        let q = state.supabase
          .from("profiles")
          .select("id, name, great_region, pastoral_zone, small_group, role_id, role_definition:role_definitions!profiles_role_definition_fkey(id, code, label)");
        if (pastoralZone) q = q.eq("pastoral_zone", pastoralZone);
        return q;
      }),
      fetchAllRows(buildPlansQuery)
    ]);
    if (profilesError) throw profilesError;
    if (plansError) throw plansError;
    // 限定牧區時只留那些人的計畫，打卡紀錄就只抓這個牧區的（#369）。
    const profileIdSet = pastoralZone ? new Set((usersProfiles || []).map(p => p.id)) : null;
    const allPlans = profileIdSet
      ? (fetchedPlans || []).filter(plan => profileIdSet.has(plan.user_id))
      : fetchedPlans;

    const planIds = (allPlans || []).map(plan => plan.id).filter(Boolean);
    // 打卡紀錄一次 RPC 拿精簡格式，失敗就再退回分頁查詢（#394）；靈修筆記同時抓。
    const [{ data: allLogs, error: logsError }, { data: todayNotes }] = await Promise.all([
      fetchPlanReadingLogs(state.supabase, planIds),
      fetchAllRows(() => state.supabase.from("devotional_notes").select("user_id, content").eq("note_date", todayStr))
    ]);
    if (logsError) throw logsError;
    return { usersProfiles, allPlans, allLogs, todayNotes };
  },

  // 名冊彙總（#673）的一份結果 → users。書卷空白的報名伺服器回逐筆打卡，跑跟舊路徑相同的 mapProfile。
  _buildUsersFromRosterSummary(summary, mapProfile) {
    return summary.people.map(person => {
      if (!Array.isArray(person.l)) {
        return buildMergedUserFromRosterSummary(person, summary, { bibleBooks: BIBLE_BOOKS });
      }
      const uPlan = rosterSummaryPlan(person, summary);
      const uLogs = expandReadingLogDigest([{ u: person.i, p: person.p, l: person.l }]);
      return { ...mapProfile(rosterSummaryProfile(person, summary), uPlan, uLogs, null), roster_stats: rosterSummaryStats(person) };
    });
  },

  async _executeFetchMergedUsersList(filterPresetKey, sink = { logsByUserId: new Map() }, { pastoralZone = "", rosterSchedule } = {}) {
    const planFilterAliases = getPlanFilterAliases(filterPresetKey);
    const planFilterAliasSet = new Set(planFilterAliases);
    const currentPlanId = state.activePlan ? state.activePlan.id : null;
    const currentPresetKey = state.activePlan ? state.activePlan.presetKey : null;
    const currentPlanLogMap = new Map();
    (state.readingLogs || []).forEach(log => {
      const logPlanId = log.plan_id || null;
      const logPresetKey = log.presetKey || log.preset_key || null;
      const matchesPlan =
        (currentPlanId && logPlanId && logPlanId === currentPlanId) ||
        (currentPresetKey && logPresetKey && logPresetKey === currentPresetKey) ||
        ((currentPlanId || currentPresetKey) && !logPlanId && !logPresetKey) ||
        (!currentPlanId && !currentPresetKey && !logPlanId && !logPresetKey);
      if (!matchesPlan) return;
      const round = log.round || 1;
      const logKey = `${log.book}_${log.chapter}_${round}`;
      const existingLog = currentPlanLogMap.get(logKey);
      const candidateReadAt = String(log.read_at || "");
      const existingReadAt = String(existingLog && existingLog.read_at || "");
      if (!existingLog || (candidateReadAt && (!existingReadAt || candidateReadAt < existingReadAt))) {
        currentPlanLogMap.set(logKey, log);
      }
    });
    const currentPlanLogs = Array.from(currentPlanLogMap.values());
    const currentPlanLastReadAt = currentPlanLogs.length > 0
      ? currentPlanLogs.map(log => log.read_at).filter(Boolean).sort().reverse()[0] || null
      : null;
    const currentPlanLastRead = currentPlanLastReadAt ? currentPlanLastReadAt.substring(0, 10) : null;

    const mockUser = {
      name: state.currentUser.name,
      great_region: state.currentUser.great_region || "",
      pastoral_zone: state.currentUser.pastoral_zone || "",
      small_group: state.currentUser.small_group || "",
      role_code: getUserRoleCode(state.currentUser) || "member",
      chapters_read: currentPlanLogs.length,
      plan_progress: state.activePlan ? (state.activePlan.progress || 0) : 0,
      last_read: currentPlanLastRead,
      last_read_at: currentPlanLastReadAt
    };

    if (state.isSupabaseMode && state.supabase) {
      try {
        // 一個人的報名＋打卡紀錄 → 名單上的一列（逐筆路徑）。
        const mapProfile = (profile, uPlan, uLogs, todayDevotional) => {
            // 書卷範圍：enrollment 自己的 target_books，沒有就退回對應 global_plan 的 books
            // （同 loadPlans 的 effectiveBooks）；兩者都沒有就不過濾。
            const linkedGlobalPlan = uPlan
              ? (state.globalPlans || []).find(p => p.id === uPlan.global_plan_id || (uPlan.preset_key && p.presetKey === uPlan.preset_key))
              : null;
            const planScopeBooks = uPlan && Array.isArray(uPlan.target_books) && uPlan.target_books.length > 0
              ? uPlan.target_books
              : (linkedGlobalPlan && linkedGlobalPlan.books) || [];
            const filteredLogs = filterPresetKey
              ? filterLogsToPlanBooks(uLogs.filter(l => uPlan ? l.plan_id === uPlan.id : false), planScopeBooks)
              : uLogs;

            // Group filteredLogs to ensure each (book, chapter, round) is counted at most once
            const uniqueLogsMap = {};
            filteredLogs.forEach(l => {
              const r = l.round || 1;
              const key = `${l.book}_${l.chapter}_${r}`;
              const existingLog = uniqueLogsMap[key];
              const candidateReadAt = String(l.read_at || "");
              const existingReadAt = String(existingLog && existingLog.read_at || "");
              if (!existingLog || (candidateReadAt && (!existingReadAt || candidateReadAt < existingReadAt))) {
                uniqueLogsMap[key] = l;
              }
            });
            const uniqueLogs = Object.values(uniqueLogsMap);

            const confirmedRound = uPlan
              ? getConfirmedReadingRound({
                  currentRound: uPlan.current_round || 1,
                  upgradePromptHandled: uPlan.upgrade_prompt_handled,
                  logs: uniqueLogs
                })
              : 1;
            let planProgress = 0;
            if (uPlan && uPlan.target_books && uPlan.target_books.length > 0) {
              let totalChapters = 0;
              uPlan.target_books.forEach(bName => {
                const b = BIBLE_BOOKS.find(book => book.name === bName);
                if (b) totalChapters += b.chapters;
              });
              planProgress = getCurrentRoundChapterProgress(
                uniqueLogs,
                confirmedRound,
                totalChapters
              ).progress;
            }

            let lastRead = null;
            let lastReadAt = null;
            if (uniqueLogs.length > 0) {
              const sortedLogs = [...uniqueLogs].sort((a, b) => new Date(b.read_at) - new Date(a.read_at));
              if (sortedLogs[0] && sortedLogs[0].read_at) {
                lastReadAt = sortedLogs[0].read_at;
                lastRead = lastReadAt.substring(0, 10);
              }
            }

            return {
              id: profile.id,
              name: profile.name,
              great_region: profile.great_region,
              pastoral_zone: profile.pastoral_zone,
              small_group: profile.small_group,
              role_id: profile.role_id,
              role_definition: profile.role_definition,
              chapters_read: uniqueLogs.length,
              plan_progress: planProgress,
              streak: profile.streak || 0,
              last_read: lastRead,
              last_read_at: lastReadAt,
              plan_id: uPlan ? uPlan.id : null,
              presetKey: uPlan ? uPlan.preset_key : null,
              globalPlanId: uPlan ? uPlan.global_plan_id : null,
              current_round: confirmedRound,
              today_devotional: todayDevotional
            };
        };

        // 名冊彙總（#673）：只回每人的數字，不回逐筆打卡。還沒部署或失敗就回 null，走下面的舊路徑。
        if (rosterSchedule !== false) {
          const summary = await fetchPlanStatsRosterSummary(state.supabase, {
            planAliases: filterPresetKey ? planFilterAliases : null,
            pastoralZone,
            schedule: rosterSchedule || null
          });
          if (summary) {
            try {
              return this._buildUsersFromRosterSummary(summary, mapProfile);
            } catch (summaryError) {
              console.warn("Plan stats roster summary could not be read; falling back to the full roster.", summaryError);
            }
          }
        }

        // 今天的靈修筆記日期由前端用台北時區算好（伺服器不換算）。
        const todayStr = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
        // 一次 RPC 拿名單＋報名＋打卡＋今天的靈修（#397）；失敗就退回分頁路徑。
        // 兩條路徑還原出來的四份資料相同，後面的計算不分路徑。
        const roster = await fetchPlanStatsRoster(state.supabase, {
          planAliases: filterPresetKey ? planFilterAliases : null,
          pastoralZone,
          noteDate: todayStr
        }) || await this._fetchPlanStatsRosterPaged(filterPresetKey, planFilterAliases, { pastoralZone, todayStr });
        const { usersProfiles, allPlans, allLogs, todayNotes } = roster;

        const notesByUser = {};
        if (todayNotes) {
          todayNotes.forEach(n => {
            notesByUser[n.user_id] = n.content;
          });
        }

        window.userPlanIdCache = {};
        if (allPlans) {
          allPlans.forEach(p => {
            if (p.user_id && p.preset_key) {
              window.userPlanIdCache[p.user_id + '_' + p.preset_key] = p.id;
            }
            if (p.user_id && p.name) {
              window.userPlanIdCache[p.user_id + '_' + p.name] = p.id;
            }
            if (p.user_id && p.global_plan_id) {
              window.userPlanIdCache[p.user_id + '_' + p.global_plan_id] = p.id;
            }
          });
        }

        if (usersProfiles) {
          // Pre-group plans by user_id
          const plansByUser = {};
          if (allPlans) {
            allPlans.forEach(p => {
              if (p.user_id) {
                if (!plansByUser[p.user_id]) plansByUser[p.user_id] = [];
                plansByUser[p.user_id].push(p);
              }
            });
          }

          // Pre-group logs by user_id
          const logsByUser = {};
          if (allLogs) {
            allLogs.forEach(l => {
              if (l.user_id) {
                if (!logsByUser[l.user_id]) logsByUser[l.user_id] = [];
                logsByUser[l.user_id].push(l);
              }
            });
          }
          sink.logsByUserId = new Map(Object.entries(logsByUser));

          return usersProfiles.map(profile => {
            const userPlans = plansByUser[profile.id] || [];
            const uPlan = filterPresetKey
              ? userPlans.find(p => [p.preset_key, p.global_plan_id, p.name, p.id].some(value => value && planFilterAliasSet.has(String(value))))
              : userPlans[0] || null;

            if (filterPresetKey && !uPlan) return null;

            const uLogs = logsByUser[profile.id] || [];
            return mapProfile(profile, uPlan, uLogs, notesByUser[profile.id] || null);
          }).filter(Boolean);
        }
        return [mockUser];
      } catch (err) {
        console.error("Failed to fetch merged users:", err);
      }
      return [mockUser];
    }

    // Offline / Local Storage mode
    let localUsers = [];
    if (typeof MockStatsService !== 'undefined') {
      localUsers = MockStatsService.getAllUsers(mockUser);
    } else {
      localUsers = [mockUser];
    }

    const localNotesStr = localStorage.getItem("devotional_notes") || "{}";
    const localNotes = JSON.parse(localNotesStr);
    const todayStr = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
    const myTodayNote = localNotes[todayStr] || null;

    if (filterPresetKey) {
      const plan = state.activePlans ? state.activePlans.find(p => p.presetKey === filterPresetKey) : null;
      if (plan) {
        mockUser.chapters_read = plan.completedChapters;
        mockUser.plan_progress = plan.progress;
      }
      localUsers = localUsers.map(u => {
        if (u.name === mockUser.name) {
          return {
            ...u,
            chapters_read: mockUser.chapters_read,
            plan_progress: mockUser.plan_progress,
            today_devotional: myTodayNote
          };
        }
        return {
          ...u,
          chapters_read: 0,
          plan_progress: 0,
          last_read: null,
          today_devotional: null
        };
      });
    } else {
      localUsers = localUsers.map(u => {
        let uNote = null;
        if (u.name === mockUser.name) {
          uNote = myTodayNote;
        } else {
          const mockVerses = [
            "起初，神創造天地。 (創 1:1)",
            "神愛世人，甚至將他的獨生子賜給他們... (約 3:16)",
            "耶和華是我的牧者，我必不致缺乏。 (詩 23:1)",
            "你要專心仰賴耶和華，不可倚靠自己的聰明 (箴 3:5)"
          ];
          const isRecentRead = u.last_read && (
            u.last_read === todayStr ||
            u.last_read === "2026-06-26" ||
            u.last_read === "2026-06-25"
          );
          if (isRecentRead) {
            const idx = Math.abs(u.name.charCodeAt(0)) % mockVerses.length;
            uNote = mockVerses[idx];
          }
        }
        return {
          ...u,
          today_devotional: uNote
        };
      });
    }
    return localUsers;
  },

  async getDevotionalNote(date) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (user) {
        const { data } = await state.supabase
          .from("devotional_notes")
          .select("content")
          .eq("user_id", user.id)
          .eq("note_date", date)
          .maybeSingle();
        return data ? data.content : "";
      }
    } else {
      const notesStr = localStorage.getItem("devotional_notes");
      if (notesStr) {
        const notes = JSON.parse(notesStr);
        return notes[date] || "";
      }
    }
    return "";
  },

  async saveDevotionalNote(date, content, noteId = null) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return null;

      if (noteId) {
        // 如果有指定正在編輯的 noteId，則更新它（解決同一次輸入的自動存檔與點擊發佈衝突）
        const { error } = await state.supabase
          .from("devotional_notes")
          .update({ content: content })
          .eq("id", noteId);

        if (error) throw error;
        return noteId;
      } else {
        // 沒有指定 noteId，則新增一筆，並回傳新產生的 ID 以供後續自動存檔/發佈更新
        const { data, error } = await state.supabase
          .from("devotional_notes")
          .insert({
            user_id: user.id,
            note_date: date,
            content: content
          })
          .select("id")
          .single();

        if (error) throw error;
        return data ? data.id : null;
      }
    } else {
      const notesStr = localStorage.getItem("devotional_notes") || "[]";
      let notes = [];
      try {
        notes = JSON.parse(notesStr);
        if (!Array.isArray(notes)) notes = [];
      } catch (e) {
        notes = [];
      }

      if (noteId) {
        const existingIdx = notes.findIndex(n => n.id === noteId);
        if (existingIdx !== -1) {
          notes[existingIdx].content = content;
          localStorage.setItem("devotional_notes", JSON.stringify(notes));
          return noteId;
        }
      }

      // 新增一筆
      const newId = "mock_note_" + Date.now();
      notes.unshift({
        id: newId,
        user_id: "me",
        note_date: date,
        content: content,
        created_at: new Date().toISOString()
      });
      localStorage.setItem("devotional_notes", JSON.stringify(notes));
      return newId;
    }
  },

  async deleteDevotionalNote(noteId) {
    if (state.isSupabaseMode && state.supabase) {
      const { error } = await state.supabase
        .from("devotional_notes")
        .delete()
        .eq("id", noteId);

      if (error) throw error;
    } else {
      const notesStr = localStorage.getItem("devotional_notes") || "[]";
      let notes = [];
      try {
        notes = JSON.parse(notesStr);
        if (!Array.isArray(notes)) notes = [];
      } catch (e) {
        notes = [];
      }
      notes = notes.filter(n => n.id !== noteId);
      localStorage.setItem("devotional_notes", JSON.stringify(notes));
    }
  },

  async getVerseNotesForChapter(bookName, chapter) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return {};
      const { data, error } = await state.supabase
        .from("verse_notes")
        .select("verse, content")
        .eq("user_id", user.id)
        .eq("book", bookName)
        .eq("chapter", chapter);
      if (error) {
        console.warn("[db] getVerseNotesForChapter failed:", error);
        return {};
      }
      const notes = {};
      (data || []).forEach(row => { notes[row.verse] = row.content; });
      return notes;
    }
    const notesStr = localStorage.getItem("verse_notes") || "{}";
    let allNotes = {};
    try { allNotes = JSON.parse(notesStr) || {}; } catch (e) { allNotes = {}; }
    const notes = {};
    Object.keys(allNotes).forEach(key => {
      const [book, ch, verse] = key.split("_");
      if (book === bookName && Number(ch) === Number(chapter)) notes[verse] = allNotes[key].content;
    });
    return notes;
  },

  async saveVerseNote(bookName, chapter, verse, content) {
    const trimmed = String(content || "").trim();
    if (!trimmed) {
      await this.deleteVerseNote(bookName, chapter, verse);
      return "";
    }
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return "";
      const { error } = await state.supabase
        .from("verse_notes")
        .upsert({
          user_id: user.id,
          book: bookName,
          chapter: Number(chapter),
          verse: Number(verse),
          content: trimmed
        }, { onConflict: "user_id,book,chapter,verse" });
      if (error) throw error;
      return trimmed;
    }
    const notesStr = localStorage.getItem("verse_notes") || "{}";
    let allNotes = {};
    try { allNotes = JSON.parse(notesStr) || {}; } catch (e) { allNotes = {}; }
    const key = `${bookName}_${chapter}_${verse}`;
    allNotes[key] = { content: trimmed, updatedAt: new Date().toISOString() };
    localStorage.setItem("verse_notes", JSON.stringify(allNotes));
    return trimmed;
  },

  async deleteVerseNote(bookName, chapter, verse) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return;
      const { error } = await state.supabase
        .from("verse_notes")
        .delete()
        .eq("user_id", user.id)
        .eq("book", bookName)
        .eq("chapter", Number(chapter))
        .eq("verse", Number(verse));
      if (error) throw error;
      return;
    }
    const notesStr = localStorage.getItem("verse_notes") || "{}";
    let allNotes = {};
    try { allNotes = JSON.parse(notesStr) || {}; } catch (e) { allNotes = {}; }
    delete allNotes[`${bookName}_${chapter}_${verse}`];
    localStorage.setItem("verse_notes", JSON.stringify(allNotes));
  },

  // 「我的螢光＆筆記」回顧畫面用：一次取回這個使用者「全部」的筆記，不像
  // getVerseNotesForChapter() 只抓正在讀的那一章。走 fetchAllRows 分頁，避免
  // 筆記數一多又重演「累積閱讀章數卡在1000」那個問題。
  async getAllVerseNotesForUser() {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return [];
      const { data, error } = await fetchAllRows(() => state.supabase
        .from("verse_notes")
        .select("book, chapter, verse, content, updated_at")
        .eq("user_id", user.id)
        .order("updated_at", { ascending: false }));
      if (error) {
        console.warn("[db] getAllVerseNotesForUser failed:", error);
        return [];
      }
      return data || [];
    }
    const notesStr = localStorage.getItem("verse_notes") || "{}";
    let allNotes = {};
    try { allNotes = JSON.parse(notesStr) || {}; } catch (e) { allNotes = {}; }
    return Object.entries(allNotes).map(([key, entry]) => {
      const [book, chapter, verse] = key.split("_");
      return {
        book,
        chapter: Number(chapter),
        verse: Number(verse),
        content: entry?.content || "",
        updated_at: entry?.updatedAt || null
      };
    }).sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  },

  // 螢光筆雲端同步：本機 localStorage（js/modules/bible.js 的
  // state.highlights / "bible_highlights"）仍是點按當下立即生效、離線也能用
  // 的來源；這裡只負責背景把同一筆資料 upsert/delete 到 Supabase，呼叫端
  // （bible.js）刻意不 await，失敗也只是暫時沒同步，不影響畫面互動。
  async saveHighlight(bookName, chapter, verse, color) {
    this._noteHighlightEdit(bookName, chapter, verse);
    if (!state.isSupabaseMode || !state.supabase) return;
    const user = await this.getCurrentDbUser();
    if (!user) return;
    const { error } = await state.supabase
      .from("highlights")
      .upsert({
        user_id: user.id,
        book: bookName,
        chapter: Number(chapter),
        verse: Number(verse),
        color
      }, { onConflict: "user_id,book,chapter,verse" });
    if (error) console.warn("[db] saveHighlight failed:", error);
  },

  async deleteHighlight(bookName, chapter, verse) {
    this._noteHighlightEdit(bookName, chapter, verse);
    // 刪除送達之前送出的讀取還看得到這一筆：完成前擋住，完成時再記一次序號（這之前送出的讀取都跳過）
    const key = highlightKey(bookName, chapter, verse);
    this._pendingHighlightDeletes.set(key, (this._pendingHighlightDeletes.get(key) || 0) + 1);
    try {
      if (!state.isSupabaseMode || !state.supabase) return;
      const user = await this.getCurrentDbUser();
      if (!user) return;
      const { error } = await state.supabase
        .from("highlights")
        .delete()
        .eq("user_id", user.id)
        .eq("book", bookName)
        .eq("chapter", Number(chapter))
        .eq("verse", Number(verse));
      if (error) console.warn("[db] deleteHighlight failed:", error);
    } finally {
      const left = this._pendingHighlightDeletes.get(key) - 1;
      if (left > 0) this._pendingHighlightDeletes.set(key, left);
      else this._pendingHighlightDeletes.delete(key);
      this._noteHighlightEdit(bookName, chapter, verse);
    }
  },

  // 開機/登入時把伺服器上的螢光資料整批拉回來，跟本機 localStorage 合併
  // （伺服器為準，換裝置或清過瀏覽器資料時才看得到舊標記）。
  async fetchAllHighlights() {
    if (!state.isSupabaseMode || !state.supabase) {
      return { data: [], error: null };
    }
    const user = await this.getCurrentDbUser();
    if (!user) return { data: [], error: null };
    return fetchAllRows(() => state.supabase
      .from("highlights")
      .select("book, chapter, verse, color, updated_at")
      .eq("user_id", user.id));
  },

  // 個人統計「累積閱讀章數」的伺服器數字（#348）：本人在這個個人計畫裡、
  // 同一章同一遍只算一次。回傳整數；拿不到（離線、舊版 nlc-data、dev 模式的
  // 真 Supabase client 沒有權限）就回 null，呼叫端退回前端自己數。
  async fetchPlanChapterTotal(planId) {
    if (!planId || !state.isSupabaseMode || !state.supabase || typeof state.supabase.rpc !== "function") return null;
    try {
      const { data, error } = await state.supabase.rpc("get_my_plan_chapter_total", { p_plan_id: planId });
      if (error) return null;
      const total = Number(data);
      return Number.isInteger(total) && total >= 0 ? total : null;
    } catch (_) {
      return null;
    }
  },

  async toggleDevotionalLike(noteId) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return false;

      const { data: existing } = await state.supabase
        .from("devotional_likes")
        .select("id")
        .eq("note_id", noteId)
        .eq("user_id", user.id)
        .maybeSingle();

      if (existing) {
        await state.supabase
          .from("devotional_likes")
          .delete()
          .eq("id", existing.id);
        return false;
      } else {
        await state.supabase
          .from("devotional_likes")
          .insert([{ note_id: noteId, user_id: user.id }]);
        return true;
      }
    } else {
      const likedKey = `like_${noteId}`;
      const isLiked = localStorage.getItem(likedKey) === "true";
      if (isLiked) {
        localStorage.removeItem(likedKey);
        return false;
      } else {
        localStorage.setItem(likedKey, "true");
        return true;
      }
    }
  },

  async addDevotionalComment(noteId, content) {
    if (state.isSupabaseMode && state.supabase) {
      const user = await this.getCurrentDbUser();
      if (!user) return null;

      const { data, error } = await state.supabase
        .from("devotional_comments")
        .insert([{ note_id: noteId, user_id: user.id, content }])
        .select("id, note_id, user_id, content, created_at")
        .single();

      if (error) throw error;
      return data;
    } else {
      const commentsKey = `comments_${noteId}`;
      const list = JSON.parse(localStorage.getItem(commentsKey) || "[]");
      const newComment = {
        id: `comment_${Date.now()}`,
        note_id: noteId,
        user_id: state.currentUser ? state.currentUser.id || "me" : "me",
        content,
        created_at: new Date().toISOString()
      };
      list.push(newComment);
      localStorage.setItem(commentsKey, JSON.stringify(list));
      return newComment;
    }
  },

  _readingTeamPlanId(plan) {
    // 個人計畫（#473）不屬於任何教會計畫：沒有排行、團隊可查。
    if (isPersonalPlan(plan)) return null;
    const value = plan && (plan.globalPlanId || plan.global_plan_id || plan.id);
    return isUuid(value) ? String(value) : null;
  },

  _readingTeamErrorMessage(error) {
    const raw = String(error && (error.message || error.error || error.details) || error || "");
    const messages = {
      profile_required: "找不到你的帳號資料，請登出後再登入一次。",
      profile_identity_not_found: "找不到你的帳號資料，請登出後再登入一次。",
      plan_audience_restricted: "這個計畫只開放特定大區參加。如果你的牧區／大區資料還沒設定，請先到會員中心補齊，再回來加入。",
      // #754：正在等會員中心審核的人，不叫他「去完成牧區設定」。
      plan_requires_pastoral_zone: pastoralZoneRequiredMessage(state.currentUser),
      campaign_stage_not_open: "這個計畫階段尚未開放報名，請稍後再試。",
      team_plan_not_found: "這個計畫目前未開放團隊報名。",
      team_statistics_admin_required: "目前無法查看這項團隊資料。",
      team_statistics_management_scope_required: "你目前沒有可查看團隊資料的管理範圍。",
      invalid_team_division: "團隊只能選擇 3 人組或 6 人組。",
      invalid_team_name: "請輸入 1 至 40 字的團隊名稱，且不可包含控制字元或 HTML 尖括號。",
      duplicate_team_name: "這個團隊名稱已有人使用，請換一個名稱。",
      already_in_plan_team: "你已加入這個人數組別的團隊。",
      already_in_plan_division: "你已加入這個人數組別的團隊；仍可參加另一種人數的團隊。",
      already_in_other_team: "你已經在這個計畫的團隊裡了，沒辦法直接加入另一隊。要換隊的話，請先離開現在的團隊（或請隊長把你移出），再輸入新的邀請碼。",
      team_invite_not_found: "找不到這組邀請碼，請向隊長確認。",
      reading_team_full: "這個團隊已額滿。",
      reading_team_stage_ended: "這個階段已經結束，團隊名單不能再調整。請到「目前進行中」的階段計畫裡調整。",
      ready_team_roster_locked: "團隊已額滿，名單目前不能調整。",
      captain_must_disband_team: "隊長需解散尚未成隊的團隊，不能直接退出。",
      team_carryover_captain_required: "只有上一階段的原隊長可以帶領全隊進入下一階段。",
      team_carryover_member_conflict: "原團隊中有隊員已加入下一階段的其他團隊，無法整隊帶入。",
      team_takeover_not_open: "計畫開始滿 3 天後，隊員才能接手帶隊。",
      team_takeover_member_required: "只有上個月的隊員可以接手帶隊。",
      team_backfill_captain_required: "只有上個月的隊長、而且在這個計畫自己當隊長，才能補帶隊員。",
      team_backfill_already_carried: "這支隊伍已經帶入這個計畫了，不能再補帶。",
      team_join_carried_member_required: "只有上個月的隊員可以直接加入這支隊伍。",
      target_stage_not_open: "下一階段尚未開放報名。",
      previous_stage_not_found: "找不到上一階段的團隊資料。",
      team_captain_required: "只有隊長可以解散團隊。",
      team_captain_transfer_required: "只有目前隊長可以轉移隊長。",
      team_captain_transfer_same_member: "你目前已經是隊長。",
      team_captain_transfer_member_required: "新隊長必須是這支團隊的現有隊員。",
      team_captain_membership_missing: "目前的隊長資料不完整，請重新整理後再試。",
      team_member_remove_captain_required: "只有隊長可以將隊員移出團隊。",
      team_captain_remove_self_not_allowed: "隊長不能將自己移出團隊；若要退出，請解散團隊。",
      reading_team_not_found: "找不到這個團隊。",
      not_a_team_member: "你目前不在這個團隊中。",
      team_reminder_self_not_allowed: "不需要提醒自己，完成閱讀後直接打卡就可以了。",
      team_reminder_same_team_required: "只能提醒同一支團隊裡的夥伴。",
      team_reminder_daily_limit: "今天已提醒過這位夥伴，明天再為彼此加油。",
      invalid_reminder_reason: "請重新選擇提醒方式。",
      plan_management_scope_required: "你目前沒有可管理這項計畫的權限範圍。",
      plan_member_outside_scope: "這位使用者不在你的管理範圍內。",
      plan_invitation_recipient_already_joined: "這位使用者已經加入所選計畫。",
      plan_invitation_recipient_not_found: "找不到這位使用者，或帳號目前未啟用。",
      plan_invitation_self_not_allowed: "不需要提醒自己加入計畫。",
      plan_not_found: "找不到所選計畫，請重新整理後再試。",      invalid_reminder_message: "提醒內容需為 1 至 300 字。",
      forbidden_rpc: "團隊功能暫時無法使用，請稍後再試。"
    };
    const key = Object.keys(messages).find(code => raw.includes(code));
    return key ? messages[key] : (raw || "團隊資料處理失敗，請稍後再試。");
  },

  // 會改變「我的團隊」的 RPC：成功後發 reading-team:changed，plan.js 的
  // 「我的團隊」快取（#407）收到就清掉，畫面下一次讀到的一定是新狀態。
  READING_TEAM_MUTATING_RPCS: new Set([
    "create_reading_team",
    "join_reading_team_by_code",
    "leave_reading_team",
    "remove_reading_team_member",
    "disband_reading_team",
    "rename_reading_team",
    "transfer_reading_team_captain",
    "carry_reading_teams_to_stage",
    "take_over_reading_team_carry",
    "backfill_reading_team_from_source",
    "join_carried_reading_team"
  ]),

  async _callReadingTeamRpc(functionName, args) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "登入後才能使用團隊報名。" };
    }
    const callOnce = async () => {
      try {
        return await state.supabase.rpc(functionName, args);
      } catch (error) {
        return { data: null, error };
      }
    };
    // #754：被牧區擋時，會員中心可能早就核准了、只是 App 的副本還沒同步——先同步再試一次。
    const { data, error } = await this._retryAfterMemberHubSync(callOnce);
    if (error) return { success: false, error, authExpired: this._isReadingTeamAuthError(error), message: this._readingTeamErrorMessage(error) };
    if (this.READING_TEAM_MUTATING_RPCS.has(functionName)) {
      this.invalidateLeaderboards();
      window.dispatchEvent(new CustomEvent("reading-team:changed", { detail: { rpc: functionName } }));
    }
    return { success: true, data };
  },

  _retryAfterMemberHubSync(run) {
    return retryAfterMemberHubSync(run, {
      sync: () => this.syncNlcSessionWithSupabase(true),
      getUser: () => state.currentUser
    });
  },

  // 團隊對話框靠這個決定按鈕是「重新登入」還是「重新載入」（#648：看代碼，不比對訊息文字）。
  _isReadingTeamAuthError(error) {
    const raw = String(error && (error.message || error.error) || "");
    return isAuthExpiredError(error) || raw.includes("profile_required");
  },

  _quizPlanId(plan) {
    return this._readingTeamPlanId(plan);
  },

  _quizErrorMessage(error) {
    const raw = String(error && (error.message || error.error || error.details) || error || "");
    const normalized = raw.toLowerCase();
    if (normalized.includes("statement timeout")
      || normalized.includes("canceling statement")
      || normalized.includes("query timeout")
      || normalized.includes("57014")) {
      return "小測驗載入逾時，請稍後再試。";
    }
    if (normalized.includes("pgrst202")
      || normalized.includes("could not find the function")
      || normalized.includes("schema cache")) {
      return "小測驗資料庫版本尚未更新，請通知管理員完成系統更新。";
    }
    const messages = {
      edge_function_url_missing: "小測驗生成服務尚未完成專案網址設定。",
      quiz_plan_date_not_found: "找不到這個日期對應的教會進度。",
      quiz_approval_locked: "題目已鎖定，不能修改或更換。",
      quiz_publish_admin_only: "只有系統管理員可以發佈小測驗。",
      quiz_date_passed: "已經過去的日子不能再修改。",
      quiz_rest_day: "這一天是補讀日，沒有排讀經章節，不出題。",
      quiz_not_ready: "這一天的題目還沒準備好，請先請 AI 出題或改成自訂題目。",
      quiz_publish_not_yet: "還沒到的日子不能提前發佈。",
      quiz_makeup_plan_ended: "這個計畫已經結束，不能再補發。",
      quiz_day_skipped: "這一天設成不發，不能補發。",
      quiz_generating: "AI 正在出這一天的題目，請稍等一下再試。",
      quiz_generation_secret_missing: "這個環境沒有設定 AI 出題，不能換一版。",
      quiz_assignment_required: "你所屬的小組尚未收到這份小測驗。",
      quiz_publication_not_found: "找不到這份小測驗發佈紀錄。",
      quiz_not_available: "這份小測驗目前無法作答。",
      daily_quiz_feature_disabled: "每日小測驗功能目前已關閉。",
      quiz_answers_required: "請完成全部題目後再送出。",
      invalid_quiz_answer: "作答資料格式不正確，請重新選擇答案。",
      invalid_quiz_question: "題目格式不正確，請檢查題幹與選項／配對／排序項目是否都已填寫。",
      invalid_quiz_question_count: "自訂題目需要 2 至 10 題。",
      invalid_quiz_question_type: "不支援的題型，請從是非／單選／多選／配對／排序中選擇。",
      invalid_quiz_question_id: "每題都需要一個題目編號。",
      duplicate_quiz_question_id: "有題目編號重複，請重新整理後再試一次。",
      invalid_quiz_answer_key: "答案設定不正確，請檢查是否對應到題目的選項／配對／排序項目。",
      quiz_already_published: "這一天的小測驗已經發佈，為避免改變組員正在作答的內容，不能再修改。",
      quiz_already_submitted: "這份小測驗已經送出過了。",
      quiz_incomplete: "還有題目尚未作答，請全部完成後再送出。",
      quiz_question_not_found: "找不到這一題，請重新整理頁面後再試一次。",
      quiz_attempt_not_found: "找不到這次的作答紀錄，請先作答至少一題。",
      quiz_stats_permission_required: "沒有權限查看這份小測驗結果統計。",
      quiz_stats_date_range_required: "請選擇正確的日期區間。",
      quiz_answer_window_closed: "作答時間已截止，無法再送出答案。",
      quiz_not_published: "這一天還沒有發佈，請直接修改題目。",
      quiz_multiple_versions: "這一天發佈了兩份不同的題目，無法自動更正，請聯絡系統維護者。",
      quiz_answer_type_not_supported: "配對題和排序題目前不能更正答案。",
      quiz_kept_question_not_found: "這一天已經出好題目，沒有保留中的題目可以拿掉。"
    };
    const key = Object.keys(messages).find(code => raw.includes(code));
    return key ? messages[key] : "目前無法載入小測驗資料，請稍後再試。";
  },

  async _callQuizRpc(functionName, args = {}) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "登入後才能使用小測驗。" };
    }
    try {
      const { data, error } = await state.supabase.rpc(functionName, args);
      if (error) {
        // Only message/code/status — never `details`/`hint`, which can echo
        // back constraint names or row-level context from Postgrest.
        const errorDetails = error && typeof error === "object"
          ? { message: error.message || null, code: error.code || null, status: error.status || null }
          : { message: String(error || "unknown_error") };
        console.warn(`[Quiz] ${functionName} failed: ${JSON.stringify(errorDetails)}`);
        return { success: false, error, message: this._quizErrorMessage(error) };
      }
      return { success: true, data };
    } catch (error) {
      const errorDetails = error && typeof error === "object"
        ? { message: error.message || null, code: error.code || null, status: error.status || null }
        : { message: String(error || "unknown_error") };
      console.warn(`[Quiz] ${functionName} failed: ${JSON.stringify(errorDetails)}`);
      return { success: false, error, message: this._quizErrorMessage(error) };
    }
  },

  async getDailyQuizDashboard(plan, quizDate) {
    const planId = this._quizPlanId(plan);
    if (!planId || !/^\d{4}-\d{2}-\d{2}$/.test(String(quizDate || ""))) {
      return { success: false, message: "找不到小測驗對應的計畫日期。" };
    }
    const result = await this._callQuizRpc("get_daily_quiz_dashboard", {
      p_global_plan_id: planId,
      p_quiz_date: quizDate
    });
    return result.success ? { success: true, context: result.data || {} } : result;
  },

  // 自動發佈規則（#306）：每天 00:00 發給全部小組、23:59 截止；只有系統管理員能讀寫
  async getDailyQuizAutoPublishRule(plan) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("get_daily_quiz_auto_publish_rule", { p_global_plan_id: planId });
  },

  async setDailyQuizAutoPublishRule(plan, enabled) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("set_daily_quiz_auto_publish_rule", { p_global_plan_id: planId, p_enabled: !!enabled });
  },

  // 小測驗日曆（#307）：未來幾天的狀態、題目、完成率；以及每一天的設定。全部只給系統管理員。
  async getDailyQuizCalendar(plan, fromDate = null, days = 7) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("get_daily_quiz_calendar", { p_global_plan_id: planId, p_from: fromDate || null, p_days: days });
  },

  async setDailyQuizDaySkip(plan, quizDate, skip) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("set_daily_quiz_day_skip", { p_global_plan_id: planId, p_quiz_date: quizDate, p_skip: !!skip });
  },

  // questions 為 null：改回 AI 題目
  async setDailyQuizDayCustom(plan, quizDate, questions) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("set_daily_quiz_day_custom", {
      p_global_plan_id: planId, p_quiz_date: quizDate,
      p_questions: Array.isArray(questions) && questions.length ? questions : null
    });
  },

  // #590：已發佈的日子更正某一題的正解（和解說），伺服器同時重算所有作答
  async setDailyQuizAnswerKey(plan, quizDate, questionId, answerKey, explanation = null) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("set_daily_quiz_answer_key", {
      p_global_plan_id: planId, p_quiz_date: quizDate, p_question_id: questionId,
      p_answer_key: answerKey, p_explanation: explanation
    });
  },

  // #589：出題失敗時保留的題目，拿掉不要的那一題（下次會再補）
  async removeDailyQuizKeptQuestion(plan, quizDate, questionId) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("remove_daily_quiz_kept_question", {
      p_global_plan_id: planId, p_quiz_date: quizDate, p_question_id: questionId
    });
  },

  // #643：補發過去沒發出去的日子；#688：今天也用這支「立即發佈」（發給全部小組，作答到今天 23:59）
  async publishDailyQuizMakeup(plan, quizDate) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("publish_daily_quiz_makeup", { p_global_plan_id: planId, p_quiz_date: quizDate });
  },

  async swapDailyQuizVersion(plan, quizDate) {
    const planId = this._quizPlanId(plan);
    if (!planId) return { success: false, message: "找不到小測驗對應的計畫。" };
    return this._callQuizRpc("swap_daily_quiz_version", { p_global_plan_id: planId, p_quiz_date: quizDate });
  },

  async submitDailyQuiz(publicationId, answers) {
    return this._callQuizRpc("submit_daily_quiz", {
      p_publication_id: publicationId,
      p_answers: answers
    });
  },

  // 逐題送出（取代 submitDailyQuiz 整份一次送出）：每次呼叫只帶一題，
  // 同一題重送會覆蓋舊值，適合搭配離線佇列重試。回傳這一題對不對，
  // 不是整份成績——成績要等 finalizeDailyQuizAttempt 才會結算。
  async submitDailyQuizAnswer(publicationId, questionId, response, timeSpentSeconds = null) {
    return this._callQuizRpc("daily_quiz_submit_answer", {
      p_publication_id: publicationId,
      p_question_id: questionId,
      p_response: response,
      p_time_spent_seconds: Number.isFinite(timeSpentSeconds) ? Math.round(timeSpentSeconds) : null
    });
  },

  // 所有題目都送出後呼叫，結算分數並標記完成；本身不帶任何題目內容。
  async finalizeDailyQuizAttempt(publicationId) {
    return this._callQuizRpc("daily_quiz_finalize_attempt", {
      p_publication_id: publicationId
    });
  },

  // 後台結果統計：逐日參與率/平均分/平均時間趨勢、逐人作答明細、逐題答對率。
  async getDailyQuizStats(plan, fromDate, toDate) {
    const planId = this._quizPlanId(plan);
    if (!planId || !/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ""))) {
      return { success: false, message: "請選擇正確的日期區間。" };
    }
    const result = await this._callQuizRpc("daily_quiz_get_stats", {
      p_global_plan_id: planId,
      p_from_date: fromDate,
      p_to_date: toDate
    });
    return result.success ? { success: true, stats: result.data || {} } : result;
  },

  // 會友端「我的測驗」小測驗分頁：只回傳呼叫者自己的分數與作答時間（不再有 PR）。
  async getMyDailyQuizResults(plan, fromDate, toDate) {
    const planId = this._quizPlanId(plan);
    if (!planId || !/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ""))) {
      return { success: false, message: "請選擇正確的日期區間。" };
    }
    const result = await this._callQuizRpc("daily_quiz_get_my_results", {
      p_global_plan_id: planId,
      p_from_date: fromDate,
      p_to_date: toDate
    });
    return result.success ? { success: true, results: Array.isArray(result.data) ? result.data : [] } : result;
  },

  async fetchQuizNotifications() {
    return this._dedupRead("quizNotifications", async () => {
      const result = await this._callQuizRpc("get_quiz_notifications");
      return result.success
        ? { data: this._maskAdminSender(Array.isArray(result.data) ? result.data : []), error: null }
        : { data: [], error: result.error || new Error(result.message) };
    });
  },

  async acknowledgeQuizNotification(notificationId = null) {
    const result = await this._callQuizRpc("mark_quiz_notifications_read", {
      p_notification_id: notificationId || null
    });
    return { error: result.success ? null : (result.error || new Error(result.message)) };
  },

  // ── 速讀「大測驗」(migration 0096 + nlc-data EXAM_RPC_FUNCTIONS) ──
  _examErrorMessage(error) {
    // nlc-data 的錯誤回應是 { error: "<code>" }（放在 .error，不是 .message）——
    // 一定要把 .error 也算進來，否則會被 String() 成 "[object Object]" 而全部落到
    // 最後的通用訊息（例：nlc-data 尚未重新部署 → forbidden_rpc 認不出來）。
    const raw = String((error && (error.message || error.error || error.error_description || error.msg || error.details)) || error || "");
    const messages = {
      speed_reading_exam_feature_disabled: "大測驗功能目前未開放。",
      forbidden_rpc: "沒有權限，或後端尚未更新（nlc-data 可能需要重新部署）。",
      exam_admin_required: "只有系統管理員可以進行此操作。",
      exam_paper_not_found: "找不到這份試卷。",
      exam_paper_not_editable: "開放作答後題目就鎖定了，不能再修改。",
      exam_scheduled_structure_locked: "已排程的試卷不能新增或刪除題目、不能改題型題數。要調整請先「取消排程」。",
      exam_already_open: "已經開放作答，不能取消排程。",
      exam_use_unschedule: "還沒開放作答，請用「取消排程」。",
      exam_question_not_found: "找不到這一題。",
      exam_question_not_deletable: "開放作答後不能刪除題目。",
      exam_already_published: "試卷已經排程了。",
      exam_announcement_locked: "測驗已結束，首頁卡片文字不能再修改。",
      exam_reset_live_forbidden: "開放作答後不能清除作答紀錄。",
      exam_use_publish: "準備中的試卷請用「排程」。",
      exam_rehearsal_draft_only: "已經開放作答，不能再試作了。",
      exam_window_invalid: "開放時間不正確：結束時間要晚於開始時間，而且要在未來。請重新選擇。",
      exam_section_count_mismatch: "各大題題數與設定不符。",
      exam_answer_key_incomplete: "還有題目未填答案。",
      exam_not_open: "測驗目前未開放作答。",
      exam_pledge_name_required: "請先確認測驗宣示並填入姓名。",
      exam_attempt_not_found: "找不到作答紀錄。",
      exam_forbidden: "沒有權限操作這份作答紀錄。",
      exam_attempt_locked: "測驗已送出，不可再修改。",
      exam_time_up: "作答時間已結束。",
      exam_answer_not_gradable: "這一題不是可人工評分的題目。",
      exam_points_out_of_range: "分數超出配分範圍。",
      exam_results_locked: "成績已公布並鎖定，不可再更改答案、重新計分或批改。",
      exam_results_incomplete: "還有正式作答尚未結算完成（作答中 / 待批 / 待重新計分），無法公布成績。",
      exam_attempt_kind_invalid: "無效的作答模式。",
      exam_practice_ack_required: "請先確認這次是複習，且不列入正式成績。",
      exam_practice_not_open: "目前未開放複習，或活動已經結束。",
      exam_practice_requires_official_submission: "請先完成正式首考，才能開始複習。",
      exam_practice_locked: "測驗活動已結束，複習已鎖定、不能再修改。",
      exam_practice_no_submit: "複習不需要正式送出；答案會自動儲存到活動結束。",
      exam_practice_not_gradable: "複習不列入正式簡答批改。",
      exam_scoring_before_close: "請先關閉測驗，才能計分。",
      exam_grading_before_close: "請先關閉測驗，才能開始簡答批改。",
      exam_results_before_close: "請先關閉測驗，才能公布答案與成績。",
      exam_auto_score_pending: "請先完成自動題計分，再開始簡答批改。",
      exam_batch_empty: "這一批沒有需要儲存的修改。",
      exam_batch_invalid: "批改資料格式不正確，這一批沒有寫入。",
      exam_batch_duplicate_answer: "同一題在這一批中重複出現，這一批沒有寫入。",
      exam_batch_validation_failed: "部分題目或分數不符合目前試卷，這一批沒有寫入。",
      exam_batch_too_large: "單次最多儲存 500 筆批改，請分段送出。",
      exam_grading_not_assigned: "這份考卷沒有指派給你批改。",
      exam_grader_not_found: "找不到這位批改人員。",
      exam_grading_stale: "這張考卷剛剛被別人改過。請重新載入這一張，再繼續。",
      exam_grading_incomplete: "還有簡答題沒給分，無法送出這一張。",
      exam_grading_out_of_range: "有題目的分數超出配分範圍。",
      exam_grading_invalid: "評分資料格式不正確，這一張沒有寫入。",
      exam_grading_attempt_not_gradable: "這份作答不在可批改狀態。",
      exam_grading_batch_too_large: "單次最多送出 200 張，請分批。"
    };
    // 公布成績前的檢查會把「還差什麼」接在錯誤碼後面（#299），直接顯示給管理員
    const missingKeys = raw.match(/exam_answer_keys_incomplete:\s*([^\n]+)/);
    if (missingKeys) return `還有題目沒填正解：${missingKeys[1].trim()}。填好才能公布成績。`;
    const ungraded = raw.match(/exam_grading_incomplete:\s*([^\n]+)/);
    if (ungraded) return `${ungraded[1].trim()}，批改完才能公布成績。`;
    const key = Object.keys(messages).find(code => raw.includes(code));
    return key ? messages[key] : "目前無法載入大測驗資料，請稍後再試。";
  },

  // token 徹底失效（連續期都被 Logto 拒絕）時，nlc-data 回的是
  // invalid_logto_token / profile_identity_not_found，跟一般的業務錯誤
  // （分數超出配分之類）完全不同——這種狀況重試沒有用，呼叫端要改成請使用者
  // 重新登入，而不是照一般錯誤處理（見 grade.html 的批改頁）。
  // 另一條路：refresh token 被拒時 auth.getValidAccessToken() 根本不發請求，
  // 直接 throw 帶 AUTH_SESSION_EXPIRED 代碼的錯誤——走的是 _callExamRpc 的 catch，也要認得（#648 起看代碼不看文字）。
  _isAuthExpiredError(error) {
    return isAuthExpiredError(error);
  },

  async _callExamRpc(functionName, args = {}) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "登入後才能使用大測驗。" };
    }
    try {
      const { data, error } = await state.supabase.rpc(functionName, args);
      if (error) {
        console.warn(`[Exam] ${functionName} failed: ${JSON.stringify(error)}`);
        const authExpired = this._isAuthExpiredError(error);
        return {
          success: false,
          error,
          authExpired,
          message: authExpired ? "登入過期了，請再登入一次就能繼續。" : this._examErrorMessage(error)
        };
      }
      return { success: true, data };
    } catch (error) {
      console.warn(`[Exam] ${functionName} failed: ${String(error)}`);
      const authExpired = this._isAuthExpiredError(error);
      return {
        success: false,
        error,
        authExpired,
        message: authExpired ? "登入過期了，請再登入一次就能繼續。" : this._examErrorMessage(error)
      };
    }
  },

  // 出題 / 後台
  async getExamPaperAdmin(paperId = null) {
    return this._callExamRpc("exam_get_paper_admin", { p_paper_id: paperId || null });
  },
  async upsertExamPaper(payload) {
    return this._callExamRpc("exam_upsert_paper", { p_payload: payload });
  },
  async upsertExamQuestion(payload) {
    return this._callExamRpc("exam_upsert_question", { p_payload: payload });
  },
  async deleteExamQuestion(questionId) {
    return this._callExamRpc("exam_delete_question", { p_question_id: questionId });
  },
  async saveExamAnnouncement(paperId, announcement) {
    return this._callExamRpc("exam_save_announcement", {
      p_paper_id: paperId,
      p_announcement: announcement || {}
    });
  },
  async publishExam(paperId) {
    return this._callExamRpc("exam_publish", { p_paper_id: paperId });
  },
  async setExamStatus(paperId, status) {
    return this._callExamRpc("exam_set_status", { p_paper_id: paperId, p_status: status });
  },
  // setExamMode removed 2026-09-16; pushExamToLive and the tester methods removed with the
  // single-paper flow (#258). The backend functions are dropped in C3 (#260).
  async resetExamAttempts(paperId) {
    return this._callExamRpc("exam_reset_attempts", { p_paper_id: paperId });
  },
  // 只清掉自己的試作，可以馬上重新試作（#258、#302）
  async resetMyExamRehearsal(paperId) {
    return this._callExamRpc("exam_reset_my_rehearsal", { p_paper_id: paperId });
  },
  async setExamPracticeEnabled(paperId, enabled) {
    return this._callExamRpc("exam_set_practice_enabled", { p_paper_id: paperId, p_enabled: !!enabled });
  },
  async setExamAnswerExplanationVisible(paperId, enabled) {
    return this._callExamRpc("exam_set_answer_explanation_visible", { p_paper_id: paperId, p_enabled: !!enabled });
  },
  // 單題答案詳解：跟 exam_upsert_question 不同，不受 paper.status 影響，
  // 題目已鎖定（發佈/關閉）時也能存。
  async setExamQuestionExplanation(questionId, explanation) {
    return this._callExamRpc("exam_set_question_explanation", { p_question_id: questionId, p_explanation: explanation || "" });
  },
  async recomputeExamScores(paperId) {
    return this._callExamRpc("exam_recompute_scores", { p_paper_id: paperId });
  },
  async setExamAnswerKey(questionId, answerKey) {
    return this._callExamRpc("exam_set_answer_key", { p_question_id: questionId, p_answer_key: answerKey });
  },
  async publishExamResults(paperId) {
    return this._callExamRpc("exam_publish_results", { p_paper_id: paperId });
  },
  // 逾時自動收卷：把作答時間過了、卻沒送出（裝置睡眠 / 斷線）的 attempt 依已存作答結算
  async finalizeExpiredExam(paperId) {
    return this._callExamRpc("exam_finalize_expired", { p_paper_id: paperId });
  },

  // 首頁 8/30 宣示 banner（一般會友；功能關閉 / 無已發預告試卷回 null）
  async getExamHomeBanner() {
    const result = await this._callExamRpc("exam_home_banner");
    return result.success ? { data: result.data || null, error: null }
                          : { data: null, error: result.error || new Error(result.message) };
  },

  // 作答
  async getExamForAttempt(paperId = null, { attemptKind = "official" } = {}) {
    return this._callExamRpc("exam_get_for_attempt", {
      p_paper_id: paperId || null,
      p_attempt_kind: attemptKind === "practice" ? "practice" : "official"
    });
  },
  async startExamAttempt(paperId, pledgeName, readingTeamId = null) {
    return this._callExamRpc("exam_start_attempt", {
      p_paper_id: paperId,
      p_pledge_name: pledgeName,
      p_reading_team_id: readingTeamId || null
    });
  },
  async getExamHomeExams() {
    const result = await this._callExamRpc("exam_home_exams");
    return result.success ? { data: Array.isArray(result.data) ? result.data : [], error: null }
                          : { data: [], error: result.error || new Error(result.message) };
  },
  async getMyExamPapers() {
    const result = await this._callExamRpc("exam_my_papers");
    return result.success ? { data: Array.isArray(result.data) ? result.data : [], error: null }
                          : { data: [], error: result.error || new Error(result.message) };
  },
  async startExamPractice(paperId, acknowledged = false) {
    return this._callExamRpc("exam_start_practice", {
      p_paper_id: paperId,
      p_acknowledged: !!acknowledged
    });
  },
  async markExamPracticeComplete(attemptId) {
    return this._callExamRpc("exam_mark_practice_complete", { p_attempt_id: attemptId });
  },
  // 暫存 / 送出優先走 exam-write（帶作答專用寫入憑證，不需要登入 token）——
  // 考試中續期失敗也照常寫得進去。沒有憑證、或 exam-write 還沒部署 / 憑證被拒 /
  // 連不上時，退回原本經 nlc-data 的路徑；業務錯誤（已鎖、逾時…）直接回傳，不重打。
  async saveExamProgress(attemptId, answers, writeToken = null) {
    const viaWrite = await this._callExamWrite(writeToken, {
      action: "save", attemptId, answers: answers || {}
    });
    if (viaWrite) return viaWrite;
    return this._callExamRpc("exam_save_progress", { p_attempt_id: attemptId, p_answers: answers || {} });
  },
  async submitExamAttempt(attemptId, answers, reason = "manual", writeToken = null) {
    const viaWrite = await this._callExamWrite(writeToken, {
      action: "submit", attemptId, answers: answers || {}, reason
    });
    if (viaWrite) return viaWrite;
    return this._callExamRpc("exam_submit_attempt", {
      p_attempt_id: attemptId,
      p_answers: answers || {},
      p_reason: reason
    });
  },
  // 回傳 null＝這條路走不通、請呼叫端退回 nlc-data；其餘回傳跟 _callExamRpc 同形狀。
  async _callExamWrite(writeToken, request) {
    const cfg = state.supabaseConfig || (typeof SUPABASE_CONFIG !== "undefined" ? SUPABASE_CONFIG : null);
    if (!writeToken || !cfg || !cfg.url) return null;
    let response, payload;
    try {
      response = await fetch(cfg.url.replace(/\/+$/, "") + "/functions/v1/exam-write", {
        method: "POST",
        headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, token: writeToken })
      });
      payload = await response.json().catch(() => ({}));
    } catch (error) {
      console.warn(`[Exam] exam-write ${request.action} network error: ${String(error)}`);
      return null;
    }
    // 繞過 nlc-data 的寫入：清掉資料層共用的讀取結果，之後的讀取重新抓（#631）
    state.supabase?.invalidateReads?.();
    if (response.ok) return { success: true, data: payload?.data };
    // 400＝RPC 的業務錯誤（exam_attempt_locked / exam_time_up …）：跟 nlc-data 回的一樣，照常回報
    if (response.status === 400 && payload && payload.error) {
      const error = { message: String(payload.error), code: payload.code };
      console.warn(`[Exam] exam-write ${request.action} failed: ${JSON.stringify(error)}`);
      return { success: false, error, message: this._examErrorMessage(error) };
    }
    // 401 憑證被拒 / 404 未部署 / 5xx：交給原路徑
    console.warn(`[Exam] exam-write ${request.action} unavailable (${response.status}); falling back to nlc-data`);
    return null;
  },
  // 送出後救援：把本機暫存但 server 上是空的簡答題補寫回去（migration 0143）。
  // 只補「目前沒作答內容且未批改」的題；成績已公布後 server 會擋。
  async backfillExamShortAnswers(attemptId, answers) {
    return this._callExamRpc("exam_backfill_shortanswer", {
      p_attempt_id: attemptId,
      p_answers: answers || {}
    });
  },
  async getMyExamResult(paperId, attemptId = null) {
    return this._callExamRpc("exam_get_my_result", {
      p_paper_id: paperId,
      p_attempt_id: attemptId || null
    });
  },

  // 人工評分
  async getExamGradingQueue(paperId, filter = "pending") {
    return this._callExamRpc("exam_get_grading_queue", { p_paper_id: paperId, p_filter: filter });
  },
  // gradeExamAnswer removed 2026-09-16: zero callers anywhere in js/ —
  // superseded by gradeExamAnswersBatch (used by exam.js's grading flow).

  // 統計報表（admin/pastor）
  async getExamStats(paperId, opts = {}) {
    return this._callExamRpc("exam_get_stats", {
      p_paper_id: paperId,
      p_require_first_round: opts.requireFirstRound === true,
      p_reading_book: opts.readingBook || null,
      p_book_chapters: Number.isFinite(opts.bookChapters) ? opts.bookChapters : null
    });
  },
  // 後台唯讀名單（#743）看結果用的試卷清單：只有標題與狀態，不含題目
  async listExamResultPapers() {
    return this._callExamRpc("exam_list_result_papers");
  },
  // 匯出完整作答（每位 × 每題攤平；migration 0132）
  async exportExamAnswers(paperId) {
    return this._callExamRpc("exam_export_answers", { p_paper_id: paperId });
  },
  async gradeExamAnswersBatch(paperId, grades = []) {
    const list = Array.isArray(grades) ? grades : [];
    // exam_grade_answers_batch（migration 0125）單次上限 500 筆。超過就自己切段
    // 依序送，累計結果；某段失敗就停在那裡並回報已完成的筆數。
    const CHUNK = 400;
    if (list.length <= CHUNK) {
      return this._callExamRpc("exam_grade_answers_batch", { p_paper_id: paperId, p_grades: list });
    }
    let updated = 0, attemptsFinalized = 0, summary = null;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const r = await this._callExamRpc("exam_grade_answers_batch", { p_paper_id: paperId, p_grades: slice });
      if (!r.success) {
        return {
          success: false, error: r.error, message: r.message,
          data: { paperId, updated, attemptsFinalized, summary, partial: true }
        };
      }
      updated += (r.data && r.data.updated) != null ? r.data.updated : slice.length;
      attemptsFinalized += (r.data && r.data.attemptsFinalized) || 0;
      summary = (r.data && r.data.summary) || summary;
    }
    return { success: true, data: { paperId, updated, attemptsFinalized, summary } };
  },
  // ── 線上簡答批改（grade.html，migration 0146）──────────────────────────
  // 後台：可指派的作答者清單（admin/pastor）
  async listGradableAttempts(paperId, filter = {}) {
    return this._callExamRpc("exam_list_gradable_attempts", {
      p_paper_id: paperId,
      p_filter: filter && typeof filter === "object" ? filter : {}
    });
  },
  // 後台：搜尋要指派的批改人員
  async searchGraderCandidates(query) {
    return this._callExamRpc("exam_search_grader_candidates", { p_query: String(query || "") });
  },
  // 後台：指派 / 改派
  async assignExamAttempts(paperId, attemptIds = [], graderProfileId, force = false) {
    return this._callExamRpc("exam_assign_attempts", {
      p_paper_id: paperId,
      p_attempt_ids: Array.isArray(attemptIds) ? attemptIds : [],
      p_grader_profile_id: graderProfileId || null,
      p_force: !!force
    });
  },
  // 批改頁：我的名單
  async getGradingWorkspace(paperId) {
    return this._callExamRpc("exam_get_grading_workspace", { p_paper_id: paperId });
  },
  // 批改頁：單卷
  async getGradingSheet(attemptId) {
    return this._callExamRpc("exam_get_grading_sheet", { p_attempt_id: attemptId });
  },
  // 批改頁：L2 存草稿
  async saveGradingDraft(attemptId, payload = {}, baseRev = 0) {
    return this._callExamRpc("exam_save_grading_draft", {
      p_attempt_id: attemptId,
      p_payload: payload && typeof payload === "object" ? payload : {},
      p_base_rev: Number(baseRev) || 0
    });
  },
  // 批改頁：L3 單張送出
  async gradeExamAttempt(attemptId, grades = [], overallComment = "", baseRev = 0) {
    return this._callExamRpc("exam_grade_attempt", {
      p_attempt_id: attemptId,
      p_grades: Array.isArray(grades) ? grades : [],
      p_overall_comment: overallComment || null,
      p_base_rev: Number(baseRev) || 0
    });
  },
  // 批改頁：L3 批次送出（items = [{attemptId, grades, overallComment, baseRev}]）
  async gradeExamAttemptsBulk(items = []) {
    return this._callExamRpc("exam_grade_attempts_bulk", {
      p_items: Array.isArray(items) ? items : []
    });
  },
  // 批改頁：整份重設為待批（清空分數/評語，退回「已送出、尚未批改」）
  async resetAttemptGrading(attemptId) {
    return this._callExamRpc("exam_reset_attempt_grading", { p_attempt_id: attemptId });
  },

  async getExamPracticeRecords(paperId) {
    return this._callExamRpc("exam_get_practice_records", { p_paper_id: paperId });
  },
  async getExamPracticeDetail(attemptId) {
    return this._callExamRpc("exam_get_practice_detail", { p_attempt_id: attemptId });
  },

  // 成績通知（合併進 app 的通知鈴）
  async fetchExamNotifications() {
    return this._dedupRead("examNotifications", async () => {
      const result = await this._callExamRpc("get_exam_notifications");
      return result.success
        ? { data: Array.isArray(result.data) ? result.data : [], error: null }
        : { data: [], error: result.error || new Error(result.message) };
    });
  },
  async acknowledgeExamNotification(notificationId = null) {
    const result = await this._callExamRpc("mark_exam_notifications_read", {
      p_notification_id: notificationId || null
    });
    return { error: result.success ? null : (result.error || new Error(result.message)) };
  },

  async getMyReadingTeam(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "這個計畫目前未開放團隊報名。" };
    const result = await this._callReadingTeamRpc("get_my_reading_team", { p_global_plan_id: planId });
    return result.success ? { success: true, context: result.data || { teams: [], team: null, members: [] } } : result;
  },

  async getReadingTeamCarryoverOffer(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到下一階段計畫。" };
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: true, context: { eligible: false, teams: [] } };
    }
    const result = await this._callReadingTeamRpc("get_reading_team_carryover_offer", {
      p_target_global_plan_id: planId
    });
    return result.success
      ? { success: true, context: result.data || { eligible: false, teams: [] } }
      : result;
  },

  // division：只帶那一組（3 / 6）；不給 = 隊長在上一個計畫的所有組別。
  // teamName：原隊名被用走時，隊長改的新隊名（#678）。
  async carryReadingTeamsToStage(plan, division = null, teamName = null) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到下一階段計畫。" };
    const args = { p_target_global_plan_id: planId };
    if ([3, 6].includes(Number(division))) args.p_division = Number(division);
    if (teamName) args.p_team_name = teamName;
    return this._callReadingTeamRpc("carry_reading_teams_to_stage", args);
  },

  // 登入者在開放中階段的帶隊狀態（#678）。入口都透過 team-carry.mjs 共用同一份，不要直接呼叫。
  async getReadingTeamCarryStatus() {
    const result = await this._callReadingTeamRpc("get_reading_team_carry_status", {});
    return result.success
      ? { success: true, context: result.data || { teams: [] } }
      : result;
  },

  // 階段開始滿 3 天還沒帶入，原隊員接手當新隊長（#678）。
  async takeOverReadingTeamCarry(plan, sourceTeamId, teamName = null) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到這個計畫。" };
    const args = { p_target_global_plan_id: planId, p_source_team_id: sourceTeamId };
    if (teamName) args.p_team_name = teamName;
    return this._callReadingTeamRpc("take_over_reading_team_carry", args);
  },

  // 隊長自己的隊還有空位時，把上月隊員補進來（#678）。
  async backfillReadingTeamFromSource(plan, sourceTeamId) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到這個計畫。" };
    return this._callReadingTeamRpc("backfill_reading_team_from_source", {
      p_target_global_plan_id: planId,
      p_source_team_id: sourceTeamId
    });
  },

  // 隊伍已被帶入時，原隊長或被略過的隊員一鍵加入（#678）。
  async joinCarriedReadingTeam(plan, sourceTeamId) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到這個計畫。" };
    return this._callReadingTeamRpc("join_carried_reading_team", {
      p_target_global_plan_id: planId,
      p_source_team_id: sourceTeamId
    });
  },

  // carry_reading_teams_to_stage 的略過原因（20260928101011，#321）→ 給隊長看的說明。
  // captainBlocked：這組隊伍整隊帶不過去的原因；memberNotes：被略過的隊員，一種原因一行。
  describeReadingTeamCarryoverSkips({ skippedTeam = null, skippedMembers = [], targetName = "" } = {}) {
    const target = `「${targetName || "下一個計畫"}」`;
    const captainMessages = {
      captain_already_in_target: `你已經在${target}的這個組別加入了其他團隊，沒辦法用這個身份帶隊。`,
      plan_requires_pastoral_zone: `你還沒設定牧區，沒辦法加入${target}。請先到會員中心完成牧區設定，再回來帶隊。`,
      plan_audience_restricted: `${target}只開放特定大區參加，你的大區資料不符合，沒辦法帶隊。`
    };
    const memberMessages = {
      already_in_target_team: names => `${names}已在這個計畫加入其他團隊，未一併帶入。`,
      plan_requires_pastoral_zone: names => `${names}還沒設定牧區，未一併帶入；請他們到會員中心設定牧區後，再用邀請碼加入。`,
      plan_audience_restricted: names => `${names}的大區不在這個計畫的開放範圍，未一併帶入。`,
      team_full: names => `隊伍已額滿，${names}未一併帶入。`
    };
    const captainBlocked = skippedTeam
      ? (captainMessages[skippedTeam.reason] || `目前沒辦法帶隊進入${target}，請稍後再試。`)
      : null;
    const byReason = new Map();
    (Array.isArray(skippedMembers) ? skippedMembers : []).forEach(member => {
      if (!member || !member.name) return;
      const reason = memberMessages[member.reason] ? member.reason : "already_in_target_team";
      byReason.set(reason, [...(byReason.get(reason) || []), member.name]);
    });
    const memberNotes = [...byReason].map(([reason, names]) => memberMessages[reason](names.join("、")));
    return { captainBlocked, memberNotes };
  },

  async getReadingTeamRegistrationOverview() {
    if (!state.isSupabaseMode || !state.supabase) {
      const mockStats = await this.getReadingTeamStatistics({
        id: "00000000-0000-4000-8000-000000000001"
      });
      const visiblePlan = (state.globalPlans || []).find(plan => !plan.isHidden && !plan.is_hidden) || {};
      const teams = mockStats.success && mockStats.context ? mockStats.context.teams || [] : [];
      return {
        success: true,
        context: {
          summary: {
            planCount: teams.length > 0 ? 1 : 0,
            teamCount: teams.length,
            memberCount: teams.reduce((total, team) => total + Number(team.memberCount || 0), 0)
          },
          plans: teams.length > 0 ? [{
            id: visiblePlan.id || "demo-plan",
            name: visiblePlan.name || "示範速讀計畫",
            startDate: visiblePlan.startDate || visiblePlan.start_date || null,
            endDate: visiblePlan.endDate || visiblePlan.end_date || null,
            teamCount: teams.length,
            memberCount: teams.reduce((total, team) => total + Number(team.memberCount || 0), 0),
            teams
          }] : []
        }
      };
    }

    const result = await this._callReadingTeamRpc("get_reading_team_registration_overview", {});
    if (result.success && result.data) {
      return { success: true, context: result.data };
    }
    return this._getReadingTeamRegistrationOverviewFallback();
  },

  async _getReadingTeamRegistrationOverviewFallback() {
    try {
      const client = state.supabase;
      if (!client) return { success: true, context: { summary: {}, plans: [] } };

      const { data: teams, error: teamsErr } = await fetchAllRows(() => client
        .from("reading_teams")
        .select("id, global_plan_id, name, division, status, created_at"));
      if (teamsErr || !Array.isArray(teams)) return { success: true, context: { summary: {}, plans: [] } };

      const teamIds = teams.map(t => t.id).filter(Boolean);
      let members = [];
      if (teamIds.length > 0) {
        const { data: mRows, error: mErr } = await fetchAllRows(() => client
          .from("reading_team_members")
          .select("team_id, user_id, member_role"), { orderBy: READING_TEAM_MEMBERS_ORDER });
        if (!mErr && Array.isArray(mRows)) members = mRows;
      }

      // Filter to non-empty strings, not just truthy: a malformed/non-UUID
      // entry sent through .in() can make PostgREST reject the whole
      // request with a bare "Bad Request" (no Postgres error code) instead
      // of skipping just that row.
      const userIds = Array.from(new Set(
        members.map(m => m.user_id).filter(id => typeof id === "string" && id.length > 0)
      ));
      let profilesMap = new Map();
      if (userIds.length > 0) {
        const { data: pRows } = await fetchRowsInChunks(
          (chunk) => client.from("profiles").select("id, name, great_region, pastoral_zone, small_group").in("id", chunk),
          userIds
        );
        if (Array.isArray(pRows)) {
          profilesMap = new Map(pRows.map(p => [String(p.id), p]));
        }
      }

      const teamMembersMap = new Map();
      members.forEach(m => {
        const tid = String(m.team_id);
        if (!teamMembersMap.has(tid)) teamMembersMap.set(tid, []);
        const p = profilesMap.get(String(m.user_id));
        teamMembersMap.get(tid).push({
          userId: m.user_id,
          role: m.member_role,
          name: p?.name || "",
          greatRegion: p?.great_region || "",
          pastoralZone: p?.pastoral_zone || "",
          smallGroup: p?.small_group || ""
        });
      });

      const globalPlans = state.globalPlans || [];
      const planMap = new Map(globalPlans.map(gp => [String(gp.id), gp]));

      const plansGrouped = new Map();
      teams.forEach(t => {
        const pid = String(t.global_plan_id || "global");
        if (!plansGrouped.has(pid)) {
          const gp = planMap.get(pid);
          plansGrouped.set(pid, {
            id: pid,
            name: gp?.name || "團隊計畫",
            startDate: gp?.startDate || gp?.start_date || null,
            endDate: gp?.endDate || gp?.end_date || null,
            teams: []
          });
        }
        const tMembers = teamMembersMap.get(String(t.id)) || [];
        plansGrouped.get(pid).teams.push({
          id: t.id,
          name: t.name,
          division: t.division,
          status: t.status,
          memberCount: tMembers.length,
          members: tMembers
        });
      });

      const plansList = Array.from(plansGrouped.values());
      return {
        success: true,
        context: {
          summary: {
            planCount: plansList.length,
            teamCount: teams.length,
            memberCount: members.length
          },
          plans: plansList
        }
      };
    } catch (_fallbackErr) {
      return { success: true, context: { summary: {}, plans: [] } };
    }
  },

  async getAdminRegistrationStatistics(globalPlanId) {
    if (!isUuid(globalPlanId)) {
      return { success: true, context: { planId: globalPlanId || "", planName: "", summary: {}, pastoralZones: [], greatRegions: [] } };
    }
    const result = await this._callReadingTeamRpc("get_admin_registration_statistics", {
      p_global_plan_id: String(globalPlanId)
    });
    if (result.success && result.data) {
      return { success: true, context: result.data };
    }
    return {
      success: true,
      context: {
        planId: globalPlanId,
        planName: "",
        summary: {},
        pastoralZones: [],
        greatRegions: []
      }
    };
  },

  // 延後大區梯次（church_campaign_stage_cohort）目前沒有 cohort-aware 版本的
  // 團隊 / 成員清單 RPC（get_unjoined_plan_members / get_joined_plan_members /
  // get_admin_member_team_placements 都是 0135 版，對 cohort 會 RAISE → nlc-data
  // 回 400，每次進管理分頁就洗一次 console）。這些 RPC 失敗後本來就會走
  // _get*Fallback 純 PostgREST 查詢，所以對 cohort 直接跳過 RPC、走 fallback，
  // 行為不變、少一個 400。之後若補了 cohort-aware RPC，拿掉這個守衛即可。
  _managementPlanUsesTeamRpc(plan) {
    return String(plan && plan.planKind || plan && plan.plan_kind || "") !== "church_campaign_stage_cohort";
  },

  _resolveManagementGlobalPlanId(plan) {
    const globalPlans = Array.isArray(state.globalPlans) ? state.globalPlans : [];
    const identifiers = [
      plan && plan.globalPlanId,
      plan && plan.global_plan_id,
      plan && plan.presetKey,
      plan && plan.preset_key,
      plan && plan.name
    ].filter(Boolean).map(String);
    const matchedGlobalPlan = globalPlans.find(item => [
      item.id,
      item.globalPlanId,
      item.global_plan_id,
      item.presetKey,
      item.preset_key,
      item.name
    ].filter(Boolean).map(String).some(value => identifiers.includes(value)));
    const value = matchedGlobalPlan && (matchedGlobalPlan.id || matchedGlobalPlan.globalPlanId)
      || plan && (plan.globalPlanId || plan.global_plan_id)
      || (globalPlans.some(item => String(item.id) === String(plan && plan.id)) ? plan.id : null);
    return isUuid(value) ? String(value) : null;
  },

  async _getUnjoinedPlanMembersFallback(plan, planId = null) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: true, context: { planId, planName: plan && plan.name || "", members: [] } };
    }
    try {
      const { data: profiles, error: profilesError } = await fetchAllRows(() => state.supabase
        .from("profiles")
        .select("id, name, great_region, pastoral_zone, small_group, is_active")
        .eq("is_active", true));
      if (profilesError) throw profilesError;

      const aliases = [planId, plan && plan.presetKey, plan && plan.preset_key, plan && plan.name]
        .filter(Boolean).map(String);
      const buildPlansQuery = () => {
        let plansQuery = state.supabase
          .from("reading_plans")
          .select("user_id, global_plan_id, preset_key, name");
        if (aliases.length > 0) {
          const conditions = aliases.flatMap(alias => {
            const quoted = quotePostgrestValue(alias);
            const values = [`preset_key.eq.${quoted}`, `name.eq.${quoted}`];
            if (isUuid(alias)) values.push(`global_plan_id.eq.${quoted}`);
            return values;
          });
          plansQuery = plansQuery.or(conditions.join(","));
        }
        return plansQuery;
      };
      const { data: joinedPlans, error: plansError } = await fetchAllRows(buildPlansQuery);
      if (plansError) throw plansError;

      const currentUser = state.currentUser || {};
      const joinedIds = new Set((joinedPlans || []).map(item => String(item.user_id || "")));
      const overlap = (left, right) => {
        const leftValues = String(left || "").split(",").map(value => value.trim()).filter(Boolean);
        const rightValues = String(right || "").split(",").map(value => value.trim()).filter(Boolean);
        return leftValues.some(value => rightValues.includes(value));
      };
      const withinScope = candidate => hasWholeChurchPlanScope(currentUser)
        || (getUserRoleCode(currentUser) === "great_zone_leader" && overlap(candidate.great_region, currentUser.managed_regions || currentUser.great_region))
        || (getUserRoleCode(currentUser) === "zone_leader" && overlap(candidate.pastoral_zone, currentUser.managed_zones || currentUser.pastoral_zone))
        || (getUserRoleCode(currentUser) === "group_leader" && overlap(candidate.small_group, currentUser.managed_groups || currentUser.small_group));
      const members = (profiles || [])
        .filter(candidate => String(candidate.id) !== String(currentUser.id || state.currentProfileId || ""))
        .filter(withinScope)
        .filter(candidate => !joinedIds.has(String(candidate.id)))
        .map(candidate => ({
          id: candidate.id,
          name: candidate.name,
          greatRegion: candidate.great_region || "",
          pastoralZone: candidate.pastoral_zone || "",
          smallGroup: candidate.small_group || "",
          remindedToday: false
        }))
        .sort((left, right) => [left.greatRegion, left.pastoralZone, left.smallGroup, left.name].join("|")
          .localeCompare([right.greatRegion, right.pastoralZone, right.smallGroup, right.name].join("|"), "zh-Hant"));
      return { success: true, context: { planId, planName: plan && plan.name || "", members, fallback: true } };
    } catch (error) {
      return { success: false, error, message: this._readingTeamErrorMessage(error) };
    }
  },

  async getUnjoinedPlanMembers(plan) {
    const planId = this._resolveManagementGlobalPlanId(plan);
    if (planId && this._managementPlanUsesTeamRpc(plan)) {
      const result = await this._callReadingTeamRpc("get_unjoined_plan_members", {
        p_global_plan_id: planId,
        p_plan_key: String(plan && (plan.presetKey || plan.preset_key) || "")
      });
      if (result.success) {
        return { success: true, context: result.data || { planId, planName: plan && plan.name || "", members: [] } };
      }
      console.warn("get_unjoined_plan_members unavailable; using scoped compatibility query", result.error || result.message);
    }
    return this._getUnjoinedPlanMembersFallback(plan, planId);
  },

  async _getJoinedPlanMembersFallback(plan, planId = null) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: true, context: { planId, planName: plan && plan.name || "", members: [] } };
    }
    try {
      const { data: profiles, error: profilesError } = await fetchAllRows(() => state.supabase
        .from("profiles")
        .select("id, name, great_region, pastoral_zone, small_group, is_active")
        .eq("is_active", true));
      if (profilesError) throw profilesError;

      const aliases = [planId, plan && plan.presetKey, plan && plan.preset_key, plan && plan.name]
        .filter(Boolean).map(String);
      const buildPlansQuery = () => {
        let plansQuery = state.supabase
          .from("reading_plans")
          .select("user_id, global_plan_id, preset_key, name, created_at, current_round");
        if (aliases.length > 0) {
          const conditions = aliases.flatMap(alias => {
            const quoted = quotePostgrestValue(alias);
            const values = [`preset_key.eq.${quoted}`, `name.eq.${quoted}`];
            if (isUuid(alias)) values.push(`global_plan_id.eq.${quoted}`);
            return values;
          });
          plansQuery = plansQuery.or(conditions.join(","));
        }
        return plansQuery;
      };
      const { data: joinedPlans, error: plansError } = await fetchAllRows(buildPlansQuery);
      if (plansError) throw plansError;

      const currentUser = state.currentUser || {};
      const joinedByUserId = new Map((joinedPlans || []).map(item => [String(item.user_id || ""), item]));
      const overlap = (left, right) => {
        const leftValues = String(left || "").split(",").map(value => value.trim()).filter(Boolean);
        const rightValues = String(right || "").split(",").map(value => value.trim()).filter(Boolean);
        return leftValues.some(value => rightValues.includes(value));
      };
      const withinScope = candidate => hasWholeChurchPlanScope(currentUser)
        || (getUserRoleCode(currentUser) === "great_zone_leader" && overlap(candidate.great_region, currentUser.managed_regions || currentUser.great_region))
        || (getUserRoleCode(currentUser) === "zone_leader" && overlap(candidate.pastoral_zone, currentUser.managed_zones || currentUser.pastoral_zone))
        || (getUserRoleCode(currentUser) === "group_leader" && overlap(candidate.small_group, currentUser.managed_groups || currentUser.small_group));
      const members = (profiles || [])
        .filter(candidate => String(candidate.id) !== String(currentUser.id || state.currentProfileId || ""))
        .filter(withinScope)
        .filter(candidate => joinedByUserId.has(String(candidate.id)))
        .map(candidate => {
          const joined = joinedByUserId.get(String(candidate.id));
          return {
            id: candidate.id,
            name: candidate.name,
            greatRegion: candidate.great_region || "",
            pastoralZone: candidate.pastoral_zone || "",
            smallGroup: candidate.small_group || "",
            joinedAt: joined && joined.created_at || null,
            currentRound: joined && joined.current_round || 1
          };
        })
        .sort((left, right) => [left.greatRegion, left.pastoralZone, left.smallGroup, left.name].join("|")
          .localeCompare([right.greatRegion, right.pastoralZone, right.smallGroup, right.name].join("|"), "zh-Hant"));
      return { success: true, context: { planId, planName: plan && plan.name || "", members, fallback: true } };
    } catch (error) {
      return { success: false, error, message: this._readingTeamErrorMessage(error) };
    }
  },

  async getJoinedPlanMembers(plan) {
    const planId = this._resolveManagementGlobalPlanId(plan);
    if (planId && this._managementPlanUsesTeamRpc(plan)) {
      const result = await this._callReadingTeamRpc("get_joined_plan_members", {
        p_global_plan_id: planId,
        p_plan_key: String(plan && (plan.presetKey || plan.preset_key) || "")
      });
      if (result.success) {
        return { success: true, context: result.data || { planId, planName: plan && plan.name || "", members: [] } };
      }
      console.warn("get_joined_plan_members unavailable; using scoped compatibility query", result.error || result.message);
    }
    return this._getJoinedPlanMembersFallback(plan, planId);
  },

  async _getAdminMemberTeamPlacementsFallback(plan, planId) {
    try {
      const client = state.supabase;
      if (!client) throw new Error("Supabase client not initialized");

      const { data: profiles, error: profilesError } = await fetchAllRows(() => client
        .from("profiles")
        .select("id, name, email, great_region, pastoral_zone, small_group, is_active")
        .eq("is_active", true));

      if (profilesError) throw profilesError;

      let memberships = [];
      if (planId) {
        const { data: teamMembers, error: tmError } = await fetchAllRows(() => client
          .from("reading_team_members")
          .select("user_id, team_id, member_role, division, global_plan_id")
          .eq("global_plan_id", planId), { orderBy: READING_TEAM_MEMBERS_ORDER });
        if (!tmError && teamMembers) memberships = teamMembers;
      }

      const teamIds = Array.from(new Set(memberships.map(m => m.team_id).filter(Boolean)));
      let teams = [];
      if (teamIds.length > 0) {
        const { data: teamRows, error: teamsError } = await fetchRowsInChunks(
          (chunk) => client.from("reading_teams").select("id, name").in("id", chunk),
          teamIds
        );
        if (!teamsError && teamRows) teams = teamRows;
      }

      const teamMap = new Map(teams.map(t => [String(t.id), t]));
      const memberCountMap = new Map();
      memberships.forEach(m => {
        const tid = String(m.team_id);
        memberCountMap.set(tid, (memberCountMap.get(tid) || 0) + 1);
      });
      const membershipMap = new Map(memberships.map(m => [String(m.user_id), m]));

      const currentUser = state.currentUser || {};
      const overlap = (left, right) => {
        const leftValues = String(left || "").split(",").map(value => value.trim()).filter(Boolean);
        const rightValues = String(right || "").split(",").map(value => value.trim()).filter(Boolean);
        return leftValues.some(value => rightValues.includes(value));
      };
      const withinScope = candidate => hasWholeChurchPlanScope(currentUser)
        || (getUserRoleCode(currentUser) === "great_zone_leader" && overlap(candidate.great_region, currentUser.managed_regions || currentUser.great_region))
        || (getUserRoleCode(currentUser) === "zone_leader" && overlap(candidate.pastoral_zone, currentUser.managed_zones || currentUser.pastoral_zone))
        || (getUserRoleCode(currentUser) === "group_leader" && overlap(candidate.small_group, currentUser.managed_groups || currentUser.small_group));

      const data = (profiles || [])
        .filter(withinScope)
        .map(candidate => {
          const membership = membershipMap.get(String(candidate.id));
          const team = membership ? teamMap.get(String(membership.team_id)) : null;
          return {
            profileId: candidate.id,
            name: candidate.name || "",
            email: candidate.email || "",
            greatRegion: candidate.great_region || "",
            pastoralZone: candidate.pastoral_zone || "",
            smallGroup: candidate.small_group || "",
            isJoined: Boolean(membership && team),
            teamId: team ? team.id : null,
            teamName: team ? team.name : null,
            division: membership ? membership.division : null,
            memberRole: membership ? membership.member_role : null,
            memberCount: membership ? (memberCountMap.get(String(membership.team_id)) || 1) : 0
          };
        })
        .sort((left, right) => [left.greatRegion, left.pastoralZone, left.smallGroup, left.name].join("|")
          .localeCompare([right.greatRegion, right.pastoralZone, right.smallGroup, right.name].join("|"), "zh-Hant"));

      return { success: true, data };
    } catch (error) {
      console.error("_getAdminMemberTeamPlacementsFallback error:", error);
      return { success: false, data: [] };
    }
  },

  async getAdminMemberTeamPlacements(plan) {
    const planId = this._resolveManagementGlobalPlanId(plan);
    if (!planId || !this._managementPlanUsesTeamRpc(plan)) {
      return this._getAdminMemberTeamPlacementsFallback(plan, planId || null);
    }
    const result = await this._callReadingTeamRpc("get_admin_member_team_placements", {
      p_global_plan_id: planId
    });
    if (result.success && Array.isArray(result.data) && result.data.length > 0) {
      return { success: true, data: result.data };
    }
    console.warn("get_admin_member_team_placements unavailable or empty; using table query fallback", result.error || result.message);
    return this._getAdminMemberTeamPlacementsFallback(plan, planId);
  },

  async sendPlanJoinInvitation(plan, recipientId) {
    const planId = this._resolveManagementGlobalPlanId(plan);
    if (planId && this._managementPlanUsesTeamRpc(plan)) {
      const result = await this._callReadingTeamRpc("send_plan_join_invitation", {
        p_global_plan_id: planId,
        p_recipient_id: recipientId,
        p_plan_key: String(plan && (plan.presetKey || plan.preset_key) || "")
      });
      if (result.success) return { success: true, context: result.data || { sent: true } };
      console.warn("send_plan_join_invitation unavailable; using scoped care reminder", result.error || result.message);
    }
    const planName = String(plan && plan.name || "所選計畫");
    const reminderKey = `plan-invite:${planId || plan && (plan.presetKey || plan.preset_key) || planName}`;
    const fallback = await this.sendCareReminder({
      recipientId,
      reason: "encouragement",
      message: `邀請你加入「${planName}」讀經計畫，一起開始讀經吧！`,
      planKey: reminderKey
    });
    return fallback && !fallback.error
      ? { success: true, context: { sent: true, fallback: true } }
      : { success: false, error: fallback && fallback.error, message: this._readingTeamErrorMessage(fallback && fallback.error) };
  },
  // 一次提醒一批（#676）。回 unavailable 或 RPC 不能用的錯誤時，呼叫端退回逐筆 sendPlanJoinInvitation；
  // 訊息內容、範圍、今天已提醒都由伺服器決定，這裡只傳人。
  async sendPlanJoinInvitationsBatch(plan, recipientIds) {
    const planId = this._resolveManagementGlobalPlanId(plan);
    if (!state.isSupabaseMode || !state.supabase || !planId || !this._managementPlanUsesTeamRpc(plan)) {
      return { success: false, unavailable: true };
    }
    const result = await this._callReadingTeamRpc("send_plan_join_invitations_batch", {
      p_global_plan_id: planId,
      p_recipient_ids: recipientIds,
      p_plan_key: String(plan && (plan.presetKey || plan.preset_key) || "")
    });
    if (!result.success) return result;
    return { success: true, results: result.data && result.data.results };
  },
  async getReadingTeamStatistics(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "這個計畫目前未開放團隊統計。" };
    if (!state.isSupabaseMode || !state.supabase) {
      return {
        success: true,
        context: {
          summary: {
            teamCount: 3,
            readyTeamCount: 2,
            memberCount: 12,
            division3Teams: 2,
            division6Teams: 1
          },
          teams: [
            {
              id: "mock-team-1",
              name: "聖靈果子隊",
              division: 3,
              status: "ready",
              memberCount: 3,
              members: [
                { userId: "user-1", name: "張茂松", role: "captain", pastoralZone: "大安區" },
                { userId: "user-2", name: "李家同", role: "member", pastoralZone: "大安區" },
                { userId: "user-3", name: "王建煊", role: "member", pastoralZone: "信義區" }
              ]
            },
            {
              id: "mock-team-2",
              name: "信心得勝隊",
              division: 3,
              status: "signup",
              memberCount: 2,
              members: [
                { userId: "user-4", name: "陳之藩", role: "captain", pastoralZone: "新莊區" },
                { userId: "user-5", name: "胡適", role: "member", pastoralZone: "板橋區" }
              ]
            },
            {
              id: "mock-team-3",
              name: "恩典滿滿隊",
              division: 6,
              status: "ready",
              memberCount: 6,
              members: [
                { userId: "user-6", name: "林語堂", role: "captain", pastoralZone: "士林區" },
                { userId: "user-7", name: "梁實秋", role: "member", pastoralZone: "北投區" },
                { userId: "user-8", name: "徐志摩", role: "member", pastoralZone: "士林區" },
                { userId: "user-9", name: "朱自清", role: "member", pastoralZone: "大同區" },
                { userId: "user-10", name: "沈從文", role: "member", pastoralZone: "中山區" },
                { userId: "user-11", name: "巴金", role: "member", pastoralZone: "士林區" }
              ]
            }
          ]
        }
      };
    }
    const result = await this._callReadingTeamRpc("get_reading_team_statistics", { p_global_plan_id: planId });
    return result.success ? { success: true, context: result.data || { summary: {}, teams: [] } } : result;
  },

  async getReadingTeamLeaderboards(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "這個計畫目前未開放團隊排行榜。" };
    if (!state.isSupabaseMode || !state.supabase) {
      return {
        success: true,
        context: {
          division3: [
            { id: "mock-team-1", name: "聖靈果子隊", division: 3, status: "ready", memberCount: 3, chaptersRead: 126, rank: 1, captainPastoralZone: "大安牧區", isMine: true },
            { id: "mock-team-2", name: "信心得勝隊", division: 3, status: "forming", memberCount: 2, chaptersRead: 74, rank: 2, captainPastoralZone: "信義牧區", isMine: false }
          ],
          division6: [
            { id: "mock-team-3", name: "恩典滿滿隊", division: 6, status: "ready", memberCount: 6, chaptersRead: 238, rank: 1, captainPastoralZone: "中山牧區", isMine: true }
          ]
        }
      };
    }
    return this._readLeaderboard("teams", plan, planId, async () => {
      const result = await this._callReadingTeamRpc("get_reading_team_leaderboards", {
        p_global_plan_id: planId
      });
      if (!result.success) return result;

      const context = result.data || { division3: [], division6: [] };
      const leaderboardTeams = [
        ...(Array.isArray(context.division3) ? context.division3 : []),
        ...(Array.isArray(context.division6) ? context.division6 : [])
      ];
      if (!leaderboardTeams.some(team => typeof team.isMine === "boolean")) {
        const ownResult = await this.getMyReadingTeam(plan);
        const ownContexts = ownResult.success && ownResult.context
          ? (Array.isArray(ownResult.context.teams) ? ownResult.context.teams : [ownResult.context])
          : [];
        const ownTeamIds = new Set(ownContexts.map(item => item && item.team && String(item.team.id)).filter(Boolean));
        ["division3", "division6"].forEach(key => {
          context[key] = (Array.isArray(context[key]) ? context[key] : []).map(team => ({
            ...team,
            isMine: ownTeamIds.has(String(team.id))
          }));
        });
      }
      return { success: true, context };
    });
  },

  async getPastoralZoneLeaderboard(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到目前計畫，暫時無法載入牧區排行榜。" };
    if (!state.isSupabaseMode || !state.supabase) {
      const ownZone = String(state.currentUser && state.currentUser.pastoral_zone || "").trim();
      return {
        success: true,
        context: {
          zones: [
            { name: ownZone || "第一牧區", memberCount: 12, chaptersRead: 126, averageChapters: 10.5, lastReadAt: null, isMine: true },
            { name: "第二牧區", memberCount: 10, chaptersRead: 98, averageChapters: 9.8, lastReadAt: null, isMine: false }
          ],
          unassignedCount: 0
        }
      };
    }
    return this._readLeaderboard("zones", plan, planId, async () => {
      const result = await this._callReadingTeamRpc("get_pastoral_zone_leaderboard", {
        p_global_plan_id: planId
      });
      return result.success
        ? { success: true, context: result.data || { zones: [], unassignedCount: 0 } }
        : result;
    });
  },

  async getPersonalPlanRankingSummary(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "找不到目前計畫，暫時無法載入個人排名。" };
    if (!state.isSupabaseMode || !state.supabase) {
      return {
        success: true,
        context: {
          churchRank: 1,
          churchTotal: 1,
          zoneName: String(state.currentUser && state.currentUser.pastoral_zone || "").trim() || null,
          zoneRank: 1,
          zoneTotal: 1
        }
      };
    }
    return this._readLeaderboard("personal", plan, planId, async () => {
      const result = await this._callReadingTeamRpc("get_personal_plan_ranking_summary", {
        p_global_plan_id: planId
      });
      return result.success
        ? {
            success: true,
            context: result.data || {
              churchRank: null,
              churchTotal: 0,
              zoneName: null,
              zoneRank: null,
              zoneTotal: 0
            }
          }
        : result;
    });
  },

  // 排行榜記憶體快取（#667）：規則見 js/data/leaderboard-cache.mjs。
  // 舊資料背景更新後、或自己寫入清掉快取後，發 leaderboards:changed，排行畫面（plan-stats.js）原地重畫。
  _leaderboardCache: createLeaderboardCache({
    onChange: detail => window.dispatchEvent(new CustomEvent("leaderboards:changed", { detail }))
  }),

  _readLeaderboard(kind, plan, planId, fetcher) {
    return this._leaderboardCache.read({
      kind,
      planId,
      userId: state.currentProfileId,
      // 過了截止＋寬限期、也沒開放補讀，就不會再有人打卡，排名不會再變（#748：補讀中別人還會打卡）
      ended: isPlanCheckInClosedForEveryone(plan),
      fetcher
    });
  },

  // 給計畫：清那個計畫的排行（個人計畫沒有排行，不做事）。不給：清所有還在進行的計畫（團隊異動、離線佇列送出）。
  invalidateLeaderboards(plan) {
    if (plan === undefined) {
      this._leaderboardCache.invalidate();
      return;
    }
    const planId = this._readingTeamPlanId(plan);
    if (planId) this._leaderboardCache.invalidate(planId);
  },

  // 回前景時呼叫：看著排行才需要，超過新鮮期就背景重抓，有變才重畫
  revalidateLeaderboards(plan) {
    const planId = this._readingTeamPlanId(plan);
    if (planId) this._leaderboardCache.revalidateStale({ planId, userId: state.currentProfileId });
  },

  clearLeaderboardCache() {
    this._leaderboardCache.clear();
  },

  async createReadingTeam(plan, division, name) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "這個計畫目前未開放團隊報名。" };
    return this._callReadingTeamRpc("create_reading_team", {
      p_global_plan_id: planId,
      p_division: Number(division),
      p_name: String(name || "").trim()
    });
  },

  async joinReadingTeam(plan, inviteCode) {
    const planId = this._readingTeamPlanId(plan);
    if (!planId) return { success: false, message: "這個計畫目前未開放團隊報名。" };
    return this._callReadingTeamRpc("join_reading_team_by_code", {
      p_global_plan_id: planId,
      p_invite_code: String(inviteCode || "").trim().toUpperCase()
    });
  },

  async leaveReadingTeam(teamId) {
    return this._callReadingTeamRpc("leave_reading_team", { p_team_id: teamId });
  },

  async removeReadingTeamMember(teamId, memberId) {
    return this._callReadingTeamRpc("remove_reading_team_member", {
      p_team_id: teamId,
      p_member_id: memberId
    });
  },

  async disbandReadingTeam(teamId) {
    return this._callReadingTeamRpc("disband_reading_team", { p_team_id: teamId });
  },

  async renameReadingTeam(teamId, newName) {
    return this._callReadingTeamRpc("rename_reading_team", {
      p_team_id: teamId,
      p_name: String(newName || "").trim()
    });
  },

  async transferReadingTeamCaptain(teamId, newCaptainId) {
    return this._callReadingTeamRpc("transfer_reading_team_captain", {
      p_team_id: teamId,
      p_new_captain_id: newCaptainId
    });
  },

  async sendReadingTeamReminder({ teamId, recipientId, globalPlanId, reason, message }) {
    const result = await this._callReadingTeamRpc("send_reading_team_reminder", {
      p_team_id: teamId,
      p_recipient_id: recipientId,
      p_global_plan_id: globalPlanId,
      p_reason: reason,
      p_message: String(message || "").trim()
    });
    return result.success ? { error: null } : { error: new Error(result.message || "提醒傳送失敗。") };
  },

  // Map the raw server codes from a plan-join insert (assert_campaign_stage_open
  // in migration 0127, plus the common profile/plan failures) to a sentence a
  // church member can act on. Unknown codes keep the previous "加入讀經計畫失敗：<raw>".
  _planJoinErrorMessage(error) {
    const raw = String(error && (error.message || error.error || error.details) || error || "");
    const messages = {
      plan_audience_restricted: "這個計畫只開放特定大區參加。如果你的牧區／大區資料還沒設定，請先到會員中心補齊，再回來加入。",
      // #754：正在等會員中心審核的人，不叫他「去完成牧區設定」。
      plan_requires_pastoral_zone: pastoralZoneRequiredMessage(state.currentUser),
      campaign_stage_not_open: "這個計畫階段尚未開放報名，請稍後再試。",
      campaign_stage_progress_not_open: "這個計畫階段尚未開放，暫時無法加入或記錄進度。",
      profile_required: "找不到你的帳號資料，請登出後再登入一次。",
      profile_identity_not_found: "找不到你的帳號資料，請登出後再登入一次。",
      plan_not_found: "找不到所選計畫，請重新整理後再試。"
    };
    const key = Object.keys(messages).find(code => raw.includes(code));
    return key ? messages[key] : ("加入讀經計畫失敗：" + (raw || error));
  },

  async joinPresetPlan(key, scheduleSettings = null) {
    let preset = (state.globalPlans || []).find(p => p.presetKey === key || p.id === key);
    if (!preset) {
      preset = CHURCH_PLAN_PRESETS[key] || Object.values(CHURCH_PLAN_PRESETS).find(p => p.id === key);
    }
    if (!preset) {
      loader.hide();
      showToast("找不到該預設計畫。");
      return null;
    }

    const presetKey = preset.presetKey || key;

        loader.show("加入挑戰計畫中...");

    const getCleanDisplayName = (name) => String(name || "").trim();

    const planName = getCleanDisplayName(preset.name, presetKey);
    let startDate = preset.startDate;
    let endDate = preset.endDate;
    const selectedBooks = preset.books;

    // 優先用 globalPlan 查詢，並確定是否為固定時間計畫
    const globalPlan = (state.globalPlans || []).find(gp => gp.id === key || gp.presetKey === key);
    const isFixed = globalPlan ? globalPlan.isFixed !== false : true;
    const weeklySchedule = normalizePlanScheduleSettings(
      isFixed,
      scheduleSettings && scheduleSettings.readingDaysPerWeek,
      scheduleSettings && scheduleSettings.restWeekdays
    );

    if (!isFixed) {
      const getLocalDateString = (d) => {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      };

      const origStart = new Date(preset.startDate);
      const origEnd = new Date(preset.endDate);
      const durationDays = Math.max(1, Math.ceil((origEnd - origStart) / (1000 * 60 * 60 * 24)) + 1);

      const today = new Date();
      startDate = getLocalDateString(today);

      const end = new Date(today);
      end.setDate(today.getDate() + durationDays - 1);
      endDate = getLocalDateString(end);
    }

    let newPlanObj = null;

    if (state.isSupabaseMode && state.supabase) {
      try {
        const user = await this.getCurrentDbUser();
        if (user) {
          const globalPlanId = isUuid(key) ? key : (isUuid(preset.id) ? preset.id : (isUuid(preset.globalPlanId) ? preset.globalPlanId : null));

          const insertPayload = {
            user_id: user.id,
            name: planName,
            start_date: startDate,
            end_date: endDate,
            target_books: selectedBooks,
            preset_key: presetKey,
            current_round: 1,
            upgrade_prompt_handled: false,
            is_fixed: isFixed,
            reading_days_per_week: weeklySchedule.readingDaysPerWeek,
            rest_weekdays: weeklySchedule.restWeekdays
          };

          if (globalPlanId) {
            insertPayload.global_plan_id = globalPlanId;
          }

          // 兩個條件都要查，不能只查 global_plan_id：這個使用者可能是在
          // global_plan_id 還沒補上之前就用舊制（只有 preset_key）加入過這個
          // 計畫。只查 global_plan_id 的話，那筆舊列找不到會被判定成「沒加
          // 入過」，這裡就會再 INSERT 一筆新的，讓同一個人對同一個計畫留下
          // 兩筆 reading_plans——讀經紀錄之後究竟掛在哪一筆全看当下 state.
          // activePlan 指到哪筆，導致同一人進度被攔腰拆成兩半、統計對不起來。
          let existingQuery = state.supabase
            .from("reading_plans")
            .select("id, user_id, global_plan_id, name, start_date, end_date, target_books, preset_key, current_round, is_fixed, reading_days_per_week, rest_weekdays")
            .eq("user_id", user.id);
          const existingOrParts = [];
          if (globalPlanId) existingOrParts.push(`global_plan_id.eq.${quotePostgrestValue(globalPlanId)}`);
          existingOrParts.push(`and(preset_key.eq.${quotePostgrestValue(presetKey)},name.eq.${quotePostgrestValue(planName)})`);
          existingQuery = existingQuery.or(existingOrParts.join(","));

          const { data: existingPlans, error: existingError } = await existingQuery;
          if (existingError) throw existingError;
          // 兩個條件可能各自命中一筆舊資料（就是上面說的重複列）；優先採用已經
          // 有 global_plan_id 的那一筆當作正本，避免繼續在錯的那筆上疊加紀錄。
          const existingPlan = (existingPlans || []).find(p => p.global_plan_id) || (existingPlans || [])[0] || null;

          if (existingPlan) {
            const existingIsFixed = existingPlan.is_fixed !== false;
            newPlanObj = generatePlanObject(planName, existingPlan.start_date, existingPlan.end_date, selectedBooks, presetKey, existingIsFixed, {
              readingDaysPerWeek: existingPlan.reading_days_per_week,
              restWeekdays: existingPlan.rest_weekdays,
              currentRound: existingPlan.current_round || 1,
              currentRoundStartedAt: existingPlan.current_round_started_at || null
            });
            newPlanObj.id = existingPlan.id;
            newPlanObj.globalPlanId = existingPlan.global_plan_id || null;
            newPlanObj.currentRound = existingPlan.current_round || 1;
            newPlanObj.isFixed = existingIsFixed;
            newPlanObj.is_fixed = existingIsFixed;
            if (!state.activePlans) state.activePlans = [];
            if (!state.activePlans.some(p => p.id === newPlanObj.id)) state.activePlans.push(newPlanObj);
            state.activePlan = newPlanObj;
            localStorage.setItem("selected_plan_key", presetKey);
          } else {
            // #754：被牧區擋時先同步會員中心再試一次（核准了、副本還沒更新的人就直接加入）。
            const { data: dbPlan, error } = await this._retryAfterMemberHubSync(() => state.supabase
              .from("reading_plans")
              .insert(insertPayload)
              .select("id, user_id, global_plan_id, name, start_date, end_date, target_books, preset_key, current_round, is_fixed, reading_days_per_week, rest_weekdays")
              .single());

            if (error) {
              console.error("Failed to insert plan in Supabase:", error);
              loader.hide();
              showToast(this._planJoinErrorMessage(error));
              return null;
            }

            if (!dbPlan) throw new Error("No plan returned after insert.");

            const dbIsFixed = dbPlan.is_fixed !== false;
            newPlanObj = generatePlanObject(planName, dbPlan.start_date, dbPlan.end_date, selectedBooks, presetKey, dbIsFixed, {
              readingDaysPerWeek: dbPlan.reading_days_per_week,
              restWeekdays: dbPlan.rest_weekdays
            });
            newPlanObj.id = dbPlan.id;
            newPlanObj.globalPlanId = dbPlan.global_plan_id || null;
            newPlanObj.isFixed = dbIsFixed;
            newPlanObj.is_fixed = dbIsFixed;
            if (!state.activePlans) state.activePlans = [];
            state.activePlans.push(newPlanObj);
            state.activePlan = newPlanObj;
            localStorage.setItem("selected_plan_key", presetKey);
          }
        }
      } catch (e) {
        console.error("Error inserting plan in Supabase:", e);
        loader.hide();
        showToast(this._planJoinErrorMessage(e));
        return null;
      }
    } else {
      newPlanObj = generatePlanObject(planName, startDate, endDate, selectedBooks, presetKey, isFixed, weeklySchedule);
      newPlanObj.isFixed = isFixed;
      newPlanObj.is_fixed = isFixed;
      if (!state.activePlans) state.activePlans = [];
      state.activePlans.push(newPlanObj);
      state.activePlan = newPlanObj;
      localStorage.setItem("active_reading_plans", JSON.stringify(state.activePlans));
      localStorage.setItem("selected_plan_key", presetKey);
    }

    if (newPlanObj) {
      newPlanObj.graceDays = normalizeGraceDays(preset.graceDays);
      newPlanObj.makeupOpen = isPlanMakeupOpen(preset);
    }

    if (newPlanObj && preset.planKind) {
      Object.assign(newPlanObj, {
        globalPlanId: newPlanObj.globalPlanId || preset.globalPlanId || preset.id || null,
        planKind: preset.planKind,
        stageNo: preset.stageNo || null,
        roundNo: preset.roundNo || null,
        awardName: preset.awardName || null,
        campaignDefinition: preset.campaignDefinition || null
      });
    }

    calculatePlanProgress();
    this.saveLocalUserStats();
    this._userDataPromise = null; // 💡 關鍵修復：清除資料加載快取以使快取失效

    state.planDetailOpen = true;
    state.planActiveSubTab = "today";
    state.selectedPlanDay = null;
    window.currentPlanViewState = "DETAIL";
    if (typeof window.syncActivePlanContext === "function") {
      window.syncActivePlanContext(newPlanObj);
    }

    loader.hide();
    updateDashboardView();

    if (typeof appRouter !== "undefined" && typeof appRouter.switchTab === "function") {
      await appRouter.switchTab("plan-view", { keepPlanDetail: true });
    } else if (typeof window.setPlanState === "function") {
      await window.setPlanState("DETAIL");
    } else {
      renderPlanView();
    }

    const started = isPlanStarted(newPlanObj);

    if (started) {
      showToast(`成功加入 ${planName}！計畫已開始。`);
    } else {
      showToast(`成功預約加入 ${planName}！計畫將於 ${startDate} 開始。`);
    }
    return newPlanObj;
  },

  async joinPlan(name, startDate, endDate, books, key, scheduleSettings = null) {
    return this.joinPresetPlan(key, scheduleSettings);
  },


  async updateFlexiblePlanSchedule(plan, scheduleSettings) {
    if (!plan) {
      return { success: false, error: new Error("A plan is required.") };
    }
    if (typeof window.isPlanExpired === "function" && window.isPlanExpired(plan)) {
      return { success: false, error: new Error("此計畫已結束，無法再調整每週讀經安排。") };
    }
    const isFixed = plan.isFixed !== false && plan.is_fixed !== false;

    const weeklySchedule = normalizePlanScheduleSettings(
      isFixed,
      scheduleSettings && scheduleSettings.readingDaysPerWeek,
      scheduleSettings && scheduleSettings.restWeekdays
    );

    if (state.isSupabaseMode && state.supabase) {
      const { error } = await state.supabase
        .from("reading_plans")
        .update({
          reading_days_per_week: weeklySchedule.readingDaysPerWeek,
          rest_weekdays: weeklySchedule.restWeekdays
        })
        .eq("id", plan.id);
      if (error) return { success: false, error };
    }

    const rebuilt = generatePlanObject(
      plan.name,
      plan.startDate,
      plan.endDate,
      plan.target_books || plan.targetBooks || [],
      plan.presetKey || plan.globalPlanId,
      isFixed,
      {
        ...weeklySchedule,
        currentRound: plan.currentRound || 1,
        currentRoundStartedAt: plan.currentRoundStartedAt || plan.current_round_started_at || null
      }
    );
    const preserved = {
      id: plan.id,
      globalPlanId: plan.globalPlanId || null,
      presetKey: plan.presetKey,
      currentRound: plan.currentRound || 1,
      isFixed,
      is_fixed: isFixed
    };
    Object.assign(plan, rebuilt, preserved);

    if (typeof checkPlanSchedule === "function") {
      await checkPlanSchedule(plan);
    }
    calculateAllPlansProgress();
    this.saveLocalUserStats();
    this._mergedUsersCache = {};
    this._mergedUsersPromise = {};

    if (!state.isSupabaseMode) {
      localStorage.setItem("active_reading_plans", JSON.stringify(state.activePlans || []));
    }
    return { success: true, plan };
  },

  async leavePlan(planId, presetKey) {
    const targetPlan = (state.activePlans || []).find(p => p.id === planId || p.presetKey === presetKey);
    if (targetPlan && typeof window.isPlanExpired === "function" && window.isPlanExpired(targetPlan)) {
      showToast("此計畫已結束，僅供查看紀錄與統計，無法再退出。");
      return;
    }

    loader.show("退出計畫中...");

    if (state.isSupabaseMode && state.supabase) {
      try {
        const { error } = await state.supabase.from("reading_plans").delete().eq("id", planId);
        if (error) throw error;
      } catch (e) {
        console.error("Failed to delete plan from Supabase:", e);
      }
    }

    this.invalidateLeaderboards();
    state.activePlans = state.activePlans.filter(p => p.id !== planId && p.presetKey !== presetKey);
    state.readingLogs = state.readingLogs.filter(l => l.plan_id !== planId && l.presetKey !== presetKey);
    state.readingLogDigest = removePlanFromDigest(state.readingLogDigest, planId);

    if (!state.isSupabaseMode) {
      localStorage.setItem("active_reading_plans", JSON.stringify(state.activePlans));
      localStorage.setItem("reading_logs", JSON.stringify(state.readingLogs));
    }

    if (state.activePlans.length > 0) {
      state.activePlan = selectMostRecentActivePlan(state.activePlans);
      if (state.activePlan) {
        localStorage.setItem("selected_plan_key", state.activePlan.presetKey || state.activePlan.id || "");
      } else {
        localStorage.removeItem("selected_plan_key");
      }
    } else {
      state.activePlan = null;
      localStorage.removeItem("selected_plan_key");
    }

    calculateAllPlansProgress();
    this.saveLocalUserStats();
    this._userDataPromise = null; // 💡 關鍵修復：清除資料加載快取以使快取失效

    loader.hide();
    renderPlanView();
    updateDashboardView();
    showToast("已成功退出該讀經計畫並清除相關計畫讀經打卡紀錄。");
  },

  // ── 個人計畫（#473）── 規則見 js/data/personal-plans.mjs；伺服器觸發器才是真正的把關。
  // 有沒有打卡紀錄：逐筆已載入就看逐筆；已結束計畫開機只有摘要（#474）就看摘要。
  personalPlanHasReadingLogs(plan) {
    if (!plan || !plan.id) return false;
    if (isPlanReadingLogsLoaded(state.readingLogScope, plan.id)) {
      return (state.readingLogs || []).some(log => log && String(log.plan_id) === String(plan.id));
    }
    return digestRoundLogs(state.readingLogDigest, plan.id).length > 0;
  },

  canEditPersonalPlanSchedule(plan) {
    return isPersonalPlan(plan) && !this.personalPlanHasReadingLogs(plan);
  },

  canCreatePersonalPlan() {
    return canCreatePersonalPlan(state.activePlans);
  },

  async createPersonalPlan(input) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "請先登入後再新增個人計畫。" };
    }
    if (!canCreatePersonalPlan(state.activePlans)) {
      return { success: false, message: personalPlanErrorMessage({ message: "personal_plan_limit_reached" }) };
    }
    const built = buildPersonalPlanFields(input);
    if (!built.ok) return { success: false, message: built.message };
    try {
      const user = await this.getCurrentDbUser();
      if (!user) return { success: false, message: "找不到你的帳號資料，請登出後再登入一次。" };
      const { data, error } = await state.supabase
        .from("reading_plans")
        .insert(buildPersonalPlanInsert(user.id, built.fields))
        .select("id")
        .single();
      if (error) return { success: false, message: personalPlanErrorMessage(error, "新增個人計畫失敗，請稍後再試。"), error };
      // 計畫物件（日程、進度、打卡範圍）跟開機同一條路建，不在這裡另組一份。
      await this.loadUserData(true);
      const plan = (state.activePlans || []).find(item => data && item.id === data.id) || null;
      return { success: true, plan };
    } catch (error) {
      console.error("[PersonalPlan] create failed:", error && error.message);
      return { success: false, message: personalPlanErrorMessage(error, "新增個人計畫失敗，請稍後再試。"), error };
    }
  },

  // 改名隨時可以；書卷與日期只在還沒打卡前可以改（input 帶了也會被忽略）。
  async updatePersonalPlan(plan, input) {
    if (!isPersonalPlan(plan) || !plan.id || !state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "只能修改自己的個人計畫。" };
    }
    const editSchedule = this.canEditPersonalPlanSchedule(plan);
    let fields;
    if (editSchedule) {
      const built = buildPersonalPlanFields(input);
      if (!built.ok) return { success: false, message: built.message };
      fields = built.fields;
    } else {
      const nameError = validatePersonalPlanName(input && input.name);
      if (nameError) return { success: false, message: nameError };
      fields = { name: normalizePersonalPlanName(input.name) };
    }
    // is_personal 一併送出（值不變）：nlc-data 看到它才不會拿名稱去比退役計畫名單。
    const payload = { ...fields, is_personal: true };
    try {
      const { error } = await state.supabase.from("reading_plans").update(payload).eq("id", plan.id);
      if (error) return { success: false, message: personalPlanErrorMessage(error), error };
      await this.loadUserData(true);
      const updated = (state.activePlans || []).find(item => item.id === plan.id) || null;
      if (updated && state.activePlan && state.activePlan.id === plan.id) {
        state.activePlan = updated;
        if (typeof window.syncActivePlanContext === "function") window.syncActivePlanContext(updated);
      }
      return { success: true, plan: updated, scheduleEdited: editSchedule };
    } catch (error) {
      console.error("[PersonalPlan] update failed:", error && error.message);
      return { success: false, message: personalPlanErrorMessage(error), error };
    }
  },

  // 個人計畫刪除後，打卡紀錄隨外鍵（ON DELETE CASCADE）一起刪掉。已結束的也能刪。
  async deletePersonalPlan(plan) {
    if (!isPersonalPlan(plan) || !plan.id || !state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "只能刪除自己的個人計畫。" };
    }
    try {
      const { error } = await state.supabase.from("reading_plans").delete().eq("id", plan.id);
      if (error) return { success: false, message: "刪除個人計畫失敗，請稍後再試。", error };
    } catch (error) {
      console.error("[PersonalPlan] delete failed:", error && error.message);
      return { success: false, message: "刪除個人計畫失敗，請稍後再試。", error };
    }
    const planId = String(plan.id);
    state.activePlans = (state.activePlans || []).filter(item => String(item.id) !== planId);
    state.readingLogs = (state.readingLogs || []).filter(log => String(log.plan_id) !== planId);
    state.readingLogDigest = removePlanFromDigest(state.readingLogDigest, planId);
    if (!state.activePlan || String(state.activePlan.id) === planId) {
      state.activePlan = null;
      localStorage.removeItem("selected_plan_key");
      if (typeof window.syncActivePlanContext === "function") window.syncActivePlanContext(null);
    }
    calculateAllPlansProgress();
    this.saveLocalUserStats();
    this._userDataPromise = null;
    return { success: true };
  },

  // 獎項分組（#639）：plan_groups＋plan_group_members，兩張都只有幾列。
  // 讀不到（nlc-data 還沒放行、migration 還沒套、離線）就維持 null，鐵獎用內建分組。
  async loadPlanGroups() {
    if (!state.isSupabaseMode || !state.supabase) return state.planGroups;
    try {
      const [groupsResult, membersResult] = await Promise.all([
        state.supabase.from("plan_groups").select("id, key, kind, name, rules"),
        state.supabase.from("plan_group_members").select("group_id, plan_id, slot")
      ]);
      if (groupsResult.error || membersResult.error) {
        console.warn("[plan-groups] 讀不到分組表，鐵獎用內建分組：", groupsResult.error || membersResult.error);
        return state.planGroups;
      }
      const groups = buildPlanGroups(groupsResult.data, membersResult.data);
      if (groups) state.planGroups = groups;
    } catch (error) {
      console.warn("[plan-groups] 讀不到分組表，鐵獎用內建分組：", String(error));
    }
    return state.planGroups;
  },

  async loadGlobalPlans() {
    state.globalPlans = [];

    if (state.isSupabaseMode && state.supabase) {
      // ── Supabase 模式：資料完全來自資料庫，不混合硬寫的 CHURCH_PLAN_PRESETS ──
      try {
        const selectGlobalPlans = columns => fetchAllRows(() => state.supabase
          .from("global_plans")
          .select(columns)
          .order("start_date", { ascending: true }));
        let { data, error } = await selectGlobalPlans(GLOBAL_PLAN_COLUMNS);
        if (isMissingMakeupOpenColumn(error)) ({ data, error } = await selectGlobalPlans(GLOBAL_PLAN_BASE_COLUMNS));

        if (error) {
          console.error("Failed to load global plans from Supabase:", error);
        } else {
          state.globalPlans = (data || []).map(mapGlobalPlanRecord);
          return;
        }
      } catch (e) {
        console.error("Error loading global plans from Supabase:", e);
      }
    }

    // ── localStorage / Demo 模式：從本機讀取，並補上硬寫的四季預設計畫 ──
    const localCampaignOverride = (() => {
      try {
        const value = JSON.parse(localStorage.getItem("church_campaign_override") || "null");
        return value && Array.isArray(value.stages) && Array.isArray(value.segments) ? value : null;
      } catch (error) {
        return null;
      }
    })();
    const mergeWithPresets = (loadedList) => {
      const presetKeys = Object.keys(CHURCH_PLAN_PRESETS);
      const presetPlans = Object.entries(CHURCH_PLAN_PRESETS).map(([key, originalPreset]) => {
        // 用 presetKey 對回同一張（#639）：以前用 stageNo 找，第 2 階段 4 張月度計畫都會被蓋成 9 月那張。
        const overrideStage = localCampaignOverride && originalPreset.planKind === "church_campaign_stage"
          ? (window.createChurchCampaignStageDefinitions(localCampaignOverride).find(stage => stage.presetKey === key) || null)
          : null;
        const p = overrideStage ? { ...originalPreset, ...overrideStage, campaignDefinition: overrideStage, ruleVersion: localCampaignOverride.version } : originalPreset;
        return ({
        id: p.id || key,
        globalPlanId: p.id || key,
        name: p.name,
        startDate: p.startDate,
        endDate: p.endDate,
        books: p.books,
        presetKey: key,
        isHidden: Boolean(p.isHidden || p.is_hidden),
        isFixed: p.isFixed !== false,
        is_fixed: p.isFixed !== false,
        planKind: p.planKind || "standard",
        parentCampaignId: p.parentCampaignId || null,
        stageNo: p.stageNo || null,
        roundNo: p.roundNo || null,
        phase: p.phase || null,
        awardName: p.awardName || null,
        examDate: p.examDate || null,
        ruleVersion: Number(p.ruleVersion || 1),
        description: p.description || "",
        campaignDefinition: p.campaignDefinition ? window.cloneChurchCampaign(p.campaignDefinition) : null
      });
      });
      // 自訂計畫：排除目前內建階段，避免重複顯示。
      const customPlans = loadedList.filter(p => !presetKeys.includes(p.presetKey) && !presetKeys.includes(p.id));
      const masterDefinition = localCampaignOverride || window.CHURCH_CAMPAIGN;
      const masterPlan = {
        id: window.CHURCH_CAMPAIGN_ID, globalPlanId: window.CHURCH_CAMPAIGN_ID,
        presetKey: window.CHURCH_CAMPAIGN_PRESET_KEY, planKind: "church_campaign",
        name: "教會階段規則設定", description: "僅供管理員編輯階段規則，不是可加入的讀經計畫。",
        startDate: masterDefinition.startDate, endDate: masterDefinition.endDate,
        books: Array.from(new Set(masterDefinition.segments.flatMap(segment => segment.readings.map(reading => reading.book)))),
        isHidden: true, isFixed: true, is_fixed: true,
        ruleVersion: Number(masterDefinition.version || 1), campaignDefinition: window.cloneChurchCampaign(masterDefinition)
      };
      return [masterPlan, ...presetPlans, ...customPlans].map(plan => ({
        ...plan,
        isHidden: Boolean(plan.isHidden || plan.is_hidden),
        isFixed: plan.isFixed !== false,
        is_fixed: plan.isFixed !== false
      }));
    };

    const localGlobal = localStorage.getItem("global_plans_presets");
    if (localGlobal) {
      const localList = JSON.parse(localGlobal);
      state.globalPlans = mergeWithPresets(localList);
    } else {
      state.globalPlans = mergeWithPresets([]);
      localStorage.setItem("global_plans_presets", JSON.stringify(state.globalPlans));
    }
  },

  async publishCampaignRules(plan, definition) {
    const validation = window.validateChurchCampaign(definition, BIBLE_BOOKS);
    if (!validation.valid) {
      showToast(validation.errors[0] || "計畫規則不完整。");
      return { success: false, validation };
    }

    const nextDefinition = window.cloneChurchCampaign(definition);
    nextDefinition.id = plan.id || window.CHURCH_CAMPAIGN_ID;
    nextDefinition.presetKey = window.CHURCH_CAMPAIGN_PRESET_KEY;
    nextDefinition.planKind = "church_campaign";
    const campaignId = plan.id || window.CHURCH_CAMPAIGN_ID;
    let persistenceVerified = false;
    let persistenceVerificationError = null;
    let storage = "local";

    if (state.isSupabaseMode && state.supabase) {
      storage = "supabase";
      const { data, error } = await state.supabase.rpc("publish_global_plan_rules", {
        p_plan_id: campaignId,
        p_expected_version: Number(plan.ruleVersion || 1),
        p_definition: nextDefinition
      });
      if (error) {
        console.error("Failed to publish campaign rules:", error);
        showToast(error.message && error.message.includes("version_conflict")
          ? "計畫已被其他管理員更新，請重新載入後再修改。"
          : "發布失敗：" + (error.message || error));
        return { success: false, validation, error };
      }
      nextDefinition.version = Number(data || plan.ruleVersion + 1);

      const parseStoredRules = value => {
        if (!value || typeof value !== "string") return value || {};
        try { return JSON.parse(value); } catch (_) { return {}; }
      };
      const expectedStageNumbers = nextDefinition.stages.map(stage => Number(stage.stageNo)).sort((a, b) => a - b);
      const masterResult = await state.supabase
        .from("global_plans")
        .select("id, rules, rule_version")
        .eq("id", campaignId)
        .single();
      const stageResult = await fetchAllRows(() => state.supabase
        .from("global_plans")
        .select("id, rules, rule_version, plan_kind")
        .eq("plan_kind", "church_campaign_stage"));

      const storedRules = parseStoredRules(masterResult.data && masterResult.data.rules);
      const storedStageNumbers = Array.isArray(storedRules.stages)
        ? storedRules.stages.map(stage => Number(stage.stageNo)).sort((a, b) => a - b)
        : [];
      // 一個階段可能對應好幾張計畫（第 2 階段＝4 張月度期末賽，#639），比對「每個階段都有計畫」，
      // 不比張數——以前 4 張都算一次，清單永遠對不上，發布後一定報驗證失敗。
      const materializedStageNumbers = Array.from(new Set((stageResult.data || []).map(item => ({
        item,
        rules: parseStoredRules(item.rules)
      })).filter(entry => String(entry.rules.parentCampaignId || "") === String(campaignId))
        .map(entry => Number(entry.rules.stageNo))))
        .sort((a, b) => a - b);
      const sameStageNumbers = list => list.length === expectedStageNumbers.length
        && list.every((stageNo, index) => stageNo === expectedStageNumbers[index]);

      persistenceVerified = !masterResult.error
        && !stageResult.error
        && Number(masterResult.data && masterResult.data.rule_version) === nextDefinition.version
        && sameStageNumbers(storedStageNumbers)
        && sameStageNumbers(materializedStageNumbers);
      if (!persistenceVerified) {
        persistenceVerificationError = masterResult.error || stageResult.error || new Error("campaign_persistence_verification_failed");
        console.error("Campaign rules were published but Supabase verification did not match:", {
          persistenceVerificationError,
          expectedStageNumbers,
          storedStageNumbers,
          materializedStageNumbers
        });
      }
    } else {
      nextDefinition.version = Number(plan.ruleVersion || 1) + 1;
      localStorage.setItem("church_campaign_override", JSON.stringify(nextDefinition));
      window.CHURCH_CAMPAIGN = window.cloneChurchCampaign(nextDefinition);
      window.createChurchCampaignStageDefinitions(nextDefinition).forEach(stage => {
        const preset = CHURCH_PLAN_PRESETS[stage.presetKey];
        if (preset) Object.assign(preset, stage, { campaignDefinition: window.cloneChurchCampaign(stage) });
      });
      persistenceVerified = true;
    }

    this._userDataPromise = null;
    await this.loadGlobalPlans();
    return { success: true, validation, version: nextDefinition.version, storage, persistenceVerified, persistenceVerificationError };
  },

  async saveGlobalPlan(plan) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const payload = {
          name: plan.name,
          start_date: plan.startDate,
          end_date: plan.endDate,
          target_books: plan.books,
          is_fixed: plan.isFixed !== false
        };

        let error;
        if (plan.id && plan.id.length > 5 && plan.id.includes('-')) {
          const res = await state.supabase
            .from("global_plans")
            .update(payload)
            .eq("id", plan.id);
          error = res.error;

          if (!error) {
            // 💡 同步更新所有使用者對應的全域計畫 copy
            const updatePayload = {
              name: payload.name,
              target_books: payload.target_books,
              is_fixed: payload.is_fixed
            };
            if (payload.is_fixed) {
              updatePayload.start_date = payload.start_date;
              updatePayload.end_date = payload.end_date;
            }
            const syncRes = await state.supabase
              .from("reading_plans")
              .update(updatePayload)
              .eq("global_plan_id", plan.id);
            if (syncRes.error) {
              console.error("Failed to sync updates to user reading_plans:", syncRes.error);
            }
          }
        } else {
          const res = await state.supabase
            .from("global_plans")
            .insert(payload);
          error = res.error;
        }

        if (error) {
          console.error("Failed to save global plan in Supabase:", error);
          showToast(`儲存計畫失敗: ${error.message || error}`);
          return false;
        }
      } catch (e) {
        console.error("Error saving global plan in Supabase:", e);
        showToast(`儲存計畫出錯: ${e.message || e}`);
        return false;
      }
    } else {
      // LocalStorage mode — only persist CUSTOM plans (presets are always injected by loadGlobalPlans)
      const presetKeys = Object.keys(CHURCH_PLAN_PRESETS);
      const localGlobal = localStorage.getItem("global_plans_presets");
      let list = localGlobal ? JSON.parse(localGlobal) : [];
      // Strip preset entries from the stored list so we only track custom plans
      list = list.filter(p => !presetKeys.includes(p.presetKey) && !presetKeys.includes(p.id));
      if (plan.id && !presetKeys.includes(plan.id)) {
        list = list.map(p => p.id === plan.id ? plan : p);
      } else if (!plan.id) {
        plan.id = "local_" + Date.now();
        plan.presetKey = plan.id;
        list.push(plan);
      }
      localStorage.setItem("global_plans_presets", JSON.stringify(list));
    }

    this._userDataPromise = null; // 💡 關鍵修復：清除資料加載快取以使快取失效
    await this.loadGlobalPlans();
    return true;
  },

  // #748 過期計畫開放補讀第一遍：只改 global_plans.makeup_open。伺服器觸發器只放行
  // current_round = 1 的報名寫第一遍；獨立存，不走 saveGlobalPlan 的整列編輯（階段日期由規則同步）。
  async saveGlobalPlanMakeupOpen(planId, open) {
    const makeupOpen = Boolean(open);
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, error: new Error("只有連線到資料庫時才能開放補讀。") };
    }
    const { error } = await state.supabase
      .from("global_plans")
      .update({ makeup_open: makeupOpen })
      .eq("id", planId);
    if (error) return { success: false, error };
    this._userDataPromise = null;
    await this.loadGlobalPlans();
    (state.activePlans || []).forEach(plan => {
      if (plan.globalPlanId === planId) plan.makeupOpen = makeupOpen;
    });
    return { success: true, makeupOpen };
  },

  // 延後大區梯次：從一張全教會正式階段計畫複製出某大區的梯次（#633：只新增，每次新 id）。
  // 梯次是「普通固定日期計畫 + 沿用獎勵」：後端複製來源的 target_books／規則、
  // 把來源記在 source_plan_id，排程由前端一般路徑處理。修改一律從計畫列表用 id 進去。
  async createRegionStageCohort({ greatRegion, sourcePlanId, startDate, endDate, isHidden = true }) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "登入後才能使用這個功能。" };
    }
    try {
      const { data, error } = await state.supabase.rpc("create_region_stage_cohort", {
        p_great_region: greatRegion,
        p_source_plan_id: sourcePlanId,
        p_start_date: startDate,
        p_end_date: endDate,
        p_is_hidden: isHidden !== false
      });
      if (error) {
        const raw = String(error.message || error);
        const msg = raw.includes("great_region_not_found") ? "找不到這個大區名稱。"
          : raw.includes("source_plan_not_found") ? "找不到來源計畫（只能選全教會正式階段）。"
          : raw.includes("cohort_already_exists") ? "這個大區已經有這張計畫的梯次，請到列表用「編輯」修改。"
          : raw.includes("invalid_date_range") ? "起訖日期不正確（結束要晚於開始）。"
          : raw.includes("permission_denied") ? "只有系統管理員可以建立延後梯次。"
          : "建立失敗，請稍後再試。";
        console.warn("[cohort] create_region_stage_cohort failed:", raw);
        return { success: false, error, message: msg };
      }
      return { success: true, data };
    } catch (error) {
      console.warn("[cohort] create_region_stage_cohort threw:", String(error));
      return { success: false, error, message: "建立失敗，請稍後再試。" };
    }
  },

  async setGlobalPlanHidden(plan, isHidden) {
    const key = String(plan.id || plan.globalPlanId || plan.presetKey || "");
    if (!key) return false;

    const usesRemoteDatabase = state.isSupabaseMode
      && state.supabase
     
      && key.includes("-");

    if (usesRemoteDatabase) {
      try {
        const { data, error } = await state.supabase
          .from("global_plans")
          .update({ is_hidden: Boolean(isHidden) })
          .eq("id", key)
          .select("id, is_hidden")
          .maybeSingle();

        if (error || !data || Boolean(data.is_hidden) !== Boolean(isHidden)) {
          console.error("Global plan visibility update was not verified:", error || data);
          return false;
        }
      } catch (error) {
        console.error("Global plan visibility update failed:", error);
        return false;
      }
    } else {
      let overrides = {};
      try {
        const stored = JSON.parse(localStorage.getItem("global_plan_visibility_overrides") || "{}");
        if (stored && typeof stored === "object" && !Array.isArray(stored)) overrides = stored;
      } catch (error) {
        overrides = {};
      }
      overrides[key] = Boolean(isHidden);
      localStorage.setItem("global_plan_visibility_overrides", JSON.stringify(overrides));

      // Keep the previous hidden-key storage synchronized for older app versions.
      const hiddenKeys = JSON.parse(localStorage.getItem("hidden_global_plan_keys") || "[]");
      const nextHiddenKeys = isHidden
        ? Array.from(new Set([...hiddenKeys, key]))
        : hiddenKeys.filter(item => item !== key);
      localStorage.setItem("hidden_global_plan_keys", JSON.stringify(nextHiddenKeys));
    }

    if (state.globalPlans) {
      state.globalPlans = state.globalPlans.map(item => {
        const matches = [item.id, item.presetKey, item.globalPlanId].filter(Boolean).map(String).includes(key);
        return matches ? { ...item, isHidden: Boolean(isHidden), is_hidden: Boolean(isHidden) } : item;
      });
    }

    this._userDataPromise = null;
    await this.loadGlobalPlans();
    const refreshedPlan = (state.globalPlans || []).find(item =>
      [item.id, item.presetKey, item.globalPlanId].filter(Boolean).map(String).includes(key)
    );
    return Boolean(refreshedPlan) && isPlanHidden(refreshedPlan) === Boolean(isHidden);
  },

  async deleteGlobalPlan(planId) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const { error } = await state.supabase
          .from("global_plans")
          .delete()
          .eq("id", planId);

        if (error) {
          console.error("Failed to delete global plan in Supabase:", error);
          showToast(`刪除計畫失敗: ${error.message || error}`);
          return false;
        }
      } catch (e) {
        console.error("Error deleting global plan in Supabase:", e);
        showToast(`刪除計畫出錯: ${e.message || e}`);
        return false;
      }
    } else {
      // LocalStorage mode
      const localGlobal = localStorage.getItem("global_plans_presets");
      if (localGlobal) {
        let list = JSON.parse(localGlobal);
        list = list.filter(p => p.id !== planId);
        localStorage.setItem("global_plans_presets", JSON.stringify(list));
      }
    }

    this._userDataPromise = null; // 💡 關鍵修復：清除資料加載快取以使快取失效
    await this.loadGlobalPlans();
    return true;
  },

  async fetchAnnouncements() {
    const CACHE_KEY = "church_announcements";
    const CACHE_TS_KEY = "church_announcements_fetched_at";
    const CACHE_TTL_MS = 5 * 60 * 1000; // 5 分鐘內不重新拉取

    // 共用：從 localStorage 讀取快取公告
    const getLocalCache = () => {
      try {
        const raw = localStorage.getItem(CACHE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    };

    // 共用：預設公告（全部快取失效時的退退模式）
    const FALLBACK_DEFAULT = [
      {
        id: 'default-welcome',
        title: '歡迎使用速讀挑戰系統！',
        content: '親愛的弟兄姊妹平安，歡迎加入教會季度速讀挑戰。讓我們一起藉著每日讀經，更加認識神、親近神！如有任何問題，請洽詢教會同工。',
        created_at: new Date().toISOString()
      }
    ];

    if (state.isSupabaseMode && state.supabase) {
      // 如果快取尚在 TTL 內，直接回傳 localStorage 中的版本
      const cachedTs = Number(localStorage.getItem(CACHE_TS_KEY) || 0);
      if (Date.now() - cachedTs < CACHE_TTL_MS) {
        const cached = getLocalCache();
        if (cached && cached.length > 0) return cached;
      }

      // 舊環境尚未部署 0141（新增 expires_at 欄位）時，帶 expires_at 的查詢
      // 每次都會 400（column does not exist），前景每 5 分鐘就洗一次 console。
      // 一旦這個 session 撞過一次，就記住，之後直接送精簡欄位、不再重試。
      const LEAN_COLUMNS = 'id, title, content, is_published, published_at, created_at, updated_at';
      const FULL_COLUMNS = 'id, title, content, is_published, published_at, expires_at, created_at, updated_at';
      const missingExpiresAt = window.__announcementExpiresAtMissing === true;

      try {
        let { data, error } = await state.supabase
          .from('church_announcements')
          .select(missingExpiresAt ? LEAN_COLUMNS : FULL_COLUMNS)
          .order('created_at', { ascending: false })
          .limit(50);

        // 舊環境尚未部署 0141 時先維持公告可讀；部署後自動取得到期時間。
        const isMissingColumnError = error && (
          error.code === '42703' || error.code === 'PGRST204' ||
          /expires_at/i.test(String(error.message || error.error || ''))
        );
        if (!missingExpiresAt && isMissingColumnError) {
          window.__announcementExpiresAtMissing = true;
          ({ data, error } = await state.supabase
            .from('church_announcements')
            .select(LEAN_COLUMNS)
            .order('created_at', { ascending: false })
            .limit(50));
        }

        if (error) {
          const isDegraded =
            error?.code === 'SUPABASE_EDGE_RUNTIME_SERVICE_DEGRADED' ||
            String(error?.message).toLowerCase().includes('503') ||
            String(error?.message).toLowerCase().includes('unavailable');
          if (isDegraded) {
            console.warn("[Announcements] Edge Runtime 暫時中斷，使用本地快取公告");
          } else {
            console.error("Error fetching announcements from Supabase:", error);
          }
          return getLocalCache() || FALLBACK_DEFAULT;
        }

        const result = data || [];
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify(result));
          localStorage.setItem(CACHE_TS_KEY, String(Date.now()));
        } catch { /* localStorage 滿了時靜默失效 */ }
        return result;

      } catch (e) {
        const isDegraded =
          String(e?.message).includes('503') ||
          String(e?.message).toLowerCase().includes('unavailable');
        if (isDegraded) {
          console.warn("[Announcements] Edge Runtime 503，從本地快取讀取公告");
        } else {
          console.error("Error fetching announcements:", e);
        }
        return getLocalCache() || FALLBACK_DEFAULT;
      }
    } else {
      return getLocalCache() || FALLBACK_DEFAULT;
    }
  },

  async saveAnnouncement(title, content, expiresAt = null) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const user = await this.getCurrentDbUser();
        const userId = user ? user.id : (state.currentUser ? state.currentUser.id : null);
        const { error } = await state.supabase
          .from('church_announcements')
          .insert([{ title, content, expires_at: expiresAt || null, created_by: userId }]);
        if (error) {
          console.error("Error saving announcement in Supabase:", error);
          showToast(`發布公告失敗: ${error.message || error}`);
          return false;
        }
        localStorage.removeItem("church_announcements_fetched_at");
        return true;
      } catch (e) {
        console.error("Error saving announcement:", e);
        return false;
      }
    } else {
      const current = await this.fetchAnnouncements();
      const newAnn = {
        id: Date.now().toString(),
        title,
        content,
        expires_at: expiresAt || null,
        created_at: new Date().toISOString()
      };
      current.unshift(newAnn);
      localStorage.setItem("church_announcements", JSON.stringify(current));
      return true;
    }
  },

  async updateAnnouncement(id, title, content, expiresAt = null) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const { error } = await state.supabase
          .from('church_announcements')
          .update({ title, content, expires_at: expiresAt || null })
          .eq('id', id);
        if (error) {
          console.error("Error updating announcement in Supabase:", error);
          showToast(`更新公告失敗: ${error.message || error}`);
          return false;
        }
        localStorage.removeItem("church_announcements_fetched_at");
        return true;
      } catch (e) {
        console.error("Error updating announcement:", e);
        return false;
      }
    }

    const current = await this.fetchAnnouncements();
    const index = current.findIndex(item => String(item.id) === String(id));
    if (index < 0) return false;
    current[index] = {
      ...current[index],
      title,
      content,
      expires_at: expiresAt || null,
      updated_at: new Date().toISOString()
    };
    localStorage.setItem("church_announcements", JSON.stringify(current));
    localStorage.removeItem("church_announcements_fetched_at");
    return true;
  },

  async deleteAnnouncement(id) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const { error } = await state.supabase
          .from('church_announcements')
          .delete()
          .eq('id', id);
        if (error) {
          console.error("Error deleting announcement in Supabase:", error);
          showToast(`刪除公告失敗: ${error.message || error}`);
          return false;
        }
        localStorage.removeItem("church_announcements_fetched_at");
        return true;
      } catch (e) {
        console.error("Error deleting announcement:", e);
        return false;
      }
    } else {
      let current = await this.fetchAnnouncements();
      current = current.filter(a => a.id !== id);
      localStorage.setItem("church_announcements", JSON.stringify(current));
      return true;
    }
  },

  // ── 經文注釋（#447、#470：passage_commentary、commentary_terms）────────
  // 閱讀器的查詢與快取規則在 js/data/commentary-repository.mjs（和 /read 讀經頁共用）：
  // 換章先查索引（localStorage 6 小時），這章有內容才抓那一章，詞條解釋等打開面板才抓。
  _commentaryRepository: null,

  _getCommentaryRepository() {
    if (!this._commentaryRepository) {
      this._commentaryRepository = createCommentaryRepository({
        from: table => state.supabase.from(table),
        storage: typeof localStorage !== "undefined" ? localStorage : null
      });
    }
    return this._commentaryRepository;
  },

  async fetchCommentaryIndex() {
    if (!state.isSupabaseMode || !state.supabase) return new Set();
    return this._getCommentaryRepository().fetchIndex();
  },

  // { rows, terms }：這一章的注釋全文＋這卷書的詞條清單。查詢失敗時丟錯。
  async fetchChapterCommentary(bookName, chapter) {
    if (!state.isSupabaseMode || !state.supabase) return { rows: [], terms: [] };
    return this._getCommentaryRepository().fetchChapter(bookName, chapter);
  },

  // Map(id → 詞條全文)。查詢失敗時丟錯，讓面板顯示重試。
  async fetchCommentaryTermDetails(ids) {
    if (!state.isSupabaseMode || !state.supabase) return new Map();
    return this._getCommentaryRepository().fetchTermDetails(ids);
  },

  _invalidatePassageCommentaryCache() {
    if (this._commentaryRepository) {
      this._commentaryRepository.invalidate();
      return;
    }
    try { localStorage.removeItem(COMMENTARY_INDEX_CACHE_KEY); } catch (_error) {}
  },

  // 後台用：含未發布的全部注釋（整章＋節注釋）。失敗回 null。
  async fetchAllPassageCommentaryForAdmin() {
    if (!state.isSupabaseMode || !state.supabase) return [];
    const { data, error } = await fetchAllRows(() => state.supabase
      .from("passage_commentary")
      .select("id, book, chapter, verse_start, verse_end, title, content, topic_tags, source, is_published, review_status, review_note, source_text, source_ref, created_at, updated_at"));
    if (error) {
      console.error("[db] fetchAllPassageCommentaryForAdmin failed:", error);
      return null;
    }
    return data || [];
  },

  // verseStart 空白＝整章注釋（一章一則）；有值＝節注釋（verseEnd 空白＝單一節）。
  // isPublished 傳 null＝不動發布狀態（審核中的注釋由審核流程決定，#471）。
  async savePassageCommentary({ id = null, book, chapter, verseStart = null, verseEnd = null, title = "", content, topicTags = [], source = "", isPublished = true }) {
    if (!state.isSupabaseMode || !state.supabase) {
      showToast("離線模式無法編輯經文注釋。");
      return false;
    }
    const range = normalizeVerseRange(verseStart, verseEnd);
    const payload = {
      book,
      chapter: Number(chapter),
      verse_start: range ? range.start : null,
      verse_end: range ? range.end : null,
      title: String(title || "").trim(),
      content: String(content || "").trim(),
      topic_tags: normalizeTopicTags(topicTags),
      source: String(source || "").trim()
    };
    if (isPublished !== null) payload.is_published = isPublished !== false;
    let error;
    if (id) {
      ({ error } = await state.supabase.from("passage_commentary").update(payload).eq("id", id));
    } else {
      const user = await this.getCurrentDbUser();
      ({ error } = await state.supabase
        .from("passage_commentary")
        .insert([{ ...payload, created_by: user ? user.id : null }]));
    }
    if (error) {
      console.error("[db] savePassageCommentary failed:", error);
      const duplicate = error.code === "23505" || /duplicate|unique/i.test(String(error.message || ""));
      const duplicateMessage = range ? "這幾節已經有一則同範圍的注釋了，請在清單中編輯它。" : "這一章已經有整章注釋了，請在清單中編輯它。";
      showToast(duplicate ? duplicateMessage : `儲存注釋失敗：${error.message || error}`);
      return false;
    }
    this._invalidatePassageCommentaryCache();
    return true;
  },

  async deletePassageCommentary(id) {
    if (!state.isSupabaseMode || !state.supabase || !id) return false;
    const { error } = await state.supabase.from("passage_commentary").delete().eq("id", id);
    if (error) {
      console.error("[db] deletePassageCommentary failed:", error);
      showToast(`刪除注釋失敗：${error.message || error}`);
      return false;
    }
    this._invalidatePassageCommentaryCache();
    return true;
  },

  // 後台用：含未發布的全部詞條。失敗回 null。
  async fetchAllCommentaryTermsForAdmin() {
    if (!state.isSupabaseMode || !state.supabase) return [];
    const { data, error } = await fetchAllRows(() => state.supabase
      .from("commentary_terms")
      .select("id, term, aliases, definition, topic_tags, book, chapter, verse_start, verse_end, source, is_published, created_at, updated_at"));
    if (error) {
      console.error("[db] fetchAllCommentaryTermsForAdmin failed:", error);
      return null;
    }
    return data || [];
  },

  // scope："book"（整卷）、"chapter"（整章）、"verses"（指定節）。
  async saveCommentaryTerm({ id = null, term, aliases = [], definition, topicTags = [], book, scope = "book", chapter = null, verseStart = null, verseEnd = null, source = "", isPublished = true }) {
    if (!state.isSupabaseMode || !state.supabase) {
      showToast("離線模式無法編輯詞條。");
      return false;
    }
    const name = String(term || "").trim();
    const range = scope === "verses" ? normalizeVerseRange(verseStart, verseEnd) : null;
    const chapterNumber = scope === "book" ? null : Number(chapter) || null;
    const payload = {
      term: name,
      aliases: parseTermAliases(aliases).filter(alias => alias.toLowerCase() !== name.toLowerCase()),
      definition: String(definition || "").trim(),
      topic_tags: normalizeTopicTags(topicTags),
      book,
      chapter: chapterNumber,
      verse_start: range && chapterNumber ? range.start : null,
      verse_end: range && chapterNumber ? range.end : null,
      source: String(source || "").trim(),
      is_published: isPublished !== false
    };
    let error;
    if (id) {
      ({ error } = await state.supabase.from("commentary_terms").update(payload).eq("id", id));
    } else {
      const user = await this.getCurrentDbUser();
      ({ error } = await state.supabase
        .from("commentary_terms")
        .insert([{ ...payload, created_by: user ? user.id : null }]));
    }
    if (error) {
      console.error("[db] saveCommentaryTerm failed:", error);
      showToast(`儲存詞條失敗：${error.message || error}`);
      return false;
    }
    this._invalidatePassageCommentaryCache();
    return true;
  },

  async deleteCommentaryTerm(id) {
    if (!state.isSupabaseMode || !state.supabase || !id) return false;
    const { error } = await state.supabase.from("commentary_terms").delete().eq("id", id);
    if (error) {
      console.error("[db] deleteCommentaryTerm failed:", error);
      showToast(`刪除詞條失敗：${error.message || error}`);
      return false;
    }
    this._invalidatePassageCommentaryCache();
    return true;
  },

  // ── 經文注釋審核（#471）：全部走 RPC，SQL 端檢查管理員或被指派的審核者 ──────────
  async _callCommentaryReviewRpc(functionName, args = {}) {
    if (!state.isSupabaseMode || !state.supabase) {
      return { success: false, message: "登入後才能審核經文注釋。" };
    }
    try {
      const { data, error } = await state.supabase.rpc(functionName, args);
      if (error) {
        console.warn(`[CommentaryReview] ${functionName} failed: ${JSON.stringify(error)}`);
        return { success: false, error, message: commentaryReviewErrorMessage(error) };
      }
      return { success: true, data };
    } catch (error) {
      console.warn(`[CommentaryReview] ${functionName} failed: ${String(error)}`);
      return { success: false, error, message: commentaryReviewErrorMessage(error) };
    }
  },

  // { isAdmin, books, items }：指派給我的書卷，與那些書卷裡還在流程中的注釋。
  async fetchMyCommentaryReviews() {
    const result = await this._callCommentaryReviewRpc("get_my_commentary_reviews");
    if (!result.success) return { ...result, isAdmin: false, books: [], items: [] };
    const data = result.data || {};
    return {
      success: true,
      isAdmin: data.is_admin === true,
      books: Array.isArray(data.books) ? data.books : [],
      items: Array.isArray(data.items) ? data.items : []
    };
  },

  // decision："approve"（通過）或 "return"（退回，note 必填）。title／content 是審核者改過的譯文。
  async reviewCommentary({ id, decision, title = null, content = null, note = "" }) {
    return this._callCommentaryReviewRpc("review_commentary", {
      p_id: id, p_decision: decision, p_title: title, p_content: content, p_note: note || ""
    });
  },

  async fetchCommentaryReviewOverview() {
    const result = await this._callCommentaryReviewRpc("get_commentary_review_overview");
    return result.success ? { success: true, books: Array.isArray(result.data) ? result.data : [] } : { ...result, books: [] };
  },

  async setCommentaryReviewers(book, profileIds) {
    const result = await this._callCommentaryReviewRpc("set_commentary_reviewers", {
      p_book: book, p_profile_ids: Array.from(new Set((profileIds || []).map(String)))
    });
    return result.success ? { success: true, books: Array.isArray(result.data) ? result.data : [] } : result;
  },

  async resubmitCommentary({ id, title = null, content = null }) {
    return this._callCommentaryReviewRpc("resubmit_commentary", { p_id: id, p_title: title, p_content: content });
  },

  // 只發布「通過待發布」的：ids 發布那幾則，book 發布整卷。
  async publishApprovedCommentary({ ids = null, book = null } = {}) {
    const result = await this._callCommentaryReviewRpc("publish_approved_commentary", {
      p_ids: Array.isArray(ids) && ids.length ? ids : null,
      p_book: book || null
    });
    if (result.success) this._invalidatePassageCommentaryCache();
    return result.success ? { success: true, published: Number(result.data?.published) || 0 } : result;
  },

  // 通知鈴（合併進 care／quiz／exam 通知）。
  async fetchCommentaryReviewNotifications() {
    return this._dedupRead("commentaryReviewNotifications", async () => {
      const result = await this._callCommentaryReviewRpc("get_commentary_review_notifications");
      return result.success
        ? { data: (Array.isArray(result.data) ? result.data : []).map(toBellNotification), error: null }
        : { data: [], error: result.error || new Error(result.message) };
    });
  },

  async acknowledgeCommentaryReviewNotification(notificationId = null) {
    const result = await this._callCommentaryReviewRpc("mark_commentary_review_notifications_read", {
      p_notification_id: notificationId || null
    });
    return { error: result.success ? null : (result.error || new Error(result.message)) };
  },

  // 回報對話串（migration 0153）：未讀數字，餵鈴鐺 / 通知中心。
  async fetchIssueThreadUnread() {
    if (!state.isSupabaseMode || !state.supabase) {
      return { total: 0, error: null };
    }
    return this._dedupRead("issueThreadUnread", async () => {
      try {
        const { data, error } = await state.supabase.rpc("issue_thread_unread_summary", {});
        if (error) return { total: 0, error };
        return { total: Number(data && data.total) || 0, role: data && data.role, error: null };
      } catch (error) {
        return { total: 0, error };
      }
    });
  },

  // Every getFeatureSetting(key) call used to be its own `.eq("key",…)` request
  // — a cold load asks for 3-4 different keys → 3-4 nlc-data POSTs. Fetch the
  // whole (tiny) allowlist in one `.in("key",[…])` and serve every key from a
  // short-lived per-load cache. Writes invalidate it; a 10 s TTL self-heals.
  FEATURE_SETTING_KEYS: ["pastoral_sharing_wall", "daily_quiz", "speed_reading_exam"],
  _featureSettings: null,        // { map: {key:bool}, at: number } | null
  _featureSettingsInflight: null,
  _invalidateFeatureSettings() { this._featureSettings = null; },
  async _featureSettingsMap() {
    const FRESH_MS = 10000;
    if (this._featureSettings && Date.now() - this._featureSettings.at < FRESH_MS) {
      return this._featureSettings.map;
    }
    if (this._featureSettingsInflight) return this._featureSettingsInflight;
    this._featureSettingsInflight = (async () => {
      try {
        const { data, error } = await state.supabase
          .from("app_feature_settings")
          .select("key, enabled")
          .in("key", this.FEATURE_SETTING_KEYS);
        if (error) return null;
        const map = {};
        (data || []).forEach(row => { map[row.key] = row.enabled === true; });
        this._featureSettings = { map, at: Date.now() };
        return map;
      } catch (_) {
        return null;
      }
    })().finally(() => { this._featureSettingsInflight = null; });
    return this._featureSettingsInflight;
  },

  async getFeatureSetting(key, fallback = false) {
    if (!this.FEATURE_SETTING_KEYS.includes(key)) {
      return { enabled: Boolean(fallback), error: new Error("unknown_feature_setting") };
    }

    if (state.isSupabaseMode && state.supabase) {
      const map = await this._featureSettingsMap();
      if (map) {
        return { enabled: key in map ? map[key] : Boolean(fallback), error: null };
      }
      // map load failed → fall through to the localStorage / fallback path below.
    }

    const stored = localStorage.getItem(`nlc_feature_${key}`);
    return {
      enabled: stored === null ? Boolean(fallback) : stored === "true",
      error: null
    };
  },

  async updateFeatureSetting(key, enabled) {
    const allowedKeys = new Set(["pastoral_sharing_wall", "daily_quiz", "speed_reading_exam"]);
    if (!allowedKeys.has(key)) return { error: new Error("unknown_feature_setting") };
    if (!state.currentUser || getUserRoleCode(state.currentUser) !== "admin") {
      return { error: new Error("admin_required") };
    }

    const normalized = enabled === true;
    if (state.isSupabaseMode && state.supabase) {
      try {
        const { data, error } = await state.supabase
          .from("app_feature_settings")
          .upsert({
            key,
            enabled: normalized,
            updated_by: state.currentProfileId || state.currentUser.id || null
          }, { onConflict: "key" })
          .select("key, enabled")
          .single();
        if (error) return { error };
        this._invalidateFeatureSettings();
        return { data, error: null };
      } catch (error) {
        return { error };
      }
    }

    localStorage.setItem(`nlc_feature_${key}`, String(normalized));
    this._invalidateFeatureSettings();
    return { data: { key, enabled: normalized }, error: null };
  },

  // 系統管理員發出的通知：一律遮成「系統管理員」，不外露本名。
  _maskAdminSender(rows) {
    if (!Array.isArray(rows)) return rows;
    rows.forEach((row) => {
      const s = row && row.sender;
      const code = s && (s.role_definition?.code || s.role_definition?.[0]?.code);
      if (code === "admin") {
        s.name = "系統管理員";
        if ("role_id" in s) s.role_id = null;
      }
    });
    return rows;
  },

  async fetchCareReminders() {
    return this._dedupRead("careReminders", () => this._fetchCareRemindersImpl());
  },
  async _fetchCareRemindersImpl() {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const profileId = state.currentProfileId;
        if (!profileId) return { data: [], error: null };
        const { data, error } = await state.supabase
          .from("care_reminders")
          .select(`
            id,
            reason,
            message,
            status,
            sent_on,
            plan_key,
            sender:profiles!sender_id (
              name,
              role_id,
              role_definition:role_definitions!profiles_role_definition_fkey (code, label)
            )
          `)
          .eq("recipient_id", profileId)
          .eq("status", "unread")
          .order("created_at", { ascending: false });
        return { data: this._maskAdminSender(data || []), error };
      } catch (e) {
        return { data: [], error: e };
      }
    }
    return { data: [], error: null };
  },

  async acknowledgeCareReminder(reminderId) {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const { error } = await state.supabase
          .from("care_reminders")
          .update({ status: "read", read_at: new Date().toISOString() })
          .eq("id", reminderId);
        return { error };
      } catch (e) {
        return { error: e };
      }
    }
    return { error: null };
  },

  async fetchAllNotifications() {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const profileId = state.currentProfileId;
        if (!profileId) return { data: [], error: null };
        const { data, error } = await state.supabase
          .from("care_reminders")
          .select(`
            id,
            reason,
            message,
            status,
            sent_on,
            plan_key,
            sender:profiles!sender_id (
              name,
              role_id,
              role_definition:role_definitions!profiles_role_definition_fkey (code, label)
            )
          `)
          .eq("recipient_id", profileId)
          .order("created_at", { ascending: false })
          .limit(20);
        return { data: this._maskAdminSender(data || []), error };
      } catch (e) {
        return { data: [], error: e };
      }
    }
    return { data: [], error: null };
  },

  async acknowledgeAllCareReminders() {
    if (state.isSupabaseMode && state.supabase) {
      try {
        const profileId = state.currentProfileId;
        if (!profileId) return { error: new Error("未登入") };
        const { error } = await state.supabase
          .from("care_reminders")
          .update({ status: "read", read_at: new Date().toISOString() })
          .eq("recipient_id", profileId)
          .eq("status", "unread");
        return { error };
      } catch (e) {
        return { error: e };
      }
    }
    return { error: null };
  },

  // 💌 getTodayCareReminderFor – 打開關心對話框時，先看看今天是否已經傳過
  // 一則給這位成員。提醒一天一則、送出後不能改（#574），對話框據此唯讀顯示
  // 今天送出的內容，而不是讓人再送一次才撞到「今天已提醒過」。
  async getTodayCareReminderFor(recipientId, planKey = "") {
    if (!state.isSupabaseMode || !state.supabase) {
      return { data: null, error: null };
    }
    const senderId = state.currentProfileId || (state.currentUser && state.currentUser.id) || null;
    if (!senderId || !recipientId) return { data: null, error: null };
    const todayStr = new Date().toISOString().slice(0, 10);
    try {
      const { data, error } = await state.supabase
        .from("care_reminders")
        .select("id, reason, message, status, sent_on")
        .eq("sender_id", senderId)
        .eq("recipient_id", recipientId)
        .eq("plan_key", String(planKey || ""))
        .eq("sent_on", todayStr)
        .maybeSingle();
      if (error) return { data: null, error };
      return { data: data || null, error: null };
    } catch (error) {
      return { data: null, error };
    }
  },

  // 💌 sendCareReminder – 領袖對組員傳送關心提醒
  // recipientId: 收件人 profile ID (UUID)
  // reason: 'behind' | 'inactive' | 'care' | 'encouragement'
  // message: 關心訊息文字 (最多 300 字)
  // planKey: 計畫識別碼 (presetKey 或 globalPlanId)
  // 一天一則、送出後不能改：同一天對同一人再送一次，server 回 409
  // care_reminder_already_sent（#574）。
  async sendCareReminder({ recipientId, reason, message, planKey = "" }) {
    // 輸入驗證
    const validReasons = ["behind", "inactive", "care", "encouragement"];
    if (!recipientId || typeof recipientId !== "string" || !recipientId.trim()) {
      return { error: new Error("收件人 ID 不可為空") };
    }
    if (!validReasons.includes(reason)) {
      return { error: new Error(`無效的關心原因：${reason}`) };
    }
    const trimmedMsg = String(message || "").trim();
    if (!trimmedMsg) {
      return { error: new Error("關心訊息不可為空") };
    }
    if (trimmedMsg.length > 300) {
      return { error: new Error("訊息不能超過 300 字") };
    }

    // 生產模式：透過 nlc-data 的 send_care_reminder action 安全送出（server 端強制 sender_id）
    if (state.isSupabaseMode && state.supabase) {
      try {
        if (typeof auth === "undefined" || !auth.isLoggedIn()) {
          return { error: new Error("請先登入後再傳送關心提醒") };
        }
        const cfg = state.supabaseConfig || {};
        const accessToken = await auth.getValidAccessToken();
        const response = await fetchNlcTracked(
          cfg.url.replace(/\/+$/, "") + "/functions/v1/nlc-data",
          {
            method: "POST",
            headers: {
              apikey: cfg.anonKey,
              Authorization: "Bearer " + accessToken,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              action: "send_care_reminder",
              payload: {
                recipient_id: recipientId,
                reason: reason,
                message: trimmedMsg,
                plan_key: String(planKey || "")
              }
            })
          },
          { action: "send_care_reminder" }
        );
        // 繞過資料層客戶端的寫入：清掉共用的讀取結果（#631）
        state.supabase?.invalidateReads?.();
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (payload.error === "care_reminder_already_sent" || payload.code === "23505") {
            return { error: new Error("今天已提醒過這位了，明天可以再提醒。") };
          }
          // Only the scope check answers 403. A 42501 can also come from the
          // reminder trigger (immutable fields), so it is not a scope signal.
          if (response.status === 403 || payload.error === "pastoral_reminder_scope_required") {
            return { error: new Error("此成員不在您的牧養範圍內") };
          }
          return { error: new Error(payload.error || "傳送失敗") };
        }
        return { error: null, data: payload.data || null };
      } catch (e) {
        return { error: e };
      }
    }
    return { error: new Error("目前為離線模式，無法傳送關心提醒") };
  },

  // 📊 syncRegistrationStatisticsToSheet – 將報名與註冊統計覆寫到 Google 試算表
  // 透過 nlc-data 的 sync_registration_stats_sheet action（server 端驗證 admin 身分後轉發到 Apps Script Web App）
  async syncRegistrationStatisticsToSheet({ planName, greatRegions, pastoralZones, summary } = {}) {
    if (typeof auth === "undefined" || !auth.isLoggedIn()) {
      return { success: false, message: "請先登入後再試。" };
    }
    try {
      const cfg = state.supabaseConfig || {};
      const accessToken = await auth.getValidAccessToken();
      const response = await fetchNlcTracked(
        cfg.url.replace(/\/+$/, "") + "/functions/v1/nlc-data",
        {
          method: "POST",
          headers: {
            apikey: cfg.anonKey,
            Authorization: "Bearer " + accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            action: "sync_registration_stats_sheet",
            payload: {
              plan_name: String(planName || ""),
              great_regions: Array.isArray(greatRegions) ? greatRegions : [],
              pastoral_zones: Array.isArray(pastoralZones) ? pastoralZones : [],
              summary: summary || {}
            }
          })
        },
        { action: "sync_registration_stats_sheet" }
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        return { success: false, message: result.error || "更新到 Google 試算表失敗" };
      }
      return { success: true };
    } catch (e) {
      return { success: false, message: e.message || "更新到 Google 試算表失敗" };
    }
  }
};

// Exposed so other modules (e.g. js/modules/home.js's pastoral verse wall)
// can page through a whole-church query safely instead of hand-rolling
// their own loop or, worse, leaving a query unpaginated. See fetchAllRows's
// own comment above for why an unpaginated select silently truncates once
// a result set passes PostgREST's default row cap.
db.fetchAllRows = fetchAllRows;

// ── 首頁「雲柱測驗」(lightning quiz, migration 0202) ───────────────────────
// 完全獨立於 daily_quiz／speed_reading_exam；題型渲染/判分共用
// js/modules/quiz-question-types.mjs。RPC 名稱與 nlc-data 白名單
// （LIGHTNING_QUIZ_RPC_FUNCTIONS）一一對應。
db._lightningQuizErrorMessage = function(error) {
  const raw = String(error && (error.message || error.error || error.details) || error || "");
  const normalized = raw.toLowerCase();
  if (normalized.includes("statement timeout")
    || normalized.includes("canceling statement")
    || normalized.includes("query timeout")
    || normalized.includes("57014")) {
    return "雲柱測驗載入逾時，請稍後再試。";
  }
  if (normalized.includes("pgrst202")
    || normalized.includes("could not find the function")
    || normalized.includes("schema cache")) {
    return "雲柱測驗資料庫版本尚未更新，請通知管理員完成系統更新。";
  }
  const messages = {
    lightning_quiz_not_found: "找不到這一題，請重新整理頁面後再試一次。",
    lightning_quiz_outside_window: "現在不是這一題的作答時段。",
    lightning_quiz_already_answered: "這一題已經作答過了。",
    lightning_quiz_not_started: "請先按下開始作答。",
    lightning_quiz_window_closed: "作答時間已截止，無法再送出答案。",
    lightning_quiz_admin_required: "只有系統管理員可以管理雲柱測驗。",
    lightning_quiz_invalid_time_window: "顯示時段設定不正確，結束時間必須晚於開始時間。",
    lightning_quiz_has_attempts: "這一題已經有人作答，不能刪除。",
    lightning_quiz_locked: "這一題已經開始或已有人作答，題目已鎖定；要沿用請按「複製成新題」。",
    lightning_quiz_date_taken: "這一天已經排了另一題；一天只能排一題，請先把那一題取消排程或換日期。",
    lightning_quiz_day_full: "這一天已經有 5 題了（準備中和已排程都算），一天最多 5 題；請換一天，或先刪掉用不到的題目。",
    lightning_quiz_window_passed: "這個時段已經開始或結束了，請改成還沒到的日期或時間。",
    lightning_quiz_invalid_status_transition: "目前的狀態不能這樣切換，請重新整理後再試。",
    lightning_quiz_missing_fields: "請完整填寫題目內容後再儲存。",
    lightning_quiz_week_required: "請選擇要看的週。",
    lightning_quiz_weekdays_required: "請至少選一天。",
    lightning_quiz_import_empty: "沒有可以匯入的題目。",
    lightning_quiz_import_too_many: "一次最多匯入 60 題。",
    lightning_quiz_import_duplicate_date: "這次匯入有兩題排在同一天，請重新整理後再試。",
    lightning_quiz_import_invalid_item: "有題目的內容不完整，這次一題都沒有匯入。",
    lightning_quiz_ranking_invalid_days: "公布天數只能是 1～7 天。",
    lightning_quiz_ranking_invalid_excluded: "排除名單格式不正確，請重新整理後再試。",
    lightning_quiz_ranking_no_questions: "這週沒有已排程的雲柱測驗，無法公布。",
    lightning_quiz_ranking_week_not_ended: "這週還有題目沒結束，等全部結束後才能公布。",
    lightning_quiz_ranking_not_published: "這週的名次目前沒有公布。",
    voucher_merchant_required: "你的帳號目前沒有查看權限。",
    voucher_merchant_invalid_month: "月份不正確，請重新選擇。",
    voucher_merchant_query_too_short: "請輸入中文，或至少兩個英文或數字。",
    voucher_merchant_not_eligible: "這個帳號還不能指定：要先登入過速讀 App 一次，且帳號是啟用中。",
    voucher_merchant_invalid: "沒有選到帳號，請重新整理後再試。",
    lightning_quiz_voucher_not_found: "找不到這張兌換券，請重新整理後再試。",
    lightning_quiz_voucher_already_redeemed: "這張兌換券已經兌換過了。",
    lightning_quiz_voucher_expired: "這張兌換券已經過期了。",
    lightning_quiz_voucher_void: "這張兌換券已作廢（重新公布時不在名單上）。",
    // 比 lightning_quiz_voucher_invalid 長的要放前面（依序找第一個包含的代碼）
    lightning_quiz_voucher_invalid_expiry: "新的有效期限要在今天到一年內。",
    lightning_quiz_voucher_invalid: "沒有選到要更改的兌換券，請重新整理後再試。",
    lightning_quiz_invalid_answer_key: "新的正解不完整或跟題目對不上，請檢查後再存。",
    lightning_quiz_correction_not_published: "只有已排程的題目才需要更正答案；準備中的題目請直接編輯。",
    profile_required: "找不到你的帳號資料，請登出後再登入一次。"
  };
  const key = Object.keys(messages).find(code => raw.includes(code));
  if (!key) return "雲柱測驗資料處理失敗，請稍後再試。";
  // 文字匯入會帶上是哪一天／第幾題（例：lightning_quiz_date_taken:2026-10-09），一起告訴管理員
  const detail = raw.match(/lightning_quiz_(?:date_taken|window_passed):(\d{4}-\d{2}-\d{2})/);
  const itemNo = raw.match(/lightning_quiz_import_invalid_item:(\d+)/);
  if (detail) return `${detail[1]}：${messages[key]}（這次一題都沒有匯入）`;
  // #718：新增、改日期、匯入都可能撞到一天 5 題的上限；帶日期就說是哪一天
  const fullDay = raw.match(/lightning_quiz_day_full:(\d{4}-\d{2}-\d{2})/);
  if (key === "lightning_quiz_day_full" && fullDay) return `${fullDay[1]}：${messages[key]}`;
  if (itemNo) return `第 ${itemNo[1]} 題：${messages[key]}`;
  return messages[key];
};

db._callLightningQuizRpc = async function(functionName, args = {}) {
  if (!state.isSupabaseMode || !state.supabase) {
    return { success: false, message: "登入後才能使用雲柱測驗。" };
  }
  try {
    const { data, error } = await state.supabase.rpc(functionName, args);
    if (error) {
      const errorDetails = error && typeof error === "object"
        ? { message: error.message || null, code: error.code || null, status: error.status || null }
        : { message: String(error || "unknown_error") };
      console.warn(`[LightningQuiz] ${functionName} failed: ${JSON.stringify(errorDetails)}`);
      return { success: false, error, message: this._lightningQuizErrorMessage(error) };
    }
    return { success: true, data };
  } catch (error) {
    const errorDetails = error && typeof error === "object"
      ? { message: error.message || null, code: error.code || null, status: error.status || null }
      : { message: String(error || "unknown_error") };
    console.warn(`[LightningQuiz] ${functionName} failed: ${JSON.stringify(errorDetails)}`);
    return { success: false, error, message: this._lightningQuizErrorMessage(error) };
  }
};

db.getTodaysLightningQuiz = async function() {
  return this._callLightningQuizRpc("get_todays_lightning_quiz", {});
};

db.startLightningQuizAttempt = async function(questionId) {
  if (!questionId) return { success: false, message: "找不到這一題。" };
  return this._callLightningQuizRpc("start_lightning_quiz_attempt", { p_question_id: questionId });
};

db.submitLightningQuizAttempt = async function(questionId, response) {
  if (!questionId) return { success: false, message: "找不到這一題。" };
  return this._callLightningQuizRpc("submit_lightning_quiz_attempt", {
    p_question_id: questionId,
    p_response: response
  });
};

// 會友「我的測驗」：只有已發布且時段已結束的活動，才會連同正解一起回傳。
db.getMyLightningQuizHistory = async function(fromDate, toDate) {
  return this._callLightningQuizRpc("get_my_lightning_quiz_history", {
    p_from: fromDate || null,
    p_to: toDate || null
  });
};

db.adminListLightningQuizQuestions = async function(fromDate, toDate) {
  return this._callLightningQuizRpc("admin_list_lightning_quiz_questions", {
    p_from: fromDate || null,
    p_to: toDate || null
  });
};

// 新增一律是草稿；開始後鎖定（詳解也一起鎖）。
// explanation 沒給（undefined）＝不動原本的詳解；空字串＝清掉。
db.adminUpsertLightningQuizQuestion = async function(question) {
  const q = question || {};
  return this._callLightningQuizRpc("admin_upsert_lightning_quiz_question", {
    p_id: q.id || null,
    p_rise_date: q.riseDate || null,
    p_rise_time_start: q.riseTimeStart || null,
    p_rise_time_end: q.riseTimeEnd || null,
    p_question_type: q.questionType || null,
    p_payload: q.payload || null,
    p_answer_key: q.answerKey ?? null,
    p_explanation: typeof q.explanation === "string" ? q.explanation : null
  });
};

// 開始後更正正解／詳解（#616）：已送出的作答由伺服器重新判對錯。
// explanation 沒給（undefined）＝不動原本的詳解。
// 回傳 { changed, answerChanged, attemptsRescored, becameCorrect, becameWrong, weekStart, weekRankingPublished, … }
db.adminSetLightningQuizAnswerKey = async function(id, answerKey, explanation) {
  if (!id) return { success: false, message: "找不到這一題。" };
  return this._callLightningQuizRpc("admin_set_lightning_quiz_answer_key", {
    p_question_id: id,
    p_answer_key: answerKey ?? null,
    p_explanation: typeof explanation === "string" ? explanation : null
  });
};

// status：published（排程）、draft（取消排程，只有開始前可以）。
db.adminSetLightningQuizStatus = async function(id, status) {
  if (!id) return { success: false, message: "找不到這一題。" };
  return this._callLightningQuizRpc("admin_set_lightning_quiz_status", { p_id: id, p_status: status });
};

db.adminDeleteLightningQuizQuestion = async function(id) {
  if (!id) return { success: false, message: "找不到這一題。" };
  return this._callLightningQuizRpc("admin_delete_lightning_quiz_question", { p_id: id });
};

db.adminGetLightningQuizTrend = async function(fromDate, toDate) {
  return this._callLightningQuizRpc("admin_get_lightning_quiz_trend", {
    p_from: fromDate || null,
    p_to: toDate || null
  });
};

// 排程規則（#310）：哪幾天有雲柱測驗（ISO：1＝週一）與預設時段 "HH:MM"。
db.adminGetLightningQuizSettings = async function() {
  return this._callLightningQuizRpc("admin_get_lightning_quiz_settings", {});
};

db.adminSaveLightningQuizSettings = async function({ weekdays, timeStart, timeEnd }) {
  return this._callLightningQuizRpc("admin_save_lightning_quiz_settings", {
    p_weekdays: weekdays,
    p_time_start: timeStart,
    p_time_end: timeEnd
  });
};

// 文字匯入（#310）：一次寫入多題，全部成功或全部失敗。schedule＝匯入後直接排程。
db.adminImportLightningQuizQuestions = async function(items, schedule) {
  if (!Array.isArray(items) || !items.length) return { success: false, message: "沒有可以匯入的題目。" };
  return this._callLightningQuizRpc("admin_import_lightning_quiz_questions", {
    p_items: items,
    p_schedule: schedule === true
  });
};

// 週統計（#311）：每週一列，給週趨勢圖。
db.adminGetLightningQuizWeeks = async function(fromDate, toDate) {
  return this._callLightningQuizRpc("admin_get_lightning_quiz_weeks", {
    p_from: fromDate || null,
    p_to: toDate || null
  });
};

// 某一週（週一到週日）的逐人彙總與應答人數；彙總在前端做（lightning-quiz-analytics.mjs）。
db.adminGetLightningQuizWeek = async function(weekStart) {
  if (!weekStart) return { success: false, message: "請選擇要看的週。" };
  return this._callLightningQuizRpc("admin_get_lightning_quiz_week", { p_week_start: weekStart });
};

// 單一活動的作答明細：逐人名單（含未送出的 in_progress）與各牧區／大區
// 應答人數。彙總成牧區／大區分析在前端做（lightning-quiz-analytics.mjs）。
db.adminGetLightningQuizResults = async function(questionId) {
  if (!questionId) return { success: false, message: "找不到這筆統計資料。" };
  return this._callLightningQuizRpc("admin_get_lightning_quiz_results", { p_question_id: questionId });
};

// 每週前三名（#429）。首頁：最新一份還在公布期間的前三名＋自己這週的結果。
db.getLightningQuizWeekRanking = async function() {
  return this._callLightningQuizRpc("get_lightning_quiz_week_ranking", {});
};

// 後台：某週每一天的答對名單（依秒數）＋目前的公布狀態。
db.adminGetLightningQuizWeekRanking = async function(weekStart) {
  if (!weekStart) return { success: false, message: "請選擇要看的週。" };
  return this._callLightningQuizRpc("admin_get_lightning_quiz_week_ranking", { p_week_start: weekStart });
};

// 後台：公布。excluded＝{ "YYYY-MM-DD": [userId, …] }；前三名由伺服器依排除名單重算。
db.adminPublishLightningQuizWeekRanking = async function(weekStart, excluded, displayDays) {
  if (!weekStart) return { success: false, message: "請選擇要看的週。" };
  return this._callLightningQuizRpc("admin_publish_lightning_quiz_week_ranking", {
    p_week_start: weekStart,
    p_excluded: excluded || {},
    p_display_days: displayDays
  });
};

db.adminRevokeLightningQuizWeekRanking = async function(weekStart) {
  if (!weekStart) return { success: false, message: "請選擇要看的週。" };
  return this._callLightningQuizRpc("admin_revoke_lightning_quiz_week_ranking", { p_week_start: weekStart });
};

// 英雄榜兌換券（#445）。會友：自己的券、在店裡由本人確認兌換。
db.getMyLightningQuizVouchers = async function() {
  return this._callLightningQuizRpc("get_my_lightning_quiz_vouchers", {});
};

db.redeemMyLightningQuizVoucher = async function(voucherId) {
  if (!voucherId) return { success: false, message: "找不到這張兌換券，請重新整理後再試。" };
  return this._callLightningQuizRpc("redeem_my_lightning_quiz_voucher", { p_voucher_id: voucherId });
};

// 後台：某週的兌換清單（weekStart 留空＝全部週）；手動標記兌換／撤銷兌換。
db.adminListLightningQuizVouchers = async function(weekStart) {
  return this._callLightningQuizRpc("admin_list_lightning_quiz_vouchers", { p_week_start: weekStart || null });
};

db.adminSetLightningQuizVoucherRedeemed = async function(voucherId, redeemed) {
  if (!voucherId) return { success: false, message: "找不到這張兌換券，請重新整理後再試。" };
  return this._callLightningQuizRpc("admin_set_lightning_quiz_voucher_redeemed", {
    p_voucher_id: voucherId,
    p_redeemed: redeemed === true
  });
};

// 後台：一次改多張券的有效期限（#614）；只改可使用／已過期的，其他的伺服器會跳過。
db.adminSetLightningQuizVouchersExpiry = async function(voucherIds, expiresOn) {
  const ids = Array.isArray(voucherIds) ? voucherIds.filter(Boolean) : [];
  if (!ids.length) return { success: false, message: "請先勾選要更改的兌換券。" };
  if (!expiresOn) return { success: false, message: "請選擇新的有效期限。" };
  return this._callLightningQuizRpc("admin_set_lightning_quiz_vouchers_expiry", {
    p_voucher_ids: ids,
    p_expires_on: expiresOn
  });
};

// 克勞斯店家（#679）。入口判斷要安靜：migration 或 nlc-data 還沒部署時，就是沒有入口。
db.getVoucherMerchantAccess = async function() {
  if (!state.isSupabaseMode || !state.supabase) return { success: false, isMerchant: false };
  try {
    const { data, error } = await state.supabase.rpc("get_my_voucher_merchant_access", {});
    if (error) return { success: false, isMerchant: false };
    return { success: true, isMerchant: data?.isMerchant === true };
  } catch (_error) {
    return { success: false, isMerchant: false };
  }
};

// 個人分頁「開啟管理後台」（#753）：我在不在後台唯讀名單上。nlc-data 注入本人 id，前端不傳參數。
db.getMyConsoleViewerStatus = async function() {
  if (!state.isSupabaseMode || !state.supabase) return { success: false, isViewer: false };
  try {
    const { data, error } = await state.supabase.rpc("get_my_console_viewer_status", {});
    if (error) return { success: false, isViewer: false };
    return { success: true, isViewer: data === true };
  } catch (_error) {
    return { success: false, isViewer: false };
  }
};

db.getVoucherMerchantVouchers = async function(month) {
  return this._callLightningQuizRpc("get_voucher_merchant_vouchers", { p_month: month || null });
};

db.lookupVoucherMerchantCode = async function(code) {
  return this._callLightningQuizRpc("lookup_voucher_merchant_code", { p_code: code });
};

// 後台「得獎與兌換」的店家帳號（#679）。
db.adminListVoucherMerchants = async function() {
  return this._callLightningQuizRpc("admin_list_voucher_merchants", {});
};

db.adminSearchVoucherMerchantCandidates = async function(query) {
  return this._callLightningQuizRpc("admin_search_voucher_merchant_candidates", { p_query: query });
};

db.adminSetVoucherMerchant = async function(profileId, enabled) {
  if (!profileId) return { success: false, message: "沒有選到帳號，請重新整理後再試。" };
  return this._callLightningQuizRpc("admin_set_voucher_merchant", {
    p_profile_id: profileId,
    p_enabled: enabled === true
  });
};

// ── 管理面板「讀經使用率」（#452／#453／#454）：只給系統管理員，SQL 端檢查 ──
db._readingActivityErrorMessage = function(error) {
  const raw = String(error && (error.message || error.error) || error || "");
  if (raw.includes("reading_activity_admin_required")) return "只有系統管理員可以查看讀經使用率。";
  if (raw.includes("reading_activity_range_too_long")) return "日期區間最長 180 天，請縮短後再試。";
  if (raw.includes("reading_activity_invalid_range")) return "日期區間不正確，請重新選擇。";
  if (raw.includes("profile_required")) return "找不到你的帳號資料，請登出後再登入一次。";
  return "讀經使用率載入失敗，請稍後再試。";
};

db._callReadingActivityRpc = async function(functionName, args) {
  if (!state.isSupabaseMode || !state.supabase) {
    return { success: false, message: "登入後才能查看讀經使用率。" };
  }
  try {
    const { data, error } = await state.supabase.rpc(functionName, args);
    if (error) {
      console.warn(`[ReadingActivity] ${functionName} failed: ${error.message || error}`);
      return { success: false, message: this._readingActivityErrorMessage(error) };
    }
    return { success: true, data };
  } catch (error) {
    console.warn(`[ReadingActivity] ${functionName} failed: ${error && error.message || error}`);
    return { success: false, message: this._readingActivityErrorMessage(error) };
  }
};

db.getReadingActivity = async function(from, to) {
  return this._callReadingActivityRpc("admin_get_reading_activity", { p_from: from, p_to: to });
};

db.getReadingActivityL7 = async function(endDate) {
  return this._callReadingActivityRpc("admin_get_reading_activity_l7", { p_end: endDate });
};

db.getReadingHourHeatmap = async function(from, to) {
  return this._callReadingActivityRpc("admin_get_reading_hour_heatmap", { p_from: from, p_to: to });
};

window.db = db;
