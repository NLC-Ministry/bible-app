// 後台唯讀名單（#742）：系統管理員指定可以進後台「只看不改」的人。
//
// 名單上的人看得到全教會的計畫、測驗總覽、報表、名單與個人頁、回報收件匣（能力見 admin-api policy.ts 的
// VIEWER_CAPABILITIES）；不能修改任何資料、不能匯出、看不到稽核紀錄，照搬的舊管理區塊也看不到。
// 角色由會員中心同步，所以不另設角色，改用這份名單。
// 請求預算：打開 1 個 viewer_list；找人 1 個 user_search；加入／移除 1 個 viewer_set（回整份名單，就地更新）。
// 能力：viewers.manage（只有系統管理員）；admin-api 與 SQL 都會再擋。
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { RefreshCw, UserPlus } from "lucide-react";
import { isAbortError, type AdminApi } from "../api.ts";
import { formatDate, text } from "../format.ts";
import { formatRoute } from "../route.ts";
import { hitUnit, type UserSearchHit } from "../teams.ts";
import type { ConsoleViewer, ViewerSetResult } from "../types.ts";
import { Badge, ErrorNotice, Spinner } from "../ui.tsx";
import { AddMemberSearch, FixConfirm } from "./TeamFixes.tsx";

export type ViewersState = { viewers: ConsoleViewer[] | null; loading: boolean; error: unknown };
export const INITIAL_VIEWERS: ViewersState = { viewers: null, loading: false, error: null };

type Pending = { kind: "add"; user: UserSearchHit } | { kind: "remove"; viewer: ConsoleViewer };

type Props = {
  api: AdminApi;
  capabilities: readonly string[];
  state: ViewersState;
  setState: Dispatch<SetStateAction<ViewersState>>;
};

export function ViewerManager({ api, capabilities, state, setState }: Props) {
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const canOpenUser = capabilities.includes("support.read");

  const load = useCallback(() => {
    setState((prev) => ({ ...prev, loading: true, error: null }));
    api.call<ConsoleViewer[]>("viewer_list")
      .then((data) => setState({ viewers: Array.isArray(data) ? data : [], loading: false, error: null }))
      .catch((err) => {
        if (isAbortError(err)) return;
        setState((prev) => ({ ...prev, loading: false, error: err }));
      });
  }, [api, setState]);

  useEffect(() => {
    if (state.viewers === null && !state.loading && state.error === null) load();
  }, [state.viewers, state.loading, state.error, load]);

  const ask = (next: Pending | null) => {
    setPending(next);
    setActionError(null);
    setDone(null);
  };

  const confirm = (reason: string) => {
    if (!pending) return;
    const enabled = pending.kind === "add";
    const profileId = enabled ? pending.user.id : pending.viewer.profile_id;
    const name = text(enabled ? pending.user.name : pending.viewer.name, "（未填姓名）");
    setBusy(true);
    setActionError(null);
    api.call<ViewerSetResult>("viewer_set", { profile_id: profileId, enabled, reason: reason.trim() || null })
      .then((result) => {
        setState({ viewers: Array.isArray(result?.viewers) ? result.viewers : [], loading: false, error: null });
        setPending(null);
        if (enabled) setAdding(false);
        setDone(enabled ? `已把「${name}」加入唯讀名單。` : `已把「${name}」移出唯讀名單。`);
      })
      .catch((err) => setActionError(err))
      .finally(() => setBusy(false));
  };

  const viewers = state.viewers;
  const viewerIds = (viewers ?? []).map((viewer) => viewer.profile_id);

  return (
    <div className="adm-viewers">
      <div className="adm-inbox__toolbar">
        <h2 className="adm-inbox__title">唯讀名單</h2>
        <button type="button" className="adm-icon-button" onClick={load} disabled={state.loading} aria-label="重新整理" title="重新整理">
          <RefreshCw className={`adm-icon${state.loading ? " adm-spin" : ""}`} aria-hidden="true" />
        </button>
        {!adding && (
          <button type="button" className="adm-button" onClick={() => { setAdding(true); ask(null); }}>
            <UserPlus className="adm-icon" aria-hidden="true" />加入
          </button>
        )}
      </div>
      <p className="adm-muted adm-small">
        名單上的人可以進後台看全教會的計畫、測驗總覽、報表、名單與個人頁、回報收件匣，也能按「顯示」看完整 email／電話（會記稽核）。
        不能修改任何資料、不能匯出、看不到稽核紀錄；公告、經文注釋、測驗出題、計畫設定、組隊狀況、功能開放設定也看不到。
        加入、移除都會記進稽核紀錄，移除後下一次操作就進不去。
      </p>

      {adding && !pending && (
        <AddMemberSearch
          api={api}
          memberIds={viewerIds}
          label="加入唯讀名單：用姓名或 email 找人"
          takenLabel="已在名單上"
          blocked={(hit) => (hit.role_code === "admin" ? "系統管理員" : null)}
          onPick={(user) => ask({ kind: "add", user })}
          onClose={() => setAdding(false)}
        />
      )}

      {pending && (
        <FixConfirm
          label={pending.kind === "add" ? "確認加入唯讀名單" : "確認移出唯讀名單"}
          confirmLabel={pending.kind === "add" ? "加入" : "移出"}
          danger={pending.kind === "remove"}
          busy={busy}
          onCancel={() => ask(null)}
          onConfirm={confirm}
        >
          {pending.kind === "add"
            ? <p>要把「{text(pending.user.name, "（未填姓名）")}」（{hitUnit(pending.user) || "未填牧區"}）加入唯讀名單嗎？加入後他可以進後台看全教會的資料。</p>
            : <p>要把「{text(pending.viewer.name, "（未填姓名）")}」移出唯讀名單嗎？移出後他下一次操作就進不了後台。</p>}
        </FixConfirm>
      )}
      {actionError !== null && <ErrorNotice error={actionError} />}
      {done && <p className="adm-small" role="status">{done}</p>}

      {state.error !== null && <ErrorNotice error={state.error} action={<button type="button" className="adm-button" onClick={load}>重試</button>} />}
      {viewers === null && state.loading && <Spinner label="載入唯讀名單…" />}
      {viewers !== null && viewers.length === 0 && <p className="adm-muted adm-empty">目前沒有人在唯讀名單上。</p>}
      {viewers !== null && viewers.length > 0 && (
        <ul className="adm-team-members adm-viewers__list">
          {viewers.map((viewer) => (
            <li key={viewer.profile_id} className="adm-team-member adm-viewers__row">
              <span className="adm-team-member__name">
                {canOpenUser
                  ? <a className="adm-link" href={formatRoute({ view: "user", userId: viewer.profile_id, reason: "從唯讀名單查看" })}>{text(viewer.name, "（未填姓名）")}</a>
                  : text(viewer.name, "（未填姓名）")}
                {viewer.role_label && <Badge>{viewer.role_label}</Badge>}
                {viewer.is_active === false && <Badge tone="warning">帳號已停用</Badge>}
              </span>
              <span className="adm-team-member__meta">
                {[viewer.great_region, viewer.pastoral_zone, viewer.small_group].filter(Boolean).join("・") || "未填牧區"}
                {viewer.email_masked ? `・${viewer.email_masked}` : ""}
              </span>
              <span className="adm-team-member__meta">
                {formatDate(viewer.added_at)} 加入{viewer.added_by_name ? `・${viewer.added_by_name}` : ""}
              </span>
              <span className="adm-team-member__actions">
                <button
                  type="button"
                  className="adm-button adm-button--danger"
                  onClick={() => { setAdding(false); ask({ kind: "remove", viewer }); }}
                  disabled={busy}
                >移出</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
