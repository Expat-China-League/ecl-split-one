"use strict";

const { parseRankedQuery, projectRanked, rankedEnvelopeIdentity, readPrivacy, isRestricted } =
  require("./deepward-ranked-bridge.cjs");
const { explicitlyPrivate } = require("./deepward-ranked-detail.cjs");
const { LzyumiResponseError } = require("./lzyumi-client.cjs");

const scopes = [null, "profile", "solo", "flex"];
const labels = new Map([
  ["公开", "public"], ["不公开", "non_public"], ["私密", "private"], ["未知", "unknown"],
]);

function marker(value) {
  if (value == null || !Object.hasOwn(value, "publicInfo")) return "missing";
  if (value.publicInfo === null) return "null";
  return labels.get(value.publicInfo) ?? "other";
}

function flags(value) {
  try {
    const privacy = readPrivacy(value);
    if (explicitlyPrivate(privacy) || ["hidden", "private"].includes(
      String(privacy.identityVisibility ?? "").trim().toLowerCase(),
    )) return "explicit_restriction";
    if (isRestricted(privacy)) return "unrecognized";
    return Object.keys(privacy).length ? "clear" : "missing";
  } catch {
    return "malformed";
  }
}

function failure(error) {
  if (error instanceof LzyumiResponseError) {
    if (error.code === "6") return "session_rejected";
    if (error.code === "7") return "provider_busy";
    if (error.reason === "malformed-history") return "provider_malformed";
    return "provider_error";
  }
  if (error?.name === "TimeoutError") return "provider_timeout";
  return ["identity_mismatch", "identity_not_found", "provider_unavailable", "provider_timeout",
    "provider_visibility", "provider_malformed"].includes(error?.code) ? error.code : "lookup_failed";
}

// Only the last response for each filter is relevant after a name retry or session recovery.
// A marker on an unverified response is never evidence about the requested player.
async function checkRankedVisibility(input, lookupRanked) {
  const query = parseRankedQuery(input);
  const event = { profile: null, solo: null, flex: null };
  let openId;
  function observeHistory(filter, response) {
    const scope = scopes[filter];
    if (!scope) return;
    if (filter === 1) openId = undefined;
    let verified = false;
    if (filter === 1 || openId) {
      try {
        openId = rankedEnvelopeIdentity(response, { ...query, openId }).returnedId;
        verified = true;
      } catch { /* A lookup can reject an earlier candidate and retry. */ }
    }
    const data = response?.data;
    event[scope] = {
      verified,
      data: data === null ? "null" : Array.isArray(data) ? (data.length ? "rows" : "empty") : "invalid",
      publicInfo: marker(response),
      subjectPublicInfo: marker(response?.battleInfo),
      flags: flags(response),
      subjectFlags: flags(response?.battleInfo),
    };
  }
  try {
    const result = await lookupRanked(query, { includePerformance: false, observeHistory });
    projectRanked(result, query);
    event.outcome = "projected";
  } catch (error) {
    event.outcome = failure(error);
  }
  return event;
}

function visibilityQueries(args) {
  const [mode, id, ...tail] = args;
  const [area, region, flag] = tail.slice(-3);
  if (mode !== "--check-player" || ![3, 5].includes(tail.length)
      || (tail.length === 5 && tail[0] !== mode)
      || area !== "--area-id" || !["1", "31"].includes(region) || flag !== "--ranked-visibility") {
    throw new Error("Invalid ranked visibility arguments.");
  }
  return (tail.length === 5 ? [id, tail[1]] : [id]).map((riotId) =>
    parseRankedQuery({ riotId, areaId: Number(region) }));
}

module.exports = { checkRankedVisibility, visibilityQueries };
