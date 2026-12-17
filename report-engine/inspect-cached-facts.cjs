"use strict";

// Local read-only rehearsal. This entry point has no queue, database, site,
// provider or snapshot writer. The only external inputs arrive on stdin.
const http = require("node:http");
const { createHmac, randomUUID } = require("node:crypto");
const { inspectGeneralProjection, inspectWindowProjection } = require("./verified-facts.cjs");

const windows = ["all", "solo", "flex"];
const playerPath = /^\/v1\/players\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const maxBytes = 2 * 1024 * 1024;
class Rejected extends Error {}
function check(condition, reason) {
  if (!condition) throw new Rejected(reason);
}

async function json(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= maxBytes, "oversize");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Rejected("invalid-json");
  }
}

function validate(config) {
  check(["test", "development"].includes(process.env.NODE_ENV), "configuration");
  const url = typeof config?.url === "string" ? URL.parse(config.url) : null;
  check(url && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)
    && url.port && [url.origin, url.origin + "/"].includes(config.url)
    && typeof config.token === "string" && /^[!-~]{32,}$/.test(config.token)
    && [config.source, config.transport].every(v => typeof v === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(v))
    && Array.isArray(config.subjects) && config.subjects.length > 0, "configuration");
  check(config.proofKey === undefined || (typeof config.proofKey === "string"
    && /^[a-f0-9]{64}$/.test(config.proofKey) && config.proofKey !== config.token.toLowerCase()), "configuration");
  const subjects = new Set();
  for (const subject of config.subjects) {
    check(["ionia", "super"].includes(subject?.server) && typeof subject.riotId === "string"
      && subject.riotId.length <= 160 && /^[^#]+#[^#\s]+$/u.test(subject.riotId)
      && !/[\p{Cc}\p{Cs}]/u.test(subject.riotId) && subject.riotId.split("#").every(p => p.trim() === p), "subject");
    const key = subject.server + "/" + subject.riotId.normalize("NFKC").toLowerCase();
    check(!subjects.has(key), "duplicate-subject");
    subjects.add(key);
  }
  return url.origin;
}

function client(origin, token) {
  return async (path, intent) => {
    const body = intent && JSON.stringify(intent);
    const response = await new Promise((resolve, reject) => {
      const req = http.request(origin + path, {
        method: body ? "POST" : "GET", agent: false, signal: AbortSignal.timeout(10000),
        headers: {
          authorization: "Bearer " + token, accept: "application/json",
          ...(body && { "content-type": "application/json", "content-length": Buffer.byteLength(body),
            "idempotency-key": randomUUID() }),
        },
      }, resolve);
      req.on("error", reject);
      req.end(body);
    });
    try {
      check(response.statusCode === 200, "unavailable");
      const correlation = response.headers["x-correlation-id"];
      const result = await json(response);
      check(typeof correlation === "string" && correlation.length > 0
        && result?.correlationId === correlation, "correlation");
      return result;
    } finally {
      response.destroy();
    }
  };
}

async function readPair(read, subject, queue, expectedId) {
  const job = await read("/v1/lookups", {
    region: "CN", server: subject.server, riotId: subject.riotId, sections: ["profile", "history"],
    queue, freshness: "cached",
  });
  check(typeof job.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(job.id)
    && job.state === "complete" && job.retryAfterMs === 0 && Array.isArray(job.sections)
    && job.sections.length === 2 && job.sections.every(row => row?.outcome === "ready"
      && Number.isSafeInteger(row.version) && row.version > 0), "receipt");
  const profile = job.sections.find(row => row.section === "profile");
  const history = job.sections.find(row => row.section === "history");
  const playerId = typeof profile?.href === "string" && profile.href.match(playerPath)?.[1];
  const suffix = queue === "all" ? "" : "?queue=" + queue;
  check(playerId && profile.href === "/v1/players/" + playerId && (!expectedId || playerId === expectedId)
    && history?.href === profile.href + "/history" + suffix, "binding");
  // Never follow a service-supplied absolute URL, query or redirect.
  const [p, h] = await Promise.all([read(profile.href), read(history.href)]);
  check(Number.isSafeInteger(p.version) && p.version >= profile.version &&
    Number.isSafeInteger(h.version) && h.version >= history.version, "version");
  return { playerId, profile: p, history: h };
}

function summary() {
  return {
    subjects: 0, staleProfiles: 0, distinctGames: 0, missingRanks: { solo: 0, flex: 0 },
    windows: Object.fromEntries(windows.map(q => [q, { verified: 0, games: 0, empty: 0, stale: 0, partial: 0 }])),
    officialRefreshEligible: false, reasons: {},
  };
}

async function inspect(config) {
  const read = client(validate(config), config.token);
  const proof = config.proofKey && createHmac("sha256", Buffer.from(config.proofKey, "hex"));
  const result = summary();
  const byServer = {};
  const profiles = new Set();
  for (const subject of config.subjects) {
    const pairs = {};
    for (const queue of windows) pairs[queue] = await readPair(read, subject, queue, pairs.all?.playerId);
    const target = { ...subject, playerId: pairs.all.playerId };
    check(!profiles.has(target.playerId), "duplicate-profile");
    profiles.add(target.playerId);
    const nowMs = Date.now();
    const counters = [result, byServer[subject.server] ??= summary()];
    const reasons = new Set(["no-official-binding"]);
    const byGame = new Map();
    let staleProfile = false;
    for (const queue of windows) {
      const { profile, history } = pairs[queue];
      const args = { target, profile, history, source: config.source, transport: config.transport, nowMs };
      const verified = queue === "all" ? inspectGeneralProjection(args) : inspectWindowProjection(args, queue);
      check(verified.status === "compatible", verified.reason);
      staleProfile ||= verified.profileStale;
      for (const reason of verified.reasons) {
        // Each pair is inspected separately. Both ranked windows are required
        // and checked here, so a single-pair absence is not a combined gap.
        if (reason !== "missing-solo-history" && reason !== "missing-flex-history") reasons.add(reason);
      }
      for (const game of history.data.games) {
        const previous = byGame.get(game.id);
        const knownQueue = game.queue === "all" ? undefined : game.queue;
        if (previous) {
          check(!knownQueue || !previous.queue || knownQueue === previous.queue, "queue-conflict");
          for (const key of ["champion", "won", "playedAt"]) {
            check(previous[key] == null || game[key] == null || previous[key] === game[key], "game-conflict");
          }
        }
        byGame.set(game.id, { ...game, queue: knownQueue || previous?.queue });
        if (queue !== "all" && (!game.champion || game.champion.length > 80 || typeof game.won !== "boolean")) {
          reasons.add("incomplete-ranked-card");
        }
      }
      // Keep the original wire field order. Exclude request-specific IDs and freshness.
      proof?.update(JSON.stringify([profile.id, profile.version, profile.observedAt, profile.data,
        history.version, history.observedAt, history.coverage, history.data]) + "\n");
      for (const counter of counters) {
        const totals = counter.windows[queue];
        totals.verified++;
        totals.games += verified.games;
        if (history.completeness === "partial") totals.partial++;
        else if (!verified.games) totals.empty++;
        if (verified.historyStale) totals.stale++;
      }
    }
    for (const counter of counters) {
      counter.subjects++;
      counter.distinctGames += byGame.size;
      if (staleProfile) counter.staleProfiles++;
      for (const queue of ["solo", "flex"]) {
        if (reasons.has("missing-" + queue + "-rank")) counter.missingRanks[queue]++;
      }
      for (const reason of reasons) counter.reasons[reason] = (counter.reasons[reason] || 0) + 1;
    }
  }
  return { ok: true, ...result, byServer, ...(proof && { proof: proof.digest("hex") }) };
}

async function main() {
  try {
    check(process.argv.length === 2, "configuration");
    const counts = await inspect(await json(process.stdin));
    console.log(JSON.stringify(counts));
  } catch (error) {
    // Only locally enumerated failures are safe on stdout. Never include
    // response or configuration content, exception details, IDs or the URL.
    const reason = error instanceof Rejected ? error.message : "unavailable";
    console.log(JSON.stringify({ ok: false, officialRefreshEligible: false, reason }));
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
