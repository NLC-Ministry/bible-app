// #737 Vercel 函式入口；邏輯在 server/auth/handlers.mjs。
import { handleToken } from "../../server/auth/handlers.mjs";

export function POST(request) {
  return handleToken(request);
}
