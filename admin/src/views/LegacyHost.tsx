// 照搬的舊管理區塊（#550）：上面一排區塊分頁（AreaTabs，系統區還有新寫的稽核紀錄），下面是 /legacy 的 iframe
// （App 管理分頁的同一份畫面）。營運、內容、系統三區共用同一個 iframe，換區只是叫它打開另一個區塊。
//
// iframe 第一次進來才載入，之後切到別區只是藏起來，回來不用重新開機（舊程式要先載一輪資料）。
// iframe 和外殼之間的通道、匯出前的稽核都在 legacy.ts；這裡只管畫面狀態。
//
// 計畫（#620）：小測驗、組隊狀況用外框的計畫選單（和計畫區、測驗總覽、報表同一個「目前選的計畫」），經通道告訴
// iframe，iframe 就不顯示自己的「計畫篩選」。雲柱、大測驗不分計畫：選單停用並說明。沒有 plans.read 就沒有選單、
// 不送計畫（null），iframe 照舊用自己的計畫篩選。
import { useEffect, useRef, useState } from "react";
import { RotateCw } from "lucide-react";
import { describeAdminError, type AdminApi } from "../api.ts";
import { downloadBlob } from "../download.ts";
import { formatDate, text } from "../format.ts";
import { IFRAME_ACTIVITY_EVENT } from "../idle.ts";
import { LEGACY_PATH, findLegacySection, legacyResultsOnly, startLegacyHost, unavailableHint, type LegacyArea, type LegacyHost as Host } from "../legacy.ts";
import { pickPlanId, type PlanOptions } from "../plans.ts";
import type { ResolvedTheme } from "../theme.ts";
import { legacyTabId } from "../tabs.ts";
import { useAdminData } from "../use-admin-data.ts";
import { AreaTabs } from "./AreaTabs.tsx";

// 有計畫選單的區塊：note 有值＝這一區不分計畫，選單停用並說明
const PLAN_BAR: Readonly<Record<string, { note: string | null }>> = Object.freeze({
  quizzes: { note: null },
  teams: { note: null },
  "lightning-quiz": { note: "雲柱不分計畫" },
  exam: { note: "大測驗在每張試卷的設定裡選計畫" }
});

type FrameState =
  | { name: "booting" }
  | { name: "ready" }
  | { name: "failed" };

type Props = {
  api: AdminApi;
  win: Window;
  visible: boolean;
  area: LegacyArea;
  section: string;
  capabilities: readonly string[];
  theme: ResolvedTheme;
  /** 計畫、測驗、報表三區共用的「目前選的計畫」（#620） */
  planId: string | null;
  onPlanChange: (planId: string) => void;
  getToken: () => string | null;
  getIdToken: () => string | null;
  onLoginRequired: () => void;
};

export function LegacyHost({ api, win, visible, area, section, capabilities, theme, planId, onPlanChange, getToken, getIdToken, onLoginRequired }: Props) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<Host | null>(null);
  const canPickPlan = capabilities.includes("plans.read");
  const bar = canPickPlan && visible ? PLAN_BAR[section] || null : null;
  const options = useAdminData<PlanOptions>(api, "plan_options", bar ? {} : null, 0);
  const plans = options.data?.plans || [];
  const resolvedPlan = options.data ? pickPlanId(options.data, [planId]) : planId;
  // 給 iframe 的計畫；沒有 plans.read＝null（iframe 用自己的計畫篩選）
  const framePlan = canPickPlan ? resolvedPlan : null;
  // 唯讀名單（#743）：iframe 開在結果唯讀模式（只剩雲柱、大測驗的結果頁，沒有寫入按鈕與匯出）
  const readOnly = legacyResultsOnly(capabilities);
  const latest = useRef({ section, theme, plan: framePlan, readOnly, getToken, getIdToken, onLoginRequired });
  latest.current = { section, theme, plan: framePlan, readOnly, getToken, getIdToken, onLoginRequired };
  const [frame, setFrame] = useState<FrameState>({ name: "booting" });
  // iframe 回報的「目前這一區開不開得了」（小測驗、大測驗要功能開關打開；其他區看會友 App 的角色）
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    // 開機失敗（session_expired）和 token 要不到（login_required）可能同時來，只導向一次
    let loginRequested = false;
    const requestLogin = () => {
      if (loginRequested) return;
      loginRequested = true;
      latest.current.onLoginRequired();
    };
    const host = startLegacyHost({
      win,
      frameWindow: () => frameRef.current?.contentWindow ?? null,
      initial: () => ({ section: latest.current.section, theme: latest.current.theme, plan: latest.current.plan, readOnly: latest.current.readOnly }),
      getToken: () => latest.current.getToken(),
      getIdToken: () => latest.current.getIdToken(),
      auditExport: (file) => api.call("legacy_export_audit", file),
      uploadQuizImage: (image) => api.call("lightning_quiz_image_upload", { image }),
      saveFile: (blob, filename) => downloadBlob(win.document, filename, blob),
      describeError: describeAdminError,
      onReady: () => setFrame({ name: "ready" }),
      onSection: (id, available) => setUnavailable(available ? null : id),
      onError: (code) => {
        if (code === "session_expired") requestLogin();
        else setFrame({ name: "failed" });
      },
      onLoginRequired: requestLogin,
      onActivity: () => win.dispatchEvent(new Event(IFRAME_ACTIVITY_EVENT))
    });
    hostRef.current = host;
    return () => {
      host.stop();
      hostRef.current = null;
    };
  }, [api, win]);

  // 換區：iframe 還在開機也先送，iframe 開完機才會處理
  useEffect(() => {
    setUnavailable(null);
    hostRef.current?.open(section);
  }, [section]);

  useEffect(() => {
    hostRef.current?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    hostRef.current?.setPlan(framePlan);
  }, [framePlan]);

  // 還沒選過計畫：記下預設計畫，其他區也從這個開始
  useEffect(() => {
    if (canPickPlan && resolvedPlan && resolvedPlan !== planId) onPlanChange(resolvedPlan);
  }, [canPickPlan, resolvedPlan, planId, onPlanChange]);

  const reload = () => {
    setFrame({ name: "booting" });
    setUnavailable(null);
    setReloadKey((key) => key + 1);
  };

  const current = findLegacySection(section);

  return (
    <div className="adm-legacy" hidden={!visible}>
      <AreaTabs area={area} current={legacyTabId(section)} capabilities={capabilities} className="adm-legacy__tabs" />
      {bar && (
        <div className="adm-stats__toolbar adm-legacy__plan">
          <label className="adm-visually-hidden" htmlFor="adm-legacy-plan">選擇計畫</label>
          <select
            id="adm-legacy-plan"
            className="adm-select adm-plan-head__pick"
            value={resolvedPlan || ""}
            disabled={bar.note !== null || plans.length === 0}
            onChange={(event) => onPlanChange(event.target.value)}
          >
            {plans.length === 0 && <option value="">{options.error !== null ? "計畫清單載入失敗" : options.loading ? "載入計畫…" : "沒有可選的計畫"}</option>}
            {plans.map((plan) => (
              <option key={plan.id} value={plan.id}>
                {text(plan.name, "未命名計畫")}{plan.start_date ? `（${formatDate(plan.start_date)} 起）` : ""}
              </option>
            ))}
          </select>
          {bar.note && <span className="adm-muted adm-small">{bar.note}</span>}
        </div>
      )}
      {frame.name === "failed" && (
        <div className="adm-message">
          <h2>管理畫面載入失敗</h2>
          <p>可能是網路不穩，或這個帳號在會友 App 的資料讀不到。重新載入看看；一直失敗請聯絡開發者。</p>
          <button type="button" className="adm-button adm-button--primary" onClick={reload}>
            <RotateCw className="adm-icon" aria-hidden="true" />重新載入
          </button>
        </div>
      )}
      {frame.name !== "failed" && unavailable === section && (
        <div className="adm-message">
          <h2>{current?.label || "這一區"}目前沒有開放</h2>
          <p>{unavailableHint(section)}</p>
          <button type="button" className="adm-button" onClick={reload}>
            <RotateCw className="adm-icon" aria-hidden="true" />重新載入
          </button>
        </div>
      )}
      <iframe
        key={reloadKey}
        ref={frameRef}
        className="adm-legacy__frame"
        src={LEGACY_PATH}
        title={current?.label.endsWith("管理") ? current.label : `${current?.label || ""}管理`}
        hidden={frame.name === "failed" || unavailable === section}
      />
    </div>
  );
}
