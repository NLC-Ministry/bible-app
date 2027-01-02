import { IndexedDbClient } from "./IndexedDbClient.js";
import { OfflineQueueRepository } from "./OfflineQueueRepository.js";
import { OfflineSyncManager } from "./OfflineSyncManager.js";
import { ServiceWorkerRegistrar } from "./ServiceWorkerRegistrar.js";
import { cleanupRetiredOfflineOperations } from "../production-cleanup.mjs";
import { isPlanCheckInClosedError } from "../data/plan-checkin-window.mjs";
import { bearerBelongsTo } from "./offline-replay-owner.mjs";
import { readingLogCacheKeys } from "../data/reading-log-scope.mjs";

const READING_OPERATION = "SET_CHAPTER_READ_STATE";
const QUIZ_ANSWER_OPERATION = "SUBMIT_DAILY_QUIZ_ANSWER";
const QUIZ_FINALIZE_OPERATION = "FINALIZE_DAILY_QUIZ_ATTEMPT";

export class PwaCoordinator {
  constructor() {
    this.dbClient = window.pwaDataStore || new IndexedDbClient();
    this.queueRepository = new OfflineQueueRepository(this.dbClient);
    this.registrar = new ServiceWorkerRegistrar();
    this.syncManager = null;
    this.originalLogChapterRead = null;
    this.originalSubmitDailyQuizAnswer = null;
    this.originalFinalizeDailyQuizAttempt = null;
  }

  async initialize() {
    try {
      await cleanupRetiredOfflineOperations(this.dbClient);
    } catch (error) {
      console.warn("[PWA] Retired offline operations could not be cleaned.", error);
    }

    let registration = null;
    try { registration = await this.registrar.register(); }
    catch (error) { console.warn("[PWA] Service Worker registration failed; app remains online-only.", error); }
    document.documentElement.dataset.pwaServiceWorker = registration ? "registered" : "unsupported";
    if (registration && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then(async () => {
        document.documentElement.dataset.pwaServiceWorker = "active";
        if (window.caches) {
          const names = await caches.keys();
          document.documentElement.dataset.pwaCacheCount = String(names.filter(name => name.startsWith("newlife-bible-")).length);
        }
      }).catch(() => {});
    }

    this.syncManager = new OfflineSyncManager({
      queueRepository: this.queueRepository,
      registration,
      resolveOwner: () => this.resolveSyncOwner(),
      handlers: {
        [READING_OPERATION]: (payload, context) => this.syncReadingOperation(payload, context).catch(error => this.rejectClosedPlanSync(error)),
        [QUIZ_ANSWER_OPERATION]: (payload, context) => this.syncQuizAnswerOperation(payload, context),
        [QUIZ_FINALIZE_OPERATION]: (payload, context) => this.syncQuizFinalizeOperation(payload, context)
      }
    });
    this.syncManager.addEventListener("status", event => {
      window.dispatchEvent(new CustomEvent("pwa:sync-status", { detail: event.detail }));
    });
    this.registrar.addEventListener("message", event => {
      if (event.detail?.type === "SYNC_REQUEST") this.syncManager.syncPending().catch(error => console.warn("[PWA] Sync failed.", error));
    });
    window.addEventListener("online", () => this.syncManager.syncPending().catch(error => console.warn("[PWA] Sync failed.", error)));
    // 開機先用上次的身分畫畫面時還不送（見 resolveSyncOwner），背景確認完是誰再補送
    window.addEventListener("auth:background-sync-settled", () => {
      this.syncManager.syncPending().catch(error => console.warn("[PWA] Sync failed.", error));
    });

    this.installReadingLogQueue();
    this.installQuizAnswerQueue();
    this.installQuizFinalizeQueue();
    if (navigator.onLine) this.syncManager.syncPending().catch(error => console.warn("[PWA] Initial sync failed.", error));
    return this;
  }

  installReadingLogQueue() {
    if (!window.db || typeof window.db.logChapterRead !== "function" || this.originalLogChapterRead) return;
    this.originalLogChapterRead = window.db.logChapterRead.bind(window.db);
    window.db.logChapterRead = async (book, chapter, isChecked, roundOverride = null, planOverride = null) => {
      const payload = this.createReadingPayload(book, chapter, isChecked, roundOverride, planOverride);
      const owner = this.queueOwner(); // 等待期間可能登出或換人，先記下是誰做的
      if (!navigator.onLine && this.shouldQueue(payload)) {
        await this.applyLocalReadingChange(book, chapter, isChecked, roundOverride, planOverride);
        await this.queueReadingOperation(payload, owner);
        return { queued: true, offline: true };
      }
      try {
        return await this.originalLogChapterRead(book, chapter, isChecked, roundOverride, planOverride);
      } catch (error) {
        if (!this.shouldQueue(payload) || !this.isNetworkFailure(error)) throw error;
        await this.queueReadingOperation(payload, owner);
        return { queued: true, offline: true };
      }
    };
  }

  createReadingPayload(book, chapter, isChecked, roundOverride, planOverride = null) {
    const plan = planOverride || window.state?.activePlan || null;
    return {
      book,
      chapter: Number(chapter),
      isChecked: Boolean(isChecked),
      round: Number(roundOverride || plan?.currentRound || 1),
      planId: plan?.id || null,
      presetKey: plan?.presetKey || null,
      readAt: new Date().toISOString()
    };
  }

  // 這筆離線紀錄是誰做的（#826）。
  queueOwner() {
    return window.state?.currentProfileId || window.state?.currentUser?.id || null;
  }

  // 補送時現在是誰登入的。不能確定就回 null（這次不送、紀錄留著）：離線、剛登入還沒跟伺服器
  // 確認、開機先用上次的身分畫畫面的期間，state 裡都可能還是上一個人。
  async resolveSyncOwner() {
    if (!navigator.onLine || window.state?.optimisticBootPending || window.db?.signInUnconfirmed) return null;
    try {
      const user = await window.db.getCurrentDbUser();
      if (!user?.id) return null;
      // 伺服器認的是憑證。別的分頁換人登入後，這一頁手上的票可能還是另一個人的。
      // getValidAccessToken 暫時拿不到時自己會退避重試。
      const auth = window.auth;
      // 別的分頁登出後，這一頁的 state 還是原本的人：沒有登入憑證就不能算數
      if (user.oidc && (!auth?.isLoggedIn?.() || window.db._isStillSignedInAs?.(user.id) === false)) return null;
      if (auth?.isLoggedIn?.() && !bearerBelongsTo(auth, await auth.getValidAccessToken(false), user.id)) return null;
      return user.id;
    } catch (error) {
      console.warn("[PWA] Signed-in member could not be confirmed; offline operations stay queued.", error);
      return null;
    }
  }

  // 只准用 owner 本人憑證送出的 client；沒指定 owner 就用目前的。
  replayClient(owner) {
    return (owner && window.db.createReplayClient?.(owner)) || window.state?.supabase;
  }

  shouldQueue() {
    return Boolean(window.state?.isSupabaseMode && window.state?.supabase);
  }

  async applyLocalReadingChange(book, chapter, isChecked, roundOverride, planOverride = null) {
    const previousMode = window.state.isSupabaseMode;
    window.state.isSupabaseMode = false;
    try { return await this.originalLogChapterRead(book, chapter, isChecked, roundOverride, planOverride); }
    finally { window.state.isSupabaseMode = previousMode; }
  }

  async queueReadingOperation(payload, owner = this.queueOwner()) {
    const key = ["reading", owner || "current", payload.planId || payload.presetKey || "personal", payload.book, payload.chapter, payload.round].join(":");
    await this.syncManager.queue({ type: READING_OPERATION, payload, owner, idempotencyKey: key });
  }

  // 小測驗逐題送出／最後結算：跟讀經記錄同一套離線佇列，但攔截點不一樣——
  // db.submitDailyQuizAnswer/finalizeDailyQuizAttempt（_callQuizRpc）本身
  // 從不 throw，失敗一律回傳 {success:false,...}，所以這裡要檢查回傳結果，
  // 不能像 logChapterRead 那樣單純包 try/catch 抓例外。
  installQuizAnswerQueue() {
    if (!window.db || typeof window.db.submitDailyQuizAnswer !== "function" || this.originalSubmitDailyQuizAnswer) return;
    this.originalSubmitDailyQuizAnswer = window.db.submitDailyQuizAnswer.bind(window.db);
    window.db.submitDailyQuizAnswer = async (publicationId, questionId, response, timeSpentSeconds = null) => {
      const payload = { publicationId, questionId, response, timeSpentSeconds };
      const owner = this.queueOwner();
      if (!navigator.onLine && this.shouldQueue()) {
        await this.queueQuizAnswerOperation(payload, owner);
        return { success: true, queued: true, offline: true };
      }
      const result = await this.originalSubmitDailyQuizAnswer(publicationId, questionId, response, timeSpentSeconds);
      if (!result.success && this.shouldQueue() && this.isNetworkFailure(result.error || new Error(result.message || ""))) {
        await this.queueQuizAnswerOperation(payload, owner);
        return { success: true, queued: true, offline: true };
      }
      return result;
    };
  }

  installQuizFinalizeQueue() {
    if (!window.db || typeof window.db.finalizeDailyQuizAttempt !== "function" || this.originalFinalizeDailyQuizAttempt) return;
    this.originalFinalizeDailyQuizAttempt = window.db.finalizeDailyQuizAttempt.bind(window.db);
    window.db.finalizeDailyQuizAttempt = async publicationId => {
      const payload = { publicationId };
      const owner = this.queueOwner();
      if (!navigator.onLine && this.shouldQueue()) {
        await this.queueQuizFinalizeOperation(payload, owner);
        return { success: true, queued: true, offline: true };
      }
      const result = await this.originalFinalizeDailyQuizAttempt(publicationId);
      if (!result.success && this.shouldQueue() && this.isNetworkFailure(result.error || new Error(result.message || ""))) {
        await this.queueQuizFinalizeOperation(payload, owner);
        return { success: true, queued: true, offline: true };
      }
      return result;
    };
  }

  async queueQuizAnswerOperation(payload, owner = this.queueOwner()) {
    // 同一題重新作答＝同一個 idempotencyKey，佇列裡的舊值會被新值取代
    // （OfflineQueueRepository.enqueue 本來就是 upsert by idempotencyKey），
    // 不會排隊出兩筆同一題的送出動作。
    const key = ["quiz-answer", owner || "current", payload.publicationId, payload.questionId].join(":");
    await this.syncManager.queue({ type: QUIZ_ANSWER_OPERATION, payload, owner, idempotencyKey: key });
  }

  async queueQuizFinalizeOperation(payload, owner = this.queueOwner()) {
    const key = ["quiz-finalize", owner || "current", payload.publicationId].join(":");
    await this.syncManager.queue({ type: QUIZ_FINALIZE_OPERATION, payload, owner, idempotencyKey: key });
  }

  // 佇列裡的動作要嘛全部先送完逐題答案、要嘛全部先送完再結算——background sync
  // 是逐筆依建立時間處理（getPending 依 createdAt 排序），送出時已經先
  // Promise.all 把每題現在的答案都排進佇列了，所以 finalize 這筆一定排在
  // 它們後面，恢復連線後會自然照順序送達，不用額外做依賴排序。
  async syncQuizAnswerOperation(payload, { owner = null } = {}) {
    if (!navigator.onLine) throw new TypeError("Network unavailable");
    const result = await this.originalSubmitDailyQuizAnswer(
      payload.publicationId, payload.questionId, payload.response, payload.timeSpentSeconds, this.replayClient(owner)
    );
    if (!result.success) {
      const error = new Error(result.message || result.error?.message || "quiz_answer_sync_failed");
      error.status = Number(result.error?.status || 0);
      error.code = result.error?.code || null;
      throw error;
    }
  }

  async syncQuizFinalizeOperation(payload, { owner = null } = {}) {
    if (!navigator.onLine) throw new TypeError("Network unavailable");
    const result = await this.originalFinalizeDailyQuizAttempt(payload.publicationId, this.replayClient(owner));
    if (!result.success) {
      const error = new Error(result.message || result.error?.message || "quiz_finalize_sync_failed");
      error.status = Number(result.error?.status || 0);
      error.code = result.error?.code || null;
      throw error;
    }
    window.dispatchEvent(new CustomEvent("app:dataRefresh", { detail: { scope: "plan", source: "offline-sync" } }));
  }

  async persistCheckedReadingLog(dataClient, repository, row, cacheKeys) {
    const throwResultError = result => {
      if (!result?.error) return result;
      const error = new Error(result.error.message || result.error.error || String(result.error));
      error.status = Number(result.status || result.error.status || 0);
      error.code = result.error.code || null;
      throw error;
    };
    try {
      const result = repository
        ? await repository.upsert(row, { onConflict: "user_id,plan_id,book,chapter,round" }, { invalidate: cacheKeys })
        : await dataClient.from("reading_logs").upsert(row, { onConflict: "user_id,plan_id,book,chapter,round" });
      return throwResultError(result);
    } catch (upsertError) {
      console.warn("[ReadingLog] Queued upsert failed; retrying compatible update/insert", {
        planId: row.plan_id, book: row.book, chapter: row.chapter, round: row.round, error: upsertError
      });
      const existingResult = await dataClient.from("reading_logs").select("id")
        .eq("user_id", row.user_id).eq("plan_id", row.plan_id).eq("book", row.book)
        .eq("chapter", row.chapter).eq("round", row.round).limit(1);
      throwResultError(existingResult);
      const existingRow = Array.isArray(existingResult?.data) ? existingResult.data[0] : existingResult?.data;
      const result = existingRow?.id
        ? (repository
          ? await repository.update({ read_at: row.read_at }, query => query.eq("id", existingRow.id), { invalidate: cacheKeys })
          : await dataClient.from("reading_logs").update({ read_at: row.read_at }).eq("id", existingRow.id))
        : (repository
          ? await repository.insert(row, { invalidate: cacheKeys })
          : await dataClient.from("reading_logs").insert(row));
      return throwResultError(result);
    }
  }
  async syncReadingOperation(payload, { owner = null } = {}) {
    if (!navigator.onLine) throw new TypeError("Network unavailable");
    const dataClient = this.replayClient(owner);
    const user = await window.db.getCurrentDbUser();
    if (!dataClient || !user?.id) {
      const error = new Error("Authentication session unavailable");
      error.status = 401;
      throw error;
    }
    if (owner && user.id !== owner) throw new Error("Signed-in member changed");

    const repository = window.readingLogRepository?.withClient(dataClient) || null;
    const cacheKeys = readingLogCacheKeys(user.id, payload.planId);
    const row = {
      user_id: user.id,
      plan_id: payload.planId,
      book: payload.book,
      chapter: payload.chapter,
      round: payload.round,
      read_at: payload.readAt
    };
    let result;
    if (payload.isChecked) {
      result = await this.persistCheckedReadingLog(dataClient, repository, row, cacheKeys);
    } else {
      const applyFilters = query => {
        query = query.eq("user_id", user.id).eq("book", payload.book)
          .eq("chapter", payload.chapter).eq("round", payload.round);
        return payload.planId ? query.eq("plan_id", payload.planId) : query.is("plan_id", null);
      };
      result = repository
        ? await repository.delete(applyFilters, { invalidate: cacheKeys })
        : await applyFilters(dataClient.from("reading_logs").delete());
    }
    if (result?.error) {
      const error = new Error(result.error.message || result.error.error || String(result.error));
      error.status = Number(result.status || result.error.status || 0);
      throw error;
    }
    window.state.supabase.invalidateReads?.(); // 用另一個 client 寫的，平常那個的共用讀取要重抓
    // 佇列裡是 reading_plans.id，對不到排行用的計畫 id：進行中的全部清掉（#667）
    window.db.invalidateLeaderboards?.();
    window.dispatchEvent(new CustomEvent("app:dataRefresh", { detail: { scope: "plan", source: "offline-sync" } }));
  }

  // #412：補送時計畫已過截止＋寬限期，伺服器拒絕——這筆永遠不會成功。
  // 標成 4xx 讓佇列當永久失敗丟掉（不要一直重試卡住），並告訴使用者。
  rejectClosedPlanSync(error) {
    if (isPlanCheckInClosedError(error)) {
      error.status = 400;
      window.showToast?.("有一筆離線時的打卡沒有補上：計畫已過補打卡期限。");
    }
    throw error;
  }

  isNetworkFailure(error) {
    const message = String(error?.message || error).toLowerCase();
    return error instanceof TypeError || message.includes("network") || message.includes("fetch") ||
      message.includes("offline") || message.includes("timeout") || message.includes("failed to load");
  }
}

export async function initializePwa() {
  const coordinator = new PwaCoordinator();
  await coordinator.initialize();
  window.pwaCoordinator = coordinator;
  return coordinator;
}