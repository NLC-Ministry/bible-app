// #798：從 LINE／FB 內建瀏覽器轉到 Safari、Chrome 時，網址帶著「接續登入」的參數
// （auth._buildBridgeUrl 加的）。首頁（db.init）和獨立頁（standalone-login.mjs）進頁先取出、
// 從網址拿掉：留著的話，重新整理、按返回、把網址存起來再開，都會再登入一次。
import { parseContinuationFromSearchParams } from "../auth-continuation.mjs";

const BRIDGE_PARAMS = ["auth_continuation", "auth_bridge_attempted", "openExternalBrowser", "version"];

/**
 * @returns {{ bridged: boolean, continuation: object|null }}
 *   bridged＝這次是從內建瀏覽器轉過來的；continuation＝要接續的登入（格式不對是 null）
 */
export function takeBridgeParams(win = window) {
  const url = new URL(win.location.href);
  const bridged = url.searchParams.has("auth_bridge_attempted") || url.searchParams.has("auth_continuation");
  if (!bridged && !url.searchParams.has("openExternalBrowser")) return { bridged: false, continuation: null };
  const continuation = parseContinuationFromSearchParams(url.search);
  BRIDGE_PARAMS.forEach((name) => url.searchParams.delete(name));
  win.history.replaceState(win.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return { bridged, continuation };
}
