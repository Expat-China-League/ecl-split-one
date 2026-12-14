"use strict";

const { createHmac } = require("node:crypto");
const { GameFinderBrokerError } = require("./game-finder-broker.cjs");
const { createDeepwardRequestGate, deepwardAuthorization } = require("./deepward-ranked-bridge.cjs");
const { classifyLzyumiDetailRoster } = require("./lzyumi-detail-roster.cjs");

const areas = new Set([1, 31]);
const queues = new Set([420, 440]);
const visibilityFields = ["visibility", "historyVisibility"];
const privateFields = ["hidden", "private", "isPrivate", "isHidden", "historyHidden"];
const emptyPrivateFlags = [false, 0, "0", "false"];
const activePrivateFlags = [true, 1, "1", "true"];
const itemFields = Array.from({ length: 7 }, (_, index) => "zhuangbei" + (index + 1));
const publicLabel = "公开";
const unavailable = () => ({ state: "unavailable" });

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function clean(value, max = 256) {
  if (typeof value !== "string" || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) return "";
  return value.trim();
}

function identifier(value) {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : clean(value);
}

function riotIdKey(value) {
  const name = clean(value, 160);
  return /^[^#]+#[^#\s]+$/u.test(name) && name.split("#", 1)[0].trim() ? name.normalize("NFC").toLowerCase() : "";
}

function input(body) {
  const riotId = clean(body?.riotId, 160);
  const openId = clean(body?.openId);
  const gameId = clean(body?.gameId);
  if (!riotIdKey(riotId) || !openId || !gameId || !areas.has(body?.areaId) || !queues.has(body?.queueId) ||
      (body?.mode !== "preview" && body?.mode !== "full")) {
    throw new GameFinderBrokerError("Invalid ranked match request.", { status: 400, code: "invalid_match" });
  }
  const { areaId, queueId, mode } = body;
  return { riotId, openId, gameId, areaId, queueId, mode };
}

function numeric(value, max = 2_147_483_647) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;
}

function time(value) {
  if (!(typeof value === "number" && Number.isSafeInteger(value) && value >= 1_000_000_000_000) &&
      !(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value))) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function itemStats(value) {
  return Object.fromEntries(itemFields.flatMap((key) => {
    const id = numeric(value[key], 999_999);
    return id === null ? [] : [[key, id]];
  }));
}

function score(value) {
  const parts = clean(value, 64).match(/^(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)$/);
  return { kills: numeric(parts?.[1]), deaths: numeric(parts?.[2]), assists: numeric(parts?.[3]) };
}

function explicitlyPrivate(value) {
  return visibilityFields.some((field) => ["private", "hidden"].includes(clean(value?.[field]).toLowerCase())) ||
    privateFields.some((field) => activePrivateFlags.includes(value?.[field])) ||
    ["不公开", "私密"].includes(value?.publicInfo);
}

function blocksDisclosure(value) {
  return visibilityFields.some((field) => value?.[field] != null && clean(value[field]).toLowerCase() !== "public") ||
    privateFields.some((field) => value?.[field] != null && !emptyPrivateFlags.includes(value[field])) ||
    (value?.publicInfo != null && value.publicInfo !== publicLabel);
}

function marksPublic(value) {
  return value?.publicInfo === publicLabel || visibilityFields.some((field) => clean(value?.[field]).toLowerCase() === "public");
}

function sameMode(data, query) {
  const declaredQueues = [data.queueId, data.queue_id].filter((value) => value != null);
  return data.gameType === "MATCHED_GAME" && (data.gameMode == null || data.gameMode === "CLASSIC") &&
    declaredQueues.length > 0 && declaredQueues.every((value) => numeric(value) === query.queueId);
}

function sameSubject(subject, query, data, profile = false) {
  const name = profile ? subject?.nameInfoNew : subject?.nickNameStr || subject?.nickName;
  const id = profile ? subject?.openId : subject?.openIdNow;
  const declaredAreas = [subject?.translateAreaId, subject?.areaId, subject?.area].filter((value) => value != null);
  if (!declaredAreas.length && !profile) declaredAreas.push(...[data.areaId, data.area].filter((value) => value != null));
  return identifier(id) === query.openId && riotIdKey(name) === riotIdKey(query.riotId) &&
    declaredAreas.length > 0 && declaredAreas.every((value) => numeric(value) === query.areaId);
}

function projectParticipant(player, subject, query, foreignId) {
  const searched = player === subject;
  const sameArea = player.translateAreaId ?? player.areaId ?? player.area;
  const name = clean(player.nickNameStr || player.nickName, 160);
  const publishName = searched || (clean(player.identityVisibility).toLowerCase() === "public" &&
    (sameArea == null || numeric(sameArea) === query.areaId) && riotIdKey(name));
  return {
    openIdNow: searched ? query.openId : foreignId(query.gameId, clean(player.openIdNow)),
    ...(publishName ? { nickNameStr: name } : {}),
    ...(!searched && publishName ? { identityVisibility: "public" } : {}),
    ...(searched ? { translateAreaId: query.areaId } : {}),
    teamId: numeric(player.teamId),
    win: player.win,
    detailChampionId: numeric(player.detailChampionId),
    position: clean(player.position, 32) || null,
    scoreInfo: clean(player.scoreInfo, 64) || null,
    goldEarned: numeric(player.echartsMap?.goldEarned ?? player.goldEarned),
    totalDamageDealt: numeric(player.echartsMap?.totalDamageDealt ?? player.totalDamageDealt),
    ...itemStats(player),
  };
}

function projectRankedDetail(raw, query, foreignId) {
  const data = record(raw?.data);
  if (!data || String(raw.code) !== "1" || identifier(data.gameId) !== query.gameId || !sameMode(data, query)) return unavailable();

  const players = Array.isArray(data.wgBattleDetailInfo) ? data.wgBattleDetailInfo : [];
  const targets = players.filter((player) => identifier(player?.openIdNow) === query.openId);
  const subject = targets.length === 1 && sameSubject(targets[0], query, data) ? targets[0] : null;
  const profile = record(raw.battleInfo);
  if (profile && !sameSubject(profile, query, data, true)) return unavailable();
  if ([raw, data, subject].some(explicitlyPrivate) && (subject || (!players.length && profile))) return { state: "withheld" };
  if (!subject || ![raw, data].some(marksPublic) || [raw, data, profile].some(blocksDisclosure) ||
      players.some(blocksDisclosure) || classifyLzyumiDetailRoster(raw).kind !== "standard-5v5") return unavailable();
  if (!data.teamDetails.every((team) => [100, 200].includes(numeric(team.teamId))) ||
      players.some((player) => !clean(player.openIdNow))) return unavailable();

  const playedAt = time(data.gameCreation ?? data.gameStartTime);
  const durationSeconds = numeric(data.gameTime ?? data.duration ?? data.gameDuration);
  if (query.mode === "preview") {
    const recordedSlots = itemStats(subject);
    const items = Object.keys(recordedSlots).length ? itemFields.map((key) => recordedSlots[key] ?? 0) : [];
    const role = clean(subject.position, 32) || null;
    return { state: "ready", preview: { ...score(subject.scoreInfo), items, role, durationSeconds, playedAt } };
  }

  return {
    state: "ready",
    detail: {
      code: 1,
      data: {
        visibility: "public",
        gameId: query.gameId,
        queueId: query.queueId,
        gameType: "MATCHED_GAME",
        ...(data.gameMode ? { gameMode: data.gameMode } : {}),
        gameCreation: playedAt,
        gameTime: durationSeconds,
        teamDetails: data.teamDetails.map((team) => ({ teamId: numeric(team.teamId), win: team.win })),
        wgBattleDetailInfo: players.map((player) => projectParticipant(player, subject, query, foreignId)),
      },
    },
  };
}

function createDeepwardRankedDetail({ secret, lookupDetail, run = createDeepwardRequestGate() }) {
  if (!secret || typeof lookupDetail !== "function") throw new TypeError("Deepward ranked detail requires a secret and provider adapter.");
  const requireAuthorization = deepwardAuthorization(secret);
  const foreignId = (gameId, openId) => "participant-" + createHmac("sha256", secret).update(gameId).update("\0").update(openId).digest("hex");
  return async function searchDeepwardDetail({ authorization, readBody }) {
    requireAuthorization(authorization);
    const query = input(await readBody());
    return run("detail", async () => {
      try {
        return projectRankedDetail(await lookupDetail(query), query, foreignId);
      } catch (error) {
        if (error instanceof GameFinderBrokerError) throw error;
        throw new GameFinderBrokerError("The ranked match is temporarily unavailable.", { status: 502, code: "provider_unavailable" });
      }
    });
  };
}

module.exports = { createDeepwardRankedDetail, explicitlyPrivate };
