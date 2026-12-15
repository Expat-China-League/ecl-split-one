"use strict";

const { createHash, timingSafeEqual } = require("node:crypto");
const { GameFinderBrokerError } = require("./game-finder-broker.cjs");
const { projectPerformance } = require("./deepward-performance.cjs");

const AREAS = new Set([1, 31]);
const NATIVE_PUBLIC_INFO = "公开";
const VISIBILITY_FIELDS = ["visibility", "historyVisibility", "identityVisibility"];
const RESTRICTION_FIELDS = ["hidden", "private", "isPrivate", "isHidden", "historyHidden"];
const PRIVACY_FIELDS = [...VISIBILITY_FIELDS, ...RESTRICTION_FIELDS];
const RANK_FIELDS = ["type", "tier", "winPoint", "wins", "losses", "total", "rate"];
const GAME_FIELDS = ["championId", "gameCreation", "position", "isWin", "win", "titleTime"];
const GAME_SCOPE_FIELDS = ["queueId", "queue_id", "gameType", "gameMode"];
const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 2;

function digest(value) {
  return createHash("sha256").update(value).digest();
}

function cleanId(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength && !/[\p{Cc}\p{Cf}]/u.test(value)
    ? value.trim()
    : "";
}

function riotIdKey(value) {
  const id = cleanId(value, 160);
  return /^[^#]+#[^#\s]+$/u.test(id) && id.split("#", 1)[0].trim()
    ? id.normalize("NFC").toLowerCase()
    : "";
}

function bodyInput(body) {
  if (!riotIdKey(body?.riotId)) {
    throw new GameFinderBrokerError("A valid full Riot ID is required.", { status: 400, code: "invalid_identity" });
  }
  if (!AREAS.has(body.areaId)) {
    throw new GameFinderBrokerError("Select Ionia or Super Server.", { status: 400, code: "invalid_server" });
  }
  return { riotId: body.riotId.trim(), areaId: body.areaId };
}

function isScalar(value) {
  return (typeof value === "string" && value.length <= 256)
    || typeof value === "boolean"
    || Number.isFinite(value);
}

function pickScalars(value, fields) {
  return Object.fromEntries(fields.filter((key) => isScalar(value?.[key])).map((key) => [key, value[key]]));
}

function readPrivacy(value) {
  const present = PRIVACY_FIELDS.filter((key) => value?.[key] != null);
  if (present.some((key) => !isScalar(value[key]))) {
    throw new GameFinderBrokerError("The provider privacy fields could not be verified.", { status: 502, code: "provider_malformed" });
  }
  return pickScalars(value, present);
}

function saysPublic(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "public";
}

function isRestricted(flags) {
  return VISIBILITY_FIELDS.some((key) => flags[key] != null && !saysPublic(flags[key]))
    || RESTRICTION_FIELDS.some((key) => flags[key] != null && ![false, 0, "0", "false"].includes(flags[key]));
}

function allowsDisclosure(flags, nativeScope = false) {
  return !isRestricted(flags) && (nativeScope || [flags.visibility, flags.historyVisibility].some(saysPublic));
}

function allowsEnvelopeDisclosure(envelope, subject) {
  return !isRestricted(envelope) && allowsDisclosure(subject, envelope.publicInfo === NATIVE_PUBLIC_INFO);
}

// The native ranked history encodes duration and K/D/A inside a localized label.
// Send only the parsed numbers, never the provider's HTML.
function rankedCard(game) {
  const fields = pickScalars(game, GAME_FIELDS);
  const title = cleanId(game.title, 256);
  const elapsed = title.match(/用时\s*(\d{1,3})\s*分\s*(\d{1,2})\s*秒/u);
  if (elapsed && Number(elapsed[2]) < 60) fields.gameTime = Number(elapsed[1]) * 60 + Number(elapsed[2]);
  const score = title.match(/\(\s*(\d{1,3})\s*-\s*(\d{1,3})\s*-\s*(\d{1,3})\s*\)\s*$/);
  if (score) fields.scoreInfo = score.slice(1).join("/");
  return fields;
}

function projectGame(game, queueId, nativeScope) {
  const gameId = Number.isSafeInteger(game?.gameId) ? String(game.gameId) : cleanId(game?.gameId, 256);
  if (!gameId) {
    throw new GameFinderBrokerError("The provider returned malformed ranked history.", { status: 502, code: "provider_malformed" });
  }
  const rawQueue = game?.queueId ?? game?.queue_id;
  if ((rawQueue != null && Number(rawQueue) !== queueId)
      || (game.gameType != null && game.gameType !== "MATCHED_GAME")
      || (game.gameMode != null && game.gameMode !== "CLASSIC")
      || (game.publicInfo != null && game.publicInfo !== NATIVE_PUBLIC_INFO)) return [];

  const flags = readPrivacy(game);
  const scope = pickScalars(game, GAME_SCOPE_FIELDS);
  return [{ gameId, ...scope, ...flags, ...(allowsDisclosure(flags, nativeScope) ? rankedCard(game) : {}) }];
}

function rankedEnvelopeIdentity(result, { riotId, areaId, openId }) {
  const subject = result?.battleInfo;
  const returnedId = cleanId(subject?.openId, 256);
  const returnedArea = Number(subject?.areaId ?? subject?.area ?? subject?.translateAreaId);
  if (String(result?.code) !== "1" || riotIdKey(subject?.nameInfoNew) !== riotIdKey(riotId)
      || !returnedId || (openId && returnedId !== openId) || returnedArea !== areaId) {
    throw new GameFinderBrokerError("The provider did not verify the requested player.", { status: 409, code: "identity_mismatch" });
  }
  return { subject, returnedId, returnedArea };
}

function projectEnvelope(result, identity, queueId, profileAllowsDisclosure = true) {
  const { subject, returnedId, returnedArea } = rankedEnvelopeIdentity(result, identity);
  if (queueId && !Array.isArray(result.data)) {
    throw new GameFinderBrokerError("The provider returned malformed ranked history.", { status: 502, code: "provider_malformed" });
  }
  if ((Object.hasOwn(result, "publicInfo") && result.publicInfo !== NATIVE_PUBLIC_INFO)
      || (subject.publicInfo != null && subject.publicInfo !== NATIVE_PUBLIC_INFO)) {
    throw new GameFinderBrokerError("The provider has not confirmed public visibility.", { status: 502, code: "provider_visibility" });
  }

  const nativeScope = result.publicInfo === NATIVE_PUBLIC_INFO;
  const envelopeFlags = { ...readPrivacy(result), ...(nativeScope ? { publicInfo: NATIVE_PUBLIC_INFO } : {}) };
  const subjectFlags = readPrivacy(subject);
  const canDisclose = profileAllowsDisclosure && allowsEnvelopeDisclosure(envelopeFlags, subjectFlags);
  const rankRows = canDisclose && !queueId && Array.isArray(subject.mapOneInfoList)
    ? subject.mapOneInfoList.slice(0, 8).map((rank) => pickScalars(rank, RANK_FIELDS))
    : [];
  const history = canDisclose && queueId
    ? result.data.slice(0, 20).flatMap((game) => projectGame(game, queueId, nativeScope))
    : [];

  return {
    code: 1,
    ...envelopeFlags,
    battleInfo: {
      nameInfoNew: subject.nameInfoNew.trim(),
      openId: returnedId,
      areaId: returnedArea,
      ...subjectFlags,
      ...(canDisclose && !queueId ? pickScalars(subject, ["level", "iconId"]) : {}),
      ...(!queueId ? { mapOneInfoList: rankRows } : {}),
    },
    data: history,
  };
}

function projectRanked(result, query) {
  const profile = projectEnvelope(result?.profile, query);
  const identity = { ...query, openId: profile.battleInfo.openId };
  const profileAllowsDisclosure = allowsEnvelopeDisclosure(profile, profile.battleInfo);
  const performance = profileAllowsDisclosure && projectPerformance(result.performance);
  if (performance) profile.battleInfo.performance = performance;
  return {
    profile,
    histories: {
      SOLO_DUO: projectEnvelope(result?.histories?.SOLO_DUO, identity, 420, profileAllowsDisclosure),
      FLEX: projectEnvelope(result?.histories?.FLEX, identity, 440, profileAllowsDisclosure),
    },
  };
}

function createDeepwardRequestGate(now = Date.now, detailLimit = 1) {
  let windowStart = null;
  let windowRequests = 0;
  let windowDetails = 0;
  let inFlight = false;

  return async function runDeepwardRequest(kind, operation) {
    const time = now();
    if (windowStart === null || time - windowStart >= WINDOW_MS) {
      windowStart = time;
      windowRequests = 0;
      windowDetails = 0;
    }
    const exhausted = windowRequests >= REQUESTS_PER_WINDOW + detailLimit - 1 ||
      (kind === "detail" ? windowDetails >= detailLimit : windowRequests - windowDetails >= REQUESTS_PER_WINDOW);
    if (inFlight || exhausted) {
      throw new GameFinderBrokerError("Too many requests.", {
        status: 429,
        code: "rate_limited",
        retryAfterSeconds: exhausted ? Math.max(1, Math.ceil((windowStart + WINDOW_MS - time) / 1000)) : 5,
      });
    }
    windowRequests += 1;
    if (kind === "detail") windowDetails += 1;
    inFlight = true;
    try {
      return await operation();
    } finally {
      inFlight = false;
    }
  };
}

function deepwardAuthorization(secret) {
  const expectedDigest = digest(secret);
  return function requireAuthorization(authorization) {
    const token = typeof authorization === "string" ? /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] : undefined;
    if (!token || !timingSafeEqual(expectedDigest, digest(token))) {
      throw new GameFinderBrokerError("Unauthorized.", { status: 401, code: "unauthorized" });
    }
  };
}

function createDeepwardRankedLookup({ secret, lookupRanked, onVerifiedRanked, now = Date.now, run = createDeepwardRequestGate(now) }) {
  if (!secret || typeof lookupRanked !== "function") throw new TypeError("Deepward ranked lookup requires a secret and provider adapter.");
  const requireAuthorization = deepwardAuthorization(secret);
  return async function searchDeepwardRanked({ authorization, readBody }) {
    requireAuthorization(authorization);
    const query = bodyInput(await readBody());
    return run("ranked", async () => {
      try {
        const result = projectRanked(await lookupRanked(query), query);
        onVerifiedRanked?.(query, result);
        return result;
      } catch (error) {
        if (error instanceof GameFinderBrokerError) throw error;
        throw new GameFinderBrokerError("The ranked lookup is temporarily unavailable.", { status: 502, code: "provider_unavailable" });
      }
    });
  };
}

module.exports = {
  createDeepwardRankedLookup, createDeepwardRequestGate, deepwardAuthorization, projectRanked,
  parseRankedQuery: bodyInput, rankedEnvelopeIdentity, readPrivacy, isRestricted,
};
