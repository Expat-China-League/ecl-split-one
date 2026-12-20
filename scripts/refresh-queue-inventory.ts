// Only for an isolated rollback rehearsal. No application defaults or URL
// options that can redirect the connection or select another schema.
export function localQueueTarget(mode: string | undefined, value: string | undefined) {
  if (mode !== "test" || !value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) || !url.port ||
    !/^\/ecl_(?:[a-z0-9]+_)*(test|fixture)$/.test(url.pathname) ||
    url.hash || (url.search && url.search !== "?sslmode=disable")) return null;
  return { datasourceUrl: url.href, database: url.pathname.slice(1) };
}

type Group = { status: string; _count: { _all: number } };

export function summarizeRefreshQueue(groups: Group[]) {
  const counts = {
    PENDING: 0, PROCESSING: 0, FAILED: 0, WAITING: 0,
    VERIFYING: 0, DEFERRED: 0, SUCCEEDED: 0, unknown: 0,
  };
  let unfinished = 0;
  for (const { status, _count } of groups) {
    const count = _count._all;
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid queue count.");
    // Never copy an unrecognized database value into the report.
    const key = Object.hasOwn(counts, status) ? status as keyof typeof counts : "unknown";
    counts[key] += count;
    if (status !== "SUCCEEDED") unfinished += count;
  }
  return { state: unfinished === 0 ? "drained" : "blocked", unfinished, counts };
}
