// 個人分頁的「開啟管理後台」（#551；#753 起也給後台唯讀名單上的人）。
// 系統管理員看角色，馬上決定、不發請求；其他人問一次 nlc-data「我在不在唯讀名單上」，結果暫存一段時間，
// 換帳號就重查。查詢失敗不記下時間（下次打開個人分頁再問），入口維持這個帳號上一次知道的結果（一開始是不顯示）。

const ENTRY_RECHECK_MS = 5 * 60 * 1000;

/**
 * @param {object} deps
 * @param {() => { id?: string } | null} deps.getUser  目前登入的人
 * @param {(user: object) => boolean} deps.isAdmin  這個人是不是系統管理員（看角色）
 * @param {() => Promise<{ success: boolean, isViewer: boolean }>} deps.fetchViewerStatus
 * @param {(visible: boolean) => void} deps.setVisible  顯示／隱藏入口（顯示時一併填好連結）
 * @param {() => number} [deps.now]
 */
export function createAdminConsoleEntry({ getUser, isAdmin, fetchViewerStatus, setVisible, now = () => Date.now() }) {
  let userId = null;
  let viewer = false;
  let checkedAt = 0;

  async function refresh({ force = false } = {}) {
    const user = getUser();
    const id = user && user.id ? String(user.id) : null;
    if (id !== userId) {
      userId = id;
      viewer = false;
      checkedAt = 0;
    }
    if (!id) {
      setVisible(false);
      return false;
    }
    if (isAdmin(user)) {
      setVisible(true);
      return true;
    }
    if (!force && checkedAt && now() - checkedAt < ENTRY_RECHECK_MS) {
      setVisible(viewer);
      return viewer;
    }
    setVisible(viewer);
    const result = await fetchViewerStatus();
    // 等回應時換了帳號：這個結果不是現在這個人的，交給下一次 refresh
    const latest = getUser();
    if (userId !== id || !latest || String(latest.id) !== id) return false;
    if (result && result.success) {
      viewer = result.isViewer === true;
      checkedAt = now();
    }
    setVisible(viewer);
    return viewer;
  }

  return { refresh };
}
