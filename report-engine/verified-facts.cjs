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

// Both readers require the same provenance, identity and audience. Receipt,
// completeness and freshness requirements for a job stay in verifiedClient.
function validateFact(fact, section, { source, transport, playerId, server }) {
  requireValue(fact?.schemaVersion === "1" && fact.section === section && count(fact.version)
    && fact.source === source && fact.transport === transport && fact.availability === "available"
    && fact.visibility === "ecl" && fact.data?.verified === true && typeof fact.observedAt === "string"
    && Number.isFinite(Date.parse(fact.observedAt)));
  requireValue(fact.id === playerId && fact.data.server === server, "identity_mismatch");
  if (section === "history") {
    // Validate each receipt before a pending sibling can defer the pair.
    // Individual games have their own champion fields.
    for (const scope of [fact, fact.coverage, fact.data]) {
      requireValue(scope && !Object.hasOwn(scope, "selector")
        && (!Object.hasOwn(scope, "filter") || scope.filter === "default")
        && (!Object.hasOwn(scope, "champion") || scope.champion === null), "invalid_coverage");
    }
  }
}

function validateProfileName(profile, fullName) {
  const normalize = value => value.normalize("NFKC").trim().toLowerCase();
  requireValue(typeof profile.data.riotId === "string" && normalize(profile.data.riotId) === normalize(fullName),
    "identity_mismatch");
}

function validateWindow(fact, playerId, queue) {
  const games = fact.data.games;
  requireValue(fact.data.playerId === playerId, "identity_mismatch");
  requireValue(Array.isArray(games) && fact.coverage?.queue === queue && fact.coverage.observed === games.length);
  return games;
}

const text = value => typeof value === "string" && !!value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value);
const timestamp = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value));
const nullableCount = value => value === null || count(value);

function validLocalMinute(value) {
  if (typeof value !== "string") return false;
  const match = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d$/.exec(value);
  // The year is unknown, so February can include the 29th.
  return !!match && Number(match[2]) <= [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(match[1]) - 1];
}

function inspectCard(game, seen) {
  requireValue(reference(game?.id) && !seen.has(game.id), "invalid_card");
  seen.add(game.id);
  requireValue((game.queue === undefined || ["all", "solo", "flex"].includes(game.queue))
    && (game.champion === undefined || text(game.champion))
    && (game.won == null || typeof game.won === "boolean")
    && (game.role == null || text(game.role))
    && (game.playedAt == null || timestamp(game.playedAt))
    && (game.playedLocalTime === undefined || validLocalMinute(game.playedLocalTime))
    && ["kills", "deaths", "assists", "durationSeconds"].every(key => game[key] === undefined || nullableCount(game[key]))
    && (game.items === undefined || (Array.isArray(game.items) && game.items.every(nullableCount))), "invalid_card");
}

// Offline compatibility check only. The caller supplies an independently
// expected service target. No lease, job, credentials, provider or DB access.
// The aggregate deliberately cannot serve as a refresh snapshot or report.
function inspectGeneralProjection(input) {
  return inspectWindowProjection(input, "all");
}

function inspectWindowProjection(input, queue) {
  try {
    requireValue(["all", "solo", "flex"].includes(queue), "invalid_coverage");
    const { target, source, transport, profile, history, nowMs } = input ?? {};
    requireValue([source, transport].every(v => typeof v === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(v))
      && count(nowMs), "configuration");
    requireValue(reference(target?.playerId) && ["ionia", "super"].includes(target.server)
      && text(target.riotId) && /^[^#]+#[^#\s]+$/u.test(target.riotId), "identity_mismatch");
    const expected = { source, transport, playerId: target.playerId, server: target.server };
    const reasons = ["solo", "flex"].filter(q => q !== queue).map(q => "missing-" + q + "-history");
    const age = {};
    for (const [section, fact] of [["profile", profile], ["history", history]]) {
      requireValue(fact, "missing-" + section);
      requireValue(fact.visibility === "ecl" && fact.availability === "available" && fact.data?.scoutingTag === undefined,
        "restricted");
      validateFact(fact, section, expected);
      requireValue(timestamp(fact.observedAt) && Date.parse(fact.observedAt) <= nowMs
        && ["fresh", "stale"].includes(fact.freshness)
        && (fact.correlationId === undefined || text(fact.correlationId)));
      age[section] = fact.freshness === "stale" || nowMs - Date.parse(fact.observedAt) >= maxAgeMs;
      const coverage = fact.coverage;
      requireValue(coverage?.queue === (section === "profile" ? "all" : queue)
        && count(coverage.observed) && count(coverage.total)
        && coverage.total >= coverage.observed
        && (fact.completeness === "partial" || (fact.completeness === "complete" && coverage.total === coverage.observed)),
      "invalid_coverage");
      if (fact.completeness === "partial") reasons.push("partial-" + section);
    }
    validateProfileName(profile, target.riotId);
    requireValue(profile.coverage.observed === 1
      && (profile.data.level === undefined || count(profile.data.level))
      && (profile.data.iconId === undefined || count(profile.data.iconId))
      && (profile.data.leagueEligible === undefined || typeof profile.data.leagueEligible === "boolean"));
    const ranks = profile.data.ranks === undefined ? [] : profile.data.ranks;
    const queues = new Set();
    requireValue(Array.isArray(ranks), "invalid_rank");
    for (const rank of ranks) {
      requireValue(["solo", "flex"].includes(rank?.queue) && !queues.has(rank.queue) && text(rank.tier)
        && (rank.lp === null || Number.isSafeInteger(rank.lp))
        && nullableCount(rank.wins) && nullableCount(rank.losses), "invalid_rank");
      queues.add(rank.queue);
      if (![rank.lp, rank.wins, rank.losses].every(count)) reasons.push("incomplete-" + rank.queue + "-rank");
    }
    for (const queue of ["solo", "flex"]) if (!queues.has(queue)) reasons.push("missing-" + queue + "-rank");

    const games = validateWindow(history, target.playerId, queue);
    const seen = new Set();
    for (const game of games) {
      inspectCard(game, seen);
      requireValue(queue === "all" || game.queue === queue, "queue_mismatch");
    }
    const stale = age.profile || age.history;
    if (stale) reasons.push("stale");
    return {
      status: "compatible", officialRefreshEligible: false, reasons,
      games: games.length, rankQueues: [...queues], stale, profileStale: age.profile, historyStale: age.history,
      observedAt: new Date(Math.min(Date.parse(profile.observedAt), Date.parse(history.observedAt))).toISOString(),
      profileObservedAt: profile.observedAt, historyObservedAt: history.observedAt,
    };
  } catch (error) {
    return { status: "incompatible", officialRefreshEligible: false,
      reason: error instanceof FactsError ? error.code : "invalid_evidence" };
  }
}

function verifiedClient(env = process.env, fetchImpl = fetch) {
  requireValue(typeof window === "undefined", "configuration");
  const { origin, token, links, source, transport } = configuration(env);

  async function read(path, deadline, signal, payload, key) {
    const left = deadline - Date.now();
    requireValue(left > 0, "deadline");
    const timeout = AbortSignal.timeout(left);
    const cancelled = () => signal.aborted || timeout.aborted || Date.now() >= deadline;
    requireValue(!cancelled(), "deadline");
    let response;
    try {
      response = await fetchImpl(origin + path, {
        method: payload ? "POST" : "GET",
        redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, timeout]),
        headers: { Authorization: "Bearer " + token,
          ...(payload && { "Content-Type": "application/json", "Idempotency-Key": key }) },
        ...(payload && { body: JSON.stringify(payload) }),
      });
    } catch {
      throw new FactsError(cancelled() ? "deadline" : "unavailable");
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
      throw new FactsError(cancelled() ? "deadline" : "invalid_response");
    }
  }

  async function lookup(playerId, server, queue, sections, job, deadline, signal) {
    const intent = { region: "CN", playerId, server, queue, sections, freshness: "refresh" };
    // Recover both halves of a scheduled refresh even when the first request
    // finished before the other reached the service. Each key remains distinct.
    const key = job.paired === true
      ? "pair1." + digest(["scheduled", job.id, playerId, server]) + "." + queue
      : digest(["refresh", job.id, intent]);
    // Retrying an ambiguous network failure must preserve the exact intent and key.
    const submit = () => read("/v1/lookups", deadline, signal, intent, key);
    let receipt;
    try {
      receipt = await submit();
    } catch (error) {
      if (error.code !== "unavailable") throw error;
      receipt = await submit();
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
          const fact = await read(href, deadline, signal);
          // Links serve the latest revision. A resumed pair must stay on the original receipt.
          requireValue(job.paired === true ? fact?.version === row.version : fact?.version >= row.version);
          requireValue(fact.completeness === "complete" && fact.freshness === "fresh");
          validateFact(fact, section, { source, transport, playerId, server });
          return fact;
        }));
      }
      requireValue(["pending", "partial"].includes(receipt.state)
        && Number.isSafeInteger(receipt.retryAfterMs) && receipt.retryAfterMs > 0, "unavailable");
      const retryAt = Date.now() + receipt.retryAfterMs;
      requireValue(Number.isFinite(new Date(retryAt).getTime()), "invalid_response");
      if (retryAt >= deadline) {
        throw Object.assign(new FactsError("deadline"), { retryAt });
      }
      try {
        await wait(receipt.retryAfterMs, undefined, { signal });
      } catch {
        throw Object.assign(new FactsError("deadline"), { retryAt });
      }
      receipt = await read("/v1/jobs/" + id, deadline, signal);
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
    const controller = new AbortController();
    const signal = job.signal ? AbortSignal.any([controller.signal, job.signal]) : controller.signal;
    // End sibling polling when either queue fails. No provider work is cancelled.
    // If both sides have pending receipts, honor the later retry instruction.
    // A terminal refusal still takes precedence over either pending result.
    async function branch(queue, sections) {
      try {
        return await lookup(playerId, server, queue, sections, job, deadline, signal);
      } catch (error) {
        if (error.code === "deadline") return { retryAt: error.retryAt ?? Date.now() };
        throw error;
      }
    }
    const pair = await Promise.all([
      branch("solo", ["profile", "history"]),
      branch("flex", ["history"]),
    ]).finally(() => controller.abort());
    if (pair.some(outcome => !Array.isArray(outcome))) {
      throw Object.assign(new FactsError("deadline"), {
        retryAt: Math.max(...pair.map(outcome => Array.isArray(outcome) ? 0 : outcome.retryAt)),
      });
    }
    const [[profile, solo], [flex]] = pair;
    const fullName = target.riotName + "#" + target.riotTag;
    validateProfileName(profile, fullName);
    const ranks = profile.data.ranks;
    requireValue(profile.coverage?.queue === "all" && profile.coverage.observed === 1 && profile.coverage.total === 1
      && profile.data.leagueEligible !== false && profile.data.scoutingTag === undefined);
    requireValue(Array.isArray(ranks) && ranks.length >= 1 && ranks.length <= 2
      && ranks.some(row => row?.queue === "solo") && new Set(ranks.map(row => row?.queue)).size === ranks.length);
    const mapOneInfoList = ranks.map(row => {
      requireValue(["solo", "flex"].includes(row?.queue) && text(row.tier)
        && row.tier.trim() !== "-" && row.tier.length <= 80 && count(row.lp) && count(row.wins) && count(row.losses));
      return { type: row.queue === "solo" ? "Solo/Duo" : "Flex", tier: row.tier,
        winPoint: row.lp, wins: row.wins, losses: row.losses, total: row.wins + row.losses };
    });
    const seen = new Set();
    function history(fact, queue) {
      const games = validateWindow(fact, playerId, queue);
      requireValue(fact.coverage.total === games.length);
      const rows = games.map(game => {
        requireValue(reference(game?.id) && !seen.has(game.id) && game.queue === queue
          && typeof game.won === "boolean" && typeof game.champion === "string"
          && game.champion.trim() && game.champion.length <= 80);
        seen.add(game.id);
        return { gameId: game.id, championId: game.champion, isWin: Number(game.won) };
      });
      return { status: "available", value: { code: 1, data: rows.slice(0, 20) } };
    }

    const queues = { SOLO_DUO: history(solo, "solo"), FLEX: history(flex, "flex") };
    // No Flex rank is coherent only with a verified, explicitly empty Flex window.
    requireValue(ranks.length === 2 || flex.coverage.total === 0);
    const times = [profile, solo, flex].map(fact => Date.parse(fact.observedAt));
    const oldest = Math.min(...times);
    const previous = target.expectedLastLookupAt === null ? 0 : Date.parse(target.expectedLastLookupAt);
    const now = Date.now();
    requireValue(Math.max(...times) <= now && now - oldest < maxAgeMs
      && oldest > previous, "stale");
    requireValue(now < deadline && !job.signal?.aborted, "deadline");
    return {
      observedAt: new Date(oldest).toISOString(),
      resolvedRiotId: profile.data.riotId, openId: target.openId, areaId: target.chinaServerId,
      profile: { code: 1, battleInfo: { mapOneInfoList }, data: [] },
      queues,
      recent: { status: "unavailable", reason: "unsupported" },
    };
  };
}

module.exports = { bindingKey, inspectGeneralProjection, inspectWindowProjection, verifiedClient, verifiedWriter, verifiedWorkerClient, workerRole };
