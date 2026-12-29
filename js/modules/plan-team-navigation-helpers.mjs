import {
  CANONICAL_CAMPAIGN_STAGE_KIND,
  isCampaignStageEnded,
  isCampaignStageKind
} from "../data/campaign-stage-kinds.mjs";

function planIdentifiers(plan) {
  if (!plan) return [];
  return [plan.id, plan.presetKey, plan.globalPlanId, plan.global_plan_id]
    .filter(value => value !== null && value !== undefined && value !== "")
    .map(String);
}

function isMatchingPlan(left, right) {
  const rightIdentifiers = new Set(planIdentifiers(right));
  return planIdentifiers(left).some(identifier => rightIdentifiers.has(identifier));
}

export async function resolveTeamJoinEffectivePlan({
  teamJoinResult,
  matchingPlan,
  activePlans = [],
  joinPlan
}) {
  if (!teamJoinResult?.success || !matchingPlan) return null;

  const activePlan = activePlans.find(plan => isMatchingPlan(plan, matchingPlan));
  if (activePlan) return activePlan;
  if (typeof joinPlan !== "function") return null;
  return await joinPlan(matchingPlan) || null;
}

export function resetPlanTeamInvitePanelState({
  panel,
  trigger,
  target,
  restoreFocus = false
}) {
  if (panel) panel.classList.add("hidden");
  trigger?.setAttribute("aria-expanded", "false");
  if (target) target.click();
  if (restoreFocus) trigger?.focus();
}

export function shouldShowReadingTeamTab(status, ended) {
  return status !== "none" || !ended;
}

export function isReadingTeamPlanEnded(plan) {
  // 舊計畫資料也可能透過 presetKey 或名稱辨識為團隊計畫。
  return isCampaignStageEnded(isCampaignStageKind(plan) ? plan : { ...plan, planKind: CANONICAL_CAMPAIGN_STAGE_KIND });
}

export async function findReadingTeamByInvite({ currentPlan, plans, getPlanId, joinTeam }) {
  const seenIds = new Set();
  for (const plan of [currentPlan, ...plans]) {
    const id = plan && getPlanId(plan);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const result = await joinTeam(plan);
    const error = result?.error;
    const notFound = [error, error?.code, error?.message, error?.error].includes("team_invite_not_found");
    if (result?.success || !notFound) return { plan, result };
  }
  return null;
}

export function bindReadingTeamInviteForm(form, { currentPlan, joinTeam, close, openTeam, showSuccess, enrollmentOverlay }) {
  const input = form?.querySelector("[name='inviteCode']");
  const error = form?.querySelector("[role='alert']");
  const submit = form?.querySelector("button[type='submit']");
  if (!input || !error || !submit) return;

  const showError = message => {
    error.textContent = message;
    error.hidden = false;
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    const code = input.value.trim().toUpperCase();
    if (!code) return showError("請輸入邀請碼。");

    submit.disabled = true;
    let restoreOverlay = false;
    try {
      // 既有加入計畫流程會切到計畫詳情；先收起視窗，失敗時再顯示重試提示。
      const hideDuringEnrollment = enrollmentOverlay ? () => {
        restoreOverlay = !enrollmentOverlay.classList.contains("hidden");
        enrollmentOverlay.classList.add("hidden");
      } : undefined;
      const response = hideDuringEnrollment
        ? await joinTeam(code, currentPlan, hideDuringEnrollment)
        : await joinTeam(code, currentPlan);
      if (!response?.success) return showError(response?.message || "加入失敗，請確認邀請碼是否正確。");

      const data = response.result?.data;
      input.value = "";
      close?.();
      restoreOverlay = false;
      const teamName = (await openTeam(response.plan, data?.division)) || data?.teamName;
      const planName = response.plan.name || "對應讀經計畫";
      const teamLabel = teamName ? `「${teamName}」團隊` : "團隊";
      showSuccess(data?.alreadyMember
        ? `你已在「${planName}」的${teamLabel}裡了。`
        : `已成功加入「${planName}」的${teamLabel}！`);
    } catch (err) {
      const message = "加入團隊時發生錯誤：" + (err.message || err);
      if (form.isConnected && !form.closest(".hidden")) showError(message);
      else showSuccess(message);
    } finally {
      if (restoreOverlay) enrollmentOverlay.classList.remove("hidden");
      submit.disabled = false;
    }
  };
}

export function readingTeamInviteFormMarkup() {
  return `<form class="reading-team-invite-form" data-reading-team-invite-form>
    <div class="reading-team-entry-heading"><h4>有邀請碼？加入團隊</h4><p>輸入隊長給你的邀請碼，會直接加入那支團隊，不用選人數。</p></div>
    <label class="reading-team-field-label">團隊邀請碼
      <input name="inviteCode" class="form-control" maxlength="16" required autocomplete="off"
        autocapitalize="characters" spellcheck="false" placeholder="請輸入邀請碼">
    </label>
    <button type="submit" class="primary-btn">
      <span class="nlc-icon nlc-icon--sm" data-icon="people" aria-hidden="true"></span>加入團隊
    </button>
    <p class="reading-team-form-error" role="alert" hidden></p>
  </form>`;
}

export function restartReadingTeamSignIn() {
  if (typeof authLaunch !== "undefined" && typeof authLaunch.startInteractiveAuth === "function") {
    authLaunch.startInteractiveAuth({ intent: "login", returnTo: "/", trigger: "button" });
  } else if (typeof auth !== "undefined") {
    auth.login();
  }
}
