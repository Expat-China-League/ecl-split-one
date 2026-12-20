"use strict";

const { classifyLzyumiDetailRoster } = require("./lzyumi-detail-roster.cjs");

const INVISIBLE_CONTROL_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const RIOT_KEY_SPACING_PATTERN = /[\s\p{Zs}\u1160\uFFA0]+/gu;
const LZYUMI_INHOUSE_LABEL = "\u65b0\u6a21\u5f0f";

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalize(value) {
  return clean(value).normalize("NFKC").replace(INVISIBLE_CONTROL_PATTERN, "").toLowerCase();
}

function splitRiotId(value) {
  const raw = clean(value);
  const index = raw.lastIndexOf("#");
  if (index < 0) return { riotName: raw, riotTag: "" };
  return {
    riotName: raw.slice(0, index).trim(),
    riotTag: raw.slice(index + 1).trim(),
  };
}

function riotNameKey(value) {
  return normalize(value).replace(RIOT_KEY_SPACING_PATTERN, "");
}

function riotIdKey(name, tag) {
  const normalizedName = riotNameKey(name);
  const normalizedTag = normalize(tag).replace(/^#+/, "").replace(RIOT_KEY_SPACING_PATTERN, "");
  return normalizedName && normalizedTag ? `${normalizedName}#${normalizedTag}` : "";
}

function normalizeDiscoveryPlayers(input) {
  const rows = Array.isArray(input) ? input : input?.players;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new TypeError("The discovery player file must contain a non-empty array or a { players: [] } object.");
  }

  const seen = new Set();
  const players = [];
  for (const row of rows) {
    const source = typeof row === "string" ? { riotId: row } : row;
    if (!source || typeof source !== "object") continue;
    const parsed = splitRiotId(source.riotId || "");
    const riotName = clean(source.riotName) || parsed.riotName;
    const riotTag = clean(source.riotTag).replace(/^#+/, "") || parsed.riotTag;
    const key = riotIdKey(riotName, riotTag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    players.push({
      displayName: clean(source.displayName) || `${riotName}#${riotTag}`,
      riotName,
      riotTag,
      openId: clean(source.openId),
      chinaServerId: Number(source.chinaServerId || source.areaId || 1) || 1,
    });
  }

  if (players.length === 0) {
    throw new TypeError("No valid full Riot IDs (Name#Tag) were found in the discovery player file.");
  }
  return players;
}

function parseLzyumiGameTime(game, referenceDate) {
  const raw = `${game?.titleTime || ""} ${game?.title || ""}`;
  const match = raw.match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;

  const reference = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const referenceChina = new Date(reference.getTime() + 8 * 60 * 60 * 1000);
  const candidate = new Date(Date.UTC(
    referenceChina.getUTCFullYear(),
    Number(match[1]) - 1,
    Number(match[2]),
    Number(match[3]) - 8,
    Number(match[4]),
    Number(match[5] || 0),
  ));
  if (!Number.isFinite(candidate.getTime())) return null;

  if (candidate.getTime() - reference.getTime() > 180 * 24 * 60 * 60 * 1000) {
    candidate.setUTCFullYear(candidate.getUTCFullYear() - 1);
  }
  return candidate;
}

// The finder searches a few China calendar days around a requested date.
// The backfill parser above uses a different, historical reference point.
function finderTime(game, days) {
  const raw = `${game?.titleTime ?? ""} ${game?.title ?? ""}`;
  const times = Array.from(raw.matchAll(/(?:^|[^\d-])(?:(\d{4})-)?(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])/g));
  const match = times.find(time => time[1]) ?? times[0];
  if (!match) return null;
  const [, year, month, day, hour, minute, second = "00"] = match;
  const date = days.get(`${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
  if (!date || (year && year !== date.slice(0, 4)) || +hour > 23 || +minute > 59 || +second > 59) return null;
  return Date.parse(`${date}T${hour.padStart(2, "0")}:${minute}:${second}+08:00`);
}

function selectGameFinderCandidates(games, targetDate, dayWindow, limit = 12) {
  // Enumerate calendar labels in UTC to avoid host timezone/DST changes.
  // Only actual days in the bounded window can supply a missing year.
  const anchor = new Date(`${targetDate}T00:00:00Z`);
  if (![0, 1, 3].includes(dayWindow) || !Number.isFinite(anchor.getTime()) ||
      anchor.toISOString().slice(0, 10) !== targetDate) return [];
  const days = new Map();
  for (let offset = -dayWindow; offset <= dayWindow; offset++) {
    const date = new Date(anchor.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
    days.set(date.slice(5), date);
  }
  return games
    .map((game) => ({ game, playedAt: finderTime(game, days) }))
    .filter(({ playedAt }) => Number.isFinite(playedAt))
    .sort((left, right) => {
      const customDifference = Number(customGameEvidence(right.game, null).isCustomCandidate)
        - Number(customGameEvidence(left.game, null).isCustomCandidate);
      return customDifference || right.playedAt - left.playedAt;
    })
    .slice(0, Math.max(1, Math.min(12, limit)))
    .map(({ game }) => game);
}

function detailPlayerKeys(player) {
  return [player?.nickNameStr, player?.nickName]
    .map(splitRiotId)
    .map((parts) => riotIdKey(parts.riotName, parts.riotTag))
    .filter(Boolean);
}

function detailPlayerKey(player) {
  const riotKey = detailPlayerKeys(player)[0];
  const openId = clean(player?.openIdNow || player?.openId);
  return riotKey ? `riot:${riotKey}` : openId ? `open:${openId}` : "";
}

function mergeDetailVariants(variants) {
  const successful = variants.filter((detail) =>
    String(detail?.code) === "1" && Array.isArray(detail?.data?.wgBattleDetailInfo),
  );
  if (successful.length === 0) {
    return { detail: null, participantCount: 0, variantCounts: [] };
  }
  const players = new Map();
  for (const detail of successful) {
    for (const player of detail.data.wgBattleDetailInfo) {
      const key = detailPlayerKey(player);
      if (!key) throw new TypeError("Every recovery detail participant must expose a full Riot ID or openId.");
      const existing = players.get(key);
      if (existing) {
        const stableFields = ["teamId", "win", "scoreInfo", "openIdNow"];
        const conflicts = stableFields.some((field) =>
          clean(existing[field]) && clean(player?.[field]) && clean(existing[field]) !== clean(player[field]),
        );
        if (conflicts) throw new TypeError("Recovery detail variants disagree for the same participant.");
      } else {
        players.set(key, player);
      }
    }
  }
  const first = successful[0];
  return {
    detail: {
      ...first,
      data: {
        ...first.data,
        wgBattleDetailInfo: [...players.values()],
      },
    },
    participantCount: players.size,
    variantCounts: successful.map((detail) => detail.data.wgBattleDetailInfo.length),
  };
}

function matchKnownPlayers(knownPlayers, detail) {
  const detailPlayers = Array.isArray(detail?.data?.wgBattleDetailInfo)
    ? detail.data.wgBattleDetailInfo
    : [];
  const detailKeys = new Set(detailPlayers.flatMap(detailPlayerKeys));
  const matched = knownPlayers.filter((player) => detailKeys.has(riotIdKey(player.riotName, player.riotTag)));
  return {
    count: matched.length,
    matched: matched.map((player) => player.displayName),
    participants: detailPlayers.map((player) => clean(player.nickNameStr || player.nickName)).filter(Boolean),
  };
}

function fieldValues(record, names) {
  if (!record || typeof record !== "object") return [];
  return names.map((name) => record[name]).filter((value) => value !== undefined && value !== null);
}

function customGameEvidence(game, detail) {
  const data = detail?.data || {};
  const typeValues = fieldValues(data, ["gameType", "game_type", "queueType", "queue_type"])
    .map((value) => String(value));
  const modeValues = fieldValues(data, ["gameMode", "game_mode"])
    .map((value) => String(value));
  const mapValues = fieldValues(data, ["mapId", "map_id", "mapIdNow"])
    .map((value) => String(value));
  const completionValues = fieldValues(data, ["endOfGameResult", "end_of_game_result"])
    .map((value) => String(value));
  const title = clean(game?.title);

  const explicitCustom = typeValues.some((value) => normalize(value).includes("custom"));
  const explicitNonCustom = typeValues.length > 0 && !explicitCustom;
  const lzyumiLabel = title.includes(LZYUMI_INHOUSE_LABEL);
  return {
    explicitCustom,
    explicitNonCustom,
    lzyumiLabel,
    // Trust the structured game type when Lzyumi exposes it. The localized
    // title label is only a fallback for older/incomplete history responses.
    isCustomCandidate: explicitCustom || (!explicitNonCustom && lzyumiLabel),
    gameType: typeValues.join(" | ") || null,
    gameMode: modeValues.join(" | ") || null,
    mapId: mapValues.join(" | ") || null,
    endOfGameResult: completionValues.join(" | ") || null,
  };
}

function gameDurationSeconds(game) {
  const title = clean(game?.title);
  const match = title.match(/\u7528\u65f6(\d+)\u5206(?:(\d+)\u79d2)?/u);
  if (!match) return null;
  return (Number(match[1]) * 60) + Number(match[2] || 0);
}

function findExcludedGame(game, gameTime, excludedGames = []) {
  const gameId = clean(game?.gameId);
  const durationSeconds = gameDurationSeconds(game);

  return excludedGames.find((excluded) => {
    if (!excluded || typeof excluded !== "object") return false;
    if (clean(excluded.providerGameId) && clean(excluded.providerGameId) === gameId) return true;

    const playedAt = new Date(excluded.playedAt);
    if (!gameTime || !Number.isFinite(playedAt.getTime())) return false;
    const sameTime = Math.abs(gameTime.getTime() - playedAt.getTime()) <= 2_000;
    const expectedDuration = Number(excluded.durationSeconds);
    const sameDuration = Number.isFinite(expectedDuration) && durationSeconds === expectedDuration;
    return sameTime && sameDuration;
  }) || null;
}

function classifyCandidate({
  game,
  detail,
  knownPlayers,
  since,
  until,
  knownGameIds = new Set(),
  excludedGames = [],
}) {
  const gameId = clean(game?.gameId);
  const gameTime = parseLzyumiGameTime(game, since);
  const roster = matchKnownPlayers(knownPlayers, detail);
  const evidence = customGameEvidence(game, detail);
  const rosterShape = classifyLzyumiDetailRoster(detail);
  const inDateRange = Boolean(gameTime && gameTime >= since && gameTime <= until);
  const explicitlyKnown = knownGameIds.has(gameId);
  const excludedGame = findExcludedGame(game, gameTime, excludedGames);

  let reviewStatus = "EXCLUDE";
  const reasons = [];
  if (!gameTime) reasons.push("provider time could not be parsed");
  if (gameTime && !inDateRange) reasons.push("outside requested date range");
  if (!evidence.isCustomCandidate) reasons.push("custom-game marker not exposed by provider");
  if (roster.count < 8) reasons.push(`only ${roster.count}/10 participants are on the supplied ECL list`);
  if (rosterShape.kind === "complete-non-5v5") {
    reasons.push(`complete ${rosterShape.rosterShape} custom game; ranked ECL inhouses require 5v5`);
  } else if (rosterShape.kind === "incomplete") {
    reasons.push(`provider detail is incomplete or inconsistent (${rosterShape.reason})`);
  }

  if (excludedGame) {
    reviewStatus = "EXCLUDE_TOURNAMENT";
    reasons.push(excludedGame.reason || `${excludedGame.competition || "Tournament"} match`);
  } else if (rosterShape.kind === "complete-non-5v5") {
    reviewStatus = "EXCLUDE_NON_5V5";
  } else if (inDateRange && roster.count >= 10 && evidence.isCustomCandidate
      && rosterShape.kind === "standard-5v5") {
    reviewStatus = "HIGH_CONFIDENCE";
  } else if (inDateRange && (roster.count >= 8 || explicitlyKnown)) {
    reviewStatus = "REVIEW";
  }

  return {
    gameId,
    gameTime: gameTime?.toISOString() || null,
    title: clean(game?.title) || null,
    titleTime: clean(game?.titleTime) || null,
    knownGameId: explicitlyKnown,
    excludedCompetition: excludedGame?.competition || null,
    excludedMatchCode: excludedGame?.matchCode || null,
    reviewStatus,
    reasons,
    rosterMatchCount: roster.count,
    rosterShape: rosterShape.rosterShape,
    matchedPlayers: roster.matched,
    participants: roster.participants,
    ...evidence,
    raw: { game, detail },
  };
}

function csvCell(value) {
  const text = Array.isArray(value) ? value.join(" | ") : value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function candidatesCsv(candidates) {
  const headings = [
    "gameId", "gameTime", "reviewStatus", "knownGameId", "rosterMatchCount", "rosterShape",
    "gameType", "gameMode", "mapId", "endOfGameResult", "title", "participants", "reasons",
  ];
  const rows = candidates.map((candidate) => headings.map((heading) => csvCell(candidate[heading])).join(","));
  return `${headings.join(",")}\n${rows.join("\n")}\n`;
}

module.exports = {
  candidatesCsv,
  classifyCandidate,
  customGameEvidence,
  findExcludedGame,
  gameDurationSeconds,
  matchKnownPlayers,
  mergeDetailVariants,
  normalizeDiscoveryPlayers,
  parseLzyumiGameTime,
  riotIdKey,
  selectGameFinderCandidates,
  splitRiotId,
};

