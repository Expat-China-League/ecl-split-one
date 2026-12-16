"use strict";

const { createHash } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");

class FactsError extends Error {
  constructor(code) {
    super("Verified player evidence is unavailable.");
    this.name = "FactsError";
    this.code = code;
  }
}

function requireValue(condition, code = "invalid_evidence") {
  if (!condition) throw new FactsError(code);
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reference = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const maxAgeMs = 5 * 60 * 1000;

function workerRole(env = process.env) {
  const role = env.ECL_FACTS_WORKER_ROLE || "combined";
  requireValue(["combined", "reports-only", "verified-refresh"].includes(role), "configuration");
  return { reports: role !== "verified-refresh", refresh: role !== "reports-only", verified: role === "verified-refresh" };
}

// Provision only after reviewing an independent link. Never infer it from a name.
function bindingKey(target) {
  return digest([target.profileId, target.chinaServerId, target.openId]);
}

function configuration(env = process.env) {
  let url, links;
  try {
    url = new URL(env.ECL_FACTS_ORIGIN);
    links = JSON.parse(env.ECL_FACTS_BINDINGS);
  } catch {
    throw new FactsError("configuration");
  }
  const rehearsal = ["development", "test"].includes(env.NODE_ENV);
  const source = env.ECL_FACTS_SOURCE ?? "synthetic";
  const transport = env.ECL_FACTS_TRANSPORT ?? "fixture";
  const reserved = value => ["synthetic", "fixture"].includes(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  requireValue([source, transport].every(value => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(value))
    && ((!reserved(source) && !reserved(transport))
      || (rehearsal && source === "synthetic" && transport === "fixture"))
    && (!loopback || rehearsal)
    && !url.username && !url.password && url.href === url.origin + "/"
    && (url.protocol === "https:" || (url.protocol === "http:" && loopback && rehearsal))
    && typeof env.ECL_FACTS_TOKEN === "string" && /^[!-~]{32,}$/.test(env.ECL_FACTS_TOKEN)
    && links && typeof links === "object" && !Array.isArray(links)
    && Object.keys(links).length > 0
    && Object.entries(links).every(([key, value]) => /^[0-9a-f]{64}$/.test(key) && reference(value)), "configuration");
  return { origin: url.origin, token: env.ECL_FACTS_TOKEN, links, source, transport };
}

// The in-memory fixture reader must never feed an ECL job queue or snapshot writer.
function verifiedWriter(env = process.env, fetchImpl = fetch) {
  requireValue(env.ECL_FACTS_SOURCE && env.ECL_FACTS_SOURCE !== "synthetic"
    && env.ECL_FACTS_TRANSPORT && env.ECL_FACTS_TRANSPORT !== "fixture", "configuration");
  return verifiedClient(env, fetchImpl);
}

function verifiedWorkerClient(env = process.env, fetchImpl = fetch) {
  let site;
  try {
    site = new URL(env.ECL_SITE_URL);
  } catch {
    throw new FactsError("configuration");
  }
  requireValue(site.protocol === "https:" && !site.username && !site.password
    && env.ECL_SITE_URL === site.origin, "configuration");
  return verifiedWriter(env, fetchImpl);
}

function verifiedClient(env = process.env, fetchImpl = fetch) {
  requireValue(typeof window === "undefined", "configuration");
  const { origin, token, links, source, transport } = configuration(env);

  async function read(path, deadline, payload, key) {
    const left = deadline - Date.now();
    requireValue(left > 0, "deadline");
    let response;
    try {
      response = await fetchImpl(origin + path, {
        method: payload ? "POST" : "GET",
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(left),
        headers: { Authorization: "Bearer " + token,
          ...(payload && { "Content-Type": "application/json", "Idempotency-Key": key }) },
        ...(payload && { body: JSON.stringify(payload) }),
      });
    } catch {
      throw new FactsError("unavailable");
    }
    if (response.status !== 200 && !(payload && response.status === 202)) {
      await response.body?.cancel().catch(() => {});
      const reason = { 401: "denied", 403: "denied", 404: "missing", 410: "withdrawn",
        422: "unsupported", 429: "busy", 503: "busy" };
      throw new FactsError(reason[response.status] || "unavailable");
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        requireValue(bytes <= 2 * 1024 * 1024);
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new FactsError("invalid_response");
    }
  }

  async function lookup(playerId, server, queue, sections, jobId, deadline) {
    const intent = { region: "CN", playerId, server, queue, sections, freshness: "refresh" };
    const key = digest(["refresh", jobId, intent]);
    // Retrying an ambiguous network failure must preserve the exact intent and key.
    let receipt;
    try {
      receipt = await read("/v1/lookups", deadline, intent, key);
    } catch (error) {
      if (error.code !== "unavailable") throw error;
      receipt = await read("/v1/lookups", deadline, intent, key);
    }
    const id = receipt?.id;
    requireValue(reference(id));
    for (;;) {
      requireValue(receipt?.id === id && Array.isArray(receipt.sections));
      requireValue(receipt.state !== "withdrawn", "withdrawn");
      if (receipt.state === "complete") {
        requireValue(receipt.sections.length === sections.length && receipt.retryAfterMs === 0);
        return Promise.all(sections.map(async section => {
          const row = receipt.sections.find(s => s?.section === section);
          const href = "/v1/players/" + playerId + (section === "history" ? "/history?queue=" + queue : "");
          // Never resolve arbitrary links or follow a redirect with the worker credential.
          requireValue(row?.outcome === "ready" && row.href === href && count(row.version) && row.version > 0);
          const fact = await read(href, deadline);
          // A link serves the newest revision. Never accept a result older than the receipt.
          requireValue(fact?.schemaVersion === "1" && fact.section === section && count(fact.version)
            && fact.version >= row.version && fact.source === source && fact.transport === transport
            && fact.availability === "available" && fact.completeness === "complete"
            && fact.visibility === "ecl" && fact.freshness === "fresh"
            && fact.data?.verified === true && typeof fact.observedAt === "string"
            && Number.isFinite(Date.parse(fact.observedAt)));
          requireValue(fact.id === playerId && fact.data.server === server, "identity_mismatch");
          return fact;
        }));
      }
      requireValue(["pending", "partial"].includes(receipt.state)
        && Number.isSafeInteger(receipt.retryAfterMs) && receipt.retryAfterMs > 0
        && receipt.retryAfterMs < deadline - Date.now(), "unavailable");
      await wait(receipt.retryAfterMs);
      receipt = await read("/v1/jobs/" + id, deadline);
    }
  }

  return async function refresh(job) {
    const target = job.target;
    const server = target.chinaServerId === 1 ? "ionia" : target.chinaServerId === 31 ? "super" : null;
    requireValue(server && target.riotName && target.riotTag && target.openId && target.profileId
      && job.id && typeof job.leaseExpiresAt === "string", "unsupported");
    const playerId = links[bindingKey(target)];
    requireValue(reference(playerId), "identity_mismatch");
    const deadline = Date.parse(job.leaseExpiresAt) - 1000;
    requireValue(Number.isFinite(deadline) && deadline > Date.now(), "deadline");
    const [[profile, solo], [flex]] = await Promise.all([
      lookup(playerId, server, "solo", ["profile", "history"], job.id, deadline),
      lookup(playerId, server, "flex", ["history"], job.id, deadline),
    ]);
    const fullName = target.riotName + "#" + target.riotTag;
    const normalize = value => value.normalize("NFKC").trim().toLowerCase();
    requireValue(typeof profile.data.riotId === "string" && normalize(profile.data.riotId) === normalize(fullName),
      "identity_mismatch");
    const ranks = profile.data.ranks;
    requireValue(Array.isArray(ranks) && ranks.length === 2 && new Set(ranks.map(row => row?.queue)).size === 2);
    const mapOneInfoList = ranks.map(row => {
      requireValue(["solo", "flex"].includes(row?.queue) && typeof row.tier === "string"
        && row.tier.trim() && row.tier.length <= 80 && count(row.lp) && count(row.wins) && count(row.losses));
      return { type: row.queue === "solo" ? "Solo/Duo" : "Flex", tier: row.tier,
        winPoint: row.lp, wins: row.wins, losses: row.losses, total: row.wins + row.losses };
    });
    const seen = new Set();
    function history(fact, queue) {
      const games = fact.data.games;
      requireValue(fact.data.playerId === playerId, "identity_mismatch");
      requireValue(Array.isArray(games) && fact.coverage?.queue === queue
        && fact.coverage.observed === games.length && fact.coverage.total === games.length);
      const rows = games.map(game => {
        requireValue(reference(game?.id) && !seen.has(game.id) && game.queue === queue
          && typeof game.won === "boolean" && typeof game.champion === "string"
          && game.champion.trim() && game.champion.length <= 80);
        seen.add(game.id);
        return { gameId: game.id, championId: game.champion, isWin: Number(game.won) };
      });
      return { status: "available", value: { code: 1, data: rows.slice(0, 20) } };
    }

    const times = [profile, solo, flex].map(fact => Date.parse(fact.observedAt));
    const oldest = Math.min(...times);
    const previous = target.expectedLastLookupAt === null ? 0 : Date.parse(target.expectedLastLookupAt);
    const now = Date.now();
    requireValue(Math.max(...times) <= now && now - oldest < maxAgeMs
      && oldest > previous && now < deadline, "stale");
    return {
      observedAt: new Date(oldest).toISOString(),
      resolvedRiotId: profile.data.riotId, openId: target.openId, areaId: target.chinaServerId,
      profile: { code: 1, battleInfo: { mapOneInfoList }, data: [] },
      queues: { SOLO_DUO: history(solo, "solo"), FLEX: history(flex, "flex") },
      recent: { status: "unavailable", reason: "unsupported" },
    };
  };
}

module.exports = { bindingKey, verifiedClient, verifiedWriter, verifiedWorkerClient, workerRole };
