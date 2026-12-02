#!/usr/bin/env node
// #737 產生短效票的簽章金鑰（ES256／P-256）。請在自己的終端機執行，輸出不要貼到 issue、PR 或聊天裡。
//
//   node scripts/generate-app-ticket-key.mjs [kid]
//
// 輸出兩段：
//   1. 私鑰 JWK → Vercel 環境變數 AUTH_TICKET_SIGNING_KEY（staging 放 Preview，正式站放 Production）
//   2. 公鑰 JWKS → Supabase Edge Function secret NLC_APP_TICKET_JWKS（同一個環境的專案）
// staging 和正式站各產生一組，不要共用。
//
// 換鑰（不用兩邊同時改）：
//   a. 產生新的一組（新 kid）。
//   b. 把新公鑰加進 NLC_APP_TICKET_JWKS 的 keys 陣列（新舊並存），等它生效。
//   c. 把 Vercel 的 AUTH_TICKET_SIGNING_KEY 換成新私鑰並重新部署。
//   d. 等 15 分鐘（舊票全部過期），再從 NLC_APP_TICKET_JWKS 拿掉舊公鑰。
import { exportJWK, generateKeyPair } from "jose";
import { randomBytes } from "node:crypto";

const kid = process.argv[2] || `ticket-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex")}`;
const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
const meta = { kid, alg: "ES256", use: "sig" };
const privateJwk = { ...(await exportJWK(privateKey)), ...meta };
const publicJwks = { keys: [{ ...(await exportJWK(publicKey)), ...meta }] };

console.log("# 1. Vercel AUTH_TICKET_SIGNING_KEY（私鑰，只放 Vercel）");
console.log(JSON.stringify(privateJwk));
console.log("");
console.log("# 2. Supabase NLC_APP_TICKET_JWKS（公鑰）");
console.log(JSON.stringify(publicJwks));
