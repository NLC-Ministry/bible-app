// 只有管理後台（admin-legacy/）用到的資料存取方法（#780 從 js/db.js 搬出來）。
// 會友 App 不載入這支；後台入口在 js/db.js 之後 import，掛回同一個 window.db。
// 新增「只有後台會呼叫」的 db 方法請放這裡，不要放回 js/db.js——那支在會友 App 的首屏。
import { fetchNlcTracked } from '../diagnostics/report-diagnostics.mjs';
import { resolveEnrollmentPlanId } from '../modules/admin-user-directory-filter.mjs';
import {
  ADMIN_USER_DIRECTORY_RPC,
  adminUserDirectoryFromDigest,
  buildPresetKeyToPlanId,
  isAdminUserDirectoryDigest,
  managedScopeProfilesFromDigest
} from './admin-user-directory.mjs';
import {
  COMMENTARY_INDEX_CACHE_KEY,
  normalizeTopicTags,
  normalizeVerseRange,
  parseTermAliases
} from './passage-commentary.mjs';
import {
  READING_TEAM_MEMBERS_ORDER,
  fetchAllRows,
  fetchRowsInChunks,
  isUuid,
  quotePostgrestValue
} from './db-query-helpers.mjs';

const db = window.db;

Object.assign(db, {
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

  _invalidateFeatureSettings() { this._featureSettings = null; },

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
});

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
