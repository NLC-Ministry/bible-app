// #787 Vercel 函式入口；邏輯在 server/auth/handlers.mjs。
import { handleHandoff } from "../../server/auth/handlers.mjs";

export function GET(request) {
  return handleHandoff(request);
}

export function POST(request) {
  return handleHandoff(request);
}
