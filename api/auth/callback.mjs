// #736 Vercel 函式入口；邏輯在 server/auth/handlers.mjs。
import { handleCallback } from "../../server/auth/handlers.mjs";

export function GET(request) {
  return handleCallback(request);
}
