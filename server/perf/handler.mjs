import { callServiceRoleRpc } from "../auth/store.mjs";

const MAX_BODY_BYTES = 2048;
const MAX_MS = 120_000;
const BOOT_METRICS = ["first_paint_ms", "session_check_ms", "login_ready_ms", "first_tab_ms", "data_ready_ms", "snapshot_tab_ms"];
const DEVICES = new Set(["ios", "android", "desktop", "other"]);
const EFFECTIVE_TYPES = new Set(["slow-2g", "2g", "3g", "4g"]);

function isSameOrigin(request) {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin") return false;
  return origin === null ? fetchSite === "same-origin" : origin === new URL(request.url).origin;
}

async function readSample(request) {
  if (!request.body || Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES) return null;

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

function sanitizeSample(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { kind, logged_in, snapshot_hit, device, standalone, build_id, effective_type = null } = input;
  if (kind !== "boot" && kind !== "plan-ranking") return null;
  if ([logged_in, snapshot_hit, standalone].some(value => typeof value !== "boolean")
    || !DEVICES.has(device) || typeof build_id !== "string" || !/^\d{14}$/.test(build_id)
    || (effective_type !== null && !EFFECTIVE_TYPES.has(effective_type))) return null;

  const sample = { kind, logged_in, snapshot_hit, device, standalone, build_id, effective_type };
  const metrics = kind === "boot" ? BOOT_METRICS : ["duration_ms"];
  for (const field of metrics) {
    const value = input[field] ?? null;
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > MAX_MS)) return null;
    sample[field] = value;
  }
  if (kind === "plan-ranking") return sample.duration_ms === null ? null : sample;
  return sample.first_tab_ms !== null || (!logged_in && sample.login_ready_ms !== null) ? sample : null;
}

export async function handleBootPerf(request, { env = process.env, fetchImpl = fetch } = {}) {
  try {
    if (request.method === "POST" && isSameOrigin(request)) {
      const supabaseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
      const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
      const sample = supabaseUrl && serviceRoleKey && sanitizeSample(await readSample(request));
      if (sample) {
        await callServiceRoleRpc({ supabaseUrl, serviceRoleKey }, "app_boot_perf_record",
          { p_sample: sample }, { fetchImpl, timeoutMs: 1000 });
      }
    }
  } catch {
    // 遙測是盡力送達，拒絕與寫入失敗都用空回應。
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
