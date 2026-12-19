const MAX_QUERY_TIMINGS = 40;
type Phase = "auth" | "scope";

function parseOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

export function createServerTiming(
  databaseUrl: string,
  labels: ReadonlySet<string>,
  now = () => performance.now(),
  fetchImpl = fetch
) {
  const startedAt = now();
  // 計時只是診斷：網址解析不了就不計，不能讓它擋住任何請求。
  const databaseOrigin = parseOrigin(databaseUrl);
  const phases = {
    auth: { active: 0, startedAt: 0, duration: 0, measured: false },
    scope: { active: 0, startedAt: 0, duration: 0, measured: false }
  };
  const queries: { label: string; duration: number }[] = [];

  function startPhase(name: Phase) {
    const phase = phases[name];
    if (phase.active++ === 0) phase.startedAt = now();
    return () => {
      // 平行 batch 的範圍查詢只計一次重疊的時間。
      if (--phase.active === 0) phase.duration += now() - phase.startedAt;
      phase.measured = true;
    };
  }

  async function measurePhase<T>(name: Phase, run: () => Promise<T>): Promise<T> {
    const done = startPhase(name);
    try {
      return await run();
    } finally {
      done();
    }
  }

  async function timedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (queries.length >= MAX_QUERY_TIMINGS) return fetchImpl(input, init);
    let url: URL;
    try {
      url = new URL(input instanceof Request ? input.url : input);
    } catch {
      return fetchImpl(input, init);
    }
    const target = /^\/rest\/v1\/(?:rpc\/)?([a-z0-9_]+)$/.exec(url.pathname)?.[1];
    if (!databaseOrigin || url.origin !== databaseOrigin || !target) return fetchImpl(input, init);

    // 只顯示程式碼內的表／RPC 名稱。URL、查詢字串、標頭、內文一律不寫入。
    const query = { label: labels.has(target) ? target : "", duration: 0 };
    queries.push(query);
    const queryStartedAt = now();
    try {
      return await fetchImpl(input, init);
    } finally {
      query.duration = now() - queryStartedAt;
    }
  }

  function header(responseBytes: number) {
    const parts = [`edge;dur=${(now() - startedAt).toFixed(1)}`];
    for (const [name, phase] of Object.entries(phases)) {
      if (phase.measured) parts.push(`${name};dur=${phase.duration.toFixed(1)}`);
    }
    for (const [index, { label, duration }] of queries.entries()) {
      parts.push(`q${index};dur=${duration.toFixed(1)}${label ? `;desc="${label}"` : ""}`);
    }
    parts.push(`resp;desc="${responseBytes}"`);
    return parts.join(", ");
  }

  return { startPhase, measurePhase, fetch: timedFetch, header };
}
