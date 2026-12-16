"use strict";

const { createHmac } = require("node:crypto");
const { GameFinderBrokerError } = require("./game-finder-broker.cjs");
const {
  createDeepwardRequestGate, deepwardAuthorization, matchesHistorySubject, providerAnnotations,
} = require("./deepward-ranked-bridge.cjs");
const { classifyLzyumiDetailRoster } = require("./lzyumi-detail-roster.cjs");

const areas = new Set([1, 31]);
const GENERAL = 0;
const rankedQueues = new Set([420, 440]);
const visibilityFields = ["visibility", "historyVisibility"];
const privateFields = ["hidden", "private", "isPrivate", "isHidden", "historyHidden"];
const activePrivateFlags = [true, 1, "1", "true"];
const itemFields = Array.from({ length: 7 }, (_, index) => "zhuangbei" + (index + 1));
const nativeResponse = Symbol("native ranked detail response");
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
  if (!riotIdKey(riotId) || !openId || !gameId || !areas.has(body?.areaId) ||
      (body?.queueId !== GENERAL && !rankedQueues.has(body?.queueId)) ||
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

function sameMode(data, query, native, proof) {
  if (data.gameType !== "MATCHED_GAME") return false;
  const queues = [data.queueId, data.queue_id].filter((value) => value != null).map((value) => numeric(value));
  if (queues.some((id) => id === null || id !== queues[0])) return false;
  if (query.queueId === GENERAL) {
    // A general-only card can declare a provider queue. Require that same queue in the detail if present.
    if (!proof || (proof.mode && data.gameMode !== proof.mode) ||
        (rankedQueues.has(proof.providerQueue) && data.gameMode !== "CLASSIC")) return false;
    if (!queues.length) return native;
    return proof.providerQueue != null ? proof.providerQueue === queues[0] : !rankedQueues.has(queues[0]);
  }
  return (data.gameMode === "CLASSIC" || (!native && data.gameMode == null)) &&
    (native || queues.length > 0) && queues.every((value) => value === query.queueId);
}

function sameArea(subject, query, data, allowGameArea) {
  const declaredAreas = [subject?.translateAreaId, subject?.areaId, subject?.area].filter((value) => value != null);
  if (!declaredAreas.length && allowGameArea) declaredAreas.push(...[data.areaId, data.area].filter((value) => value != null));
  return declaredAreas.length > 0 && declaredAreas.every((value) => numeric(value) === query.areaId);
}

function sameSubject(subject, query, data, profile = false) {
  const name = profile ? subject?.nameInfoNew : subject?.nickNameStr || subject?.nickName;
  const id = profile ? subject?.openId : subject?.openIdNow;
  return identifier(id) === query.openId && riotIdKey(name) === riotIdKey(query.riotId) &&
    sameArea(subject, query, data, !profile);
}

function rosterSubject(players, query, data, native, proof) {
  const targets = players.filter((player) => identifier(player?.openIdNow) === query.openId);
  if (targets.length) return targets.length === 1 && sameSubject(targets[0], query, data) ? targets[0] : null;

  // Native general rosters can include one longer ID for a different participant.
  // The shape only selects the format. The bound URL, verified card and full
  // team checks still have to agree before emitting either a preview or a roster.
  if (!native || !proof || query.queueId !== GENERAL || query.openId.length !== 56 ||
      players.length !== 10) return null;
  const lengths = players.map((p) => clean(p?.openIdNow).length);
  if (lengths.some((size) => size !== 44 && size !== 64) ||
      lengths.filter((size) => size === 64).length > 1) return null;
  const key = riotIdKey(query.riotId);
  if (!key || /[*＊…]/u.test(key)) return null;
  const matches = players.filter((p) => [p.nickNameStr, p.nickName].some((name) => riotIdKey(name) === key));
  if (matches.length !== 1) return null;
  const [subject] = matches;
  if (clean(subject.openIdNow).length !== 44 ||
      (subject.identityVisibility != null && clean(subject.identityVisibility).toLowerCase() !== "public") ||
      riotIdKey(subject.nickNameStr || subject.nickName) !== key ||
      !sameArea(subject, query, data, false)) return null;
  return subject;
}

function sameScore(left, right) {
  return left.kills !== null && left.deaths !== null && left.assists !== null &&
    left.kills === right.kills && left.deaths === right.deaths && left.assists === right.assists;
}

function historyOutcome(game) {
  const flag = numeric(game.isWin);
  const fromFlag = flag === 2 ? "loss" : detailOutcome(game.isWin);
  const fromResult = detailOutcome(game.win);
  return fromFlag && fromResult && fromFlag !== fromResult ? null : fromFlag || fromResult;
}

function detailOutcome(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : String(value);
  if (["win", "victory", "1", "true", "胜", "胜利"].includes(normalized)) return "win";
  if (["fail", "loss", "lose", "defeat", "0", "false", "负", "失败"].includes(normalized)) return "loss";
  return null;
}

function verifiedEnvelope(envelope, query) {
  return String(envelope?.code) === "1" && sameSubject(envelope.battleInfo, query, {}, true);
}

// Native cards often provide a China-local month, day and minute without a year.
// Compare the supplied fields only. Never infer a calendar year from the fetch time.
function cardMinute(value) {
  const fields = clean(value).match(/(?:^|[^\d-])(\d{1,2})-(\d{1,2})[ T]([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?![\d:])/);
  if (!fields) return null;
  const [, month, day, hour, minute] = fields;
  const date = new Date(Date.UTC(2000, Number(month) - 1, Number(day)));
  if (date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)) return null;
  return [month, day, hour, minute].map((v) => v.padStart(2, "0")).join("");
}

// If one ranked list is absent, a perfect mirror of the general list is still
// ambiguous. One overlapping ID is common in short, valid ranked histories.
function mirrorsGeneral(byId) {
  if (byId.size < 2) return false;
  const ranked = new Set();
  for (const entries of byId.values()) {
    const scopes = new Set(entries.map(({ scope }) => scope));
    if (!scopes.delete(GENERAL) || !scopes.size) return false;
    for (const scope of scopes) ranked.add(scope);
  }
  return ranked.size === 1;
}

// The provider can repeat a general list in both filters, including repeated rows
// within one filter. An identical card is one proof. Conflicting cards prove nothing.
function matchProof(entries, mirrored) {
  const scopes = new Set(entries.map(({ scope }) => scope));
  const inGeneral = scopes.delete(GENERAL);
  const declarations = new Set();
  const proof = { duration: null, playedAt: null };
  for (const { row } of entries) {
    if (row.gameType != null && row.gameType !== "MATCHED_GAME") return null;
    for (const value of [row.queueId, row.queue_id]) {
      if (value == null) continue;
      const id = numeric(value);
      if (id === null) return null;
      declarations.add(id);
    }
    const kda = score(row.scoreInfo);
    if (kda.kills !== null) {
      if (proof.kda && !sameScore(kda, proof.kda)) return null;
      proof.kda = kda;
    }
    proof.role ||= clean(row.position, 32);
    const card = {
      champion: numeric(row.championId), outcome: historyOutcome(row), mode: clean(row.gameMode, 64),
      duration: numeric(row.gameTime), playedAt: time(row.gameCreation), localMinute: cardMinute(row.titleTime),
    };
    if (!card.outcome && row.isWin != null && row.win != null) return null;
    for (const [field, value] of Object.entries(card)) {
      if (value == null || value === "") continue;
      if (proof[field] != null && proof[field] !== value) return null;
      proof[field] = value;
    }
  }
  if (!proof.champion || !proof.outcome || !proof.kda || Object.values(proof.kda).includes(null) || declarations.size > 1) return null;
  const [providerQueue] = declarations;
  const nonClassic = proof.mode && proof.mode !== "CLASSIC";
  let queueId = GENERAL;
  if (rankedQueues.has(providerQueue)) {
    if (nonClassic || (!scopes.has(providerQueue) && !inGeneral)) return null;
    if (scopes.has(providerQueue)) queueId = providerQueue;
  } else if (providerQueue == null && scopes.size === 1 && !nonClassic && !mirrored) {
    queueId = [...scopes][0];
  }
  return { ...proof, providerQueue, queueId };
}

function createDeepwardRankedMatchProofs({ now = Date.now, ttlMs = 5 * 60_000, capacity = 256 } = {}) {
  const proofs = new Map();
  const keyOf = ({ riotId, areaId }) => `${areaId}\0${riotIdKey(riotId)}`;
  return {
    remember(query, result) {
      const key = keyOf(query);
      const subject = { ...query, openId: identifier(result?.profile?.battleInfo?.openId) };
      const matches = new Map();
      if (subject.openId && verifiedEnvelope(result?.profile, subject)) {
        const byId = new Map();
        for (const [history, scope] of [[result.profile, GENERAL], [result.histories?.SOLO_DUO, 420], [result.histories?.FLEX, 440]]) {
          if (!verifiedEnvelope(history, subject) || !Array.isArray(history.data)) continue;
          for (const row of history.data.slice(0, 20)) {
            if (!record(row) || !matchesHistorySubject(row, subject.openId, subject.areaId)) continue;
            const gameId = identifier(row.gameId);
            if (!gameId) continue;
            if (!byId.has(gameId)) byId.set(gameId, []);
            byId.get(gameId).push({ row, scope });
          }
        }
        const mirrored = mirrorsGeneral(byId);
        for (const [id, entries] of byId) {
          const proof = matchProof(entries, mirrored);
          if (proof) matches.set(id, proof);
        }
      }
      proofs.delete(key);
      if (proofs.size >= capacity) proofs.delete(proofs.keys().next().value);
      proofs.set(key, { openId: subject.openId, matches, expiresAt: now() + ttlMs });
    },
    get(query) {
      const key = keyOf(query);
      const snapshot = proofs.get(key);
      if (!snapshot) return undefined;
      if (now() >= snapshot.expiresAt) {
        proofs.delete(key);
        return undefined;
      }
      const proof = snapshot.openId === query.openId ? snapshot.matches.get(query.gameId) : null;
      return proof?.queueId === query.queueId ? proof : null;
    },
  };
}

function matchesNativeDetailUrl(responseUrl, expectedUrl, { gameId, openId, areaId }) {
  try {
    const actual = new URL(responseUrl);
    const expected = new URL(expectedUrl);
    if (actual.protocol !== "https:" || actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
        actual.username || actual.password || actual.hash) return false;
    return Object.entries({ gameId, openId, areaId: String(areaId) }).every(([name, value]) => {
      const values = actual.searchParams.getAll(name);
      return values.length === 1 && values[0] === value;
    });
  } catch {
    return false;
  }
}

function bindNativeDetailResponse(raw, responseUrl, expectedUrl, query) {
  if (!matchesNativeDetailUrl(responseUrl, expectedUrl, query)) return null;
  const { gameId, openId, areaId } = query;
  return { [nativeResponse]: { gameId, openId, areaId }, raw };
}

function verifyRosterAgainstHistory(data, players, subject, proof) {
  if (!proof || players.length !== 10 || !Array.isArray(data.teamDetails) || data.teamDetails.length !== 2) return null;
  if (numeric(subject.detailChampionId) !== proof.champion || !sameScore(score(subject.scoreInfo), proof.kda)) return null;
  const teams = data.teamDetails.map((team) => ({ ...team, teamId: numeric(team?.teamId), win: detailOutcome(team?.win) }));
  const outcomes = new Map(teams.map(({ teamId, win }) => [teamId, win]));
  if (outcomes.size !== 2 || !outcomes.get(100) || !outcomes.get(200) || outcomes.get(100) === outcomes.get(200) ||
      outcomes.get(numeric(subject.teamId)) !== proof.outcome) return null;
  const normalized = [];
  for (const [index, player] of players.entries()) {
    const win = outcomes.get(numeric(player?.teamId));
    const statedWin = detailOutcome(player?.win);
    if (!win || !identifier(player?.openIdNow) || (statedWin && win !== statedWin)) return null;
    normalized.push({ ...player, win, nickNameStr: `ranked participant#${index}` });
  }
  const roster = classifyLzyumiDetailRoster({ data: { ...data, teamDetails: teams, wgBattleDetailInfo: normalized } });
  return roster.kind === "standard-5v5" ? { teams, outcomes } : null;
}

function rosterName(player, subject, query) {
  if (player === subject) return clean(player.nickNameStr || player.nickName, 160);
  if (explicitlyPrivate(player)) return "";
  if (player.identityVisibility != null && clean(player.identityVisibility).toLowerCase() !== "public") return "";
  const areas = [player.translateAreaId, player.areaId, player.area];
  if (areas.some((area) => area != null && numeric(area) !== query.areaId)) return "";
  const name = clean(player.nickNameStr || player.nickName, 160);
  return riotIdKey(name) && !/\s#|[*＊…]/u.test(name) ? name : "";
}

function projectParticipant(player, subject, query, foreignId, name, win = player.win) {
  const searched = player === subject;
  const annotations = providerAnnotations(player);
  if (!name) delete annotations.identityVisibility;
  return {
    openIdNow: searched ? query.openId : foreignId(query.gameId, identifier(player.openIdNow)),
    ...(name ? { nickNameStr: name } : {}),
    ...annotations,
    ...(searched ? { translateAreaId: query.areaId } : {}),
    teamId: numeric(player.teamId),
    win,
    detailChampionId: numeric(player.detailChampionId),
    position: clean(player.position, 32) || null,
    scoreInfo: clean(player.scoreInfo, 64) || null,
    goldEarned: numeric(player.echartsMap?.goldEarned ?? player.goldEarned),
    totalDamageDealt: numeric(player.echartsMap?.totalDamageDealt ?? player.totalDamageDealt),
    ...itemStats(player),
  };
}

function projectRankedDetail(response, query, foreignId, proof) {
  const binding = response?.[nativeResponse];
  if (binding && (binding.gameId !== query.gameId || binding.openId !== query.openId || binding.areaId !== query.areaId)) return unavailable();
  const native = Boolean(binding);
  const raw = binding ? response.raw : response;
  const data = record(raw?.data);
  if (!data || String(raw.code) !== "1" || !sameMode(data, query, native, proof) ||
      [raw.areaId, raw.area, data.areaId, data.area].some((area) => area != null && numeric(area) !== query.areaId) ||
      ((!native || data.gameId != null) && identifier(data.gameId) !== query.gameId)) return unavailable();

  const players = Array.isArray(data.wgBattleDetailInfo) ? data.wgBattleDetailInfo : [];
  const subject = rosterSubject(players, query, data, native, proof);
  const profile = record(raw.battleInfo);
  if (profile && !sameSubject(profile, query, data, true)) return unavailable();
  if (!subject || (native && !proof)) return unavailable();
  const verified = proof ? verifyRosterAgainstHistory(data, players, subject, proof) : null;
  if (proof && !verified) return unavailable();
  if (!native && (classifyLzyumiDetailRoster(raw).kind !== "standard-5v5" ||
      !data.teamDetails.every((team) => [100, 200].includes(numeric(team.teamId))) ||
      players.some((player) => !clean(player.openIdNow)))) return unavailable();

  const playedAt = time(data.gameCreation ?? data.gameStartTime) ?? proof?.playedAt ?? null;
  const durationFromDetail = numeric(data.gameTime ?? data.duration ?? data.gameDuration);
  if (durationFromDetail !== null && proof?.duration != null && durationFromDetail !== proof.duration) return unavailable();
  const durationSeconds = durationFromDetail ?? proof?.duration ?? null;
  if (query.mode === "preview") {
    const recordedSlots = itemStats(subject);
    const items = Object.keys(recordedSlots).length ? itemFields.map((key) => recordedSlots[key] ?? 0) : [];
    const role = clean(subject.position, 32) || proof?.role || null;
    return { state: "ready", preview: { ...score(subject.scoreInfo), items, role, durationSeconds, playedAt } };
  }

  // An ambiguous display name must not invalidate the other slots or override the verified subject.
  const names = players.map((player) => rosterName(player, subject, query));
  const keys = names.map(riotIdKey);
  const roster = players.map((player, index) => {
    const unique = keys.indexOf(keys[index]) === keys.lastIndexOf(keys[index]);
    const name = player === subject || unique ? names[index] : "";
    return projectParticipant(player, subject, query, foreignId, name, verified?.outcomes.get(numeric(player.teamId)));
  });
  return {
    state: "ready",
    detail: {
      code: 1,
      ...providerAnnotations(raw),
      data: {
        ...providerAnnotations(data),
        gameId: query.gameId,
        queueId: query.queueId,
        gameType: "MATCHED_GAME",
        ...(clean(data.gameMode, 64) ? { gameMode: clean(data.gameMode, 64) } : {}),
        gameCreation: playedAt,
        gameTime: durationSeconds,
        teamDetails: (verified?.teams ?? data.teamDetails).map((team) => ({ teamId: numeric(team.teamId), win: team.win })),
        wgBattleDetailInfo: roster,
      },
    },
  };
}

function createDeepwardRankedDetail({ secret, lookupDetail, matchProofs, lookupHistory, run = createDeepwardRequestGate() }) {
  if (!secret || typeof lookupDetail !== "function") throw new TypeError("Deepward ranked detail requires a secret and provider adapter.");
  const requireAuthorization = deepwardAuthorization(secret);
  const foreignId = (gameId, openId) => "participant-" + createHmac("sha256", secret).update(gameId).update("\0").update(openId).digest("hex");
  return async function searchDeepwardDetail({ authorization, readBody }) {
    requireAuthorization(authorization);
    const query = input(await readBody());
    return run("detail", async () => {
      try {
        const deadline = performance.now() + 45_000;
        let proof = matchProofs?.get(query);
        if (proof === undefined && lookupHistory) {
          const result = await lookupHistory(query, { deadline });
          matchProofs.remember(query, result);
          proof = matchProofs.get(query);
        }
        if ((matchProofs || query.queueId === GENERAL) && !proof) return unavailable();
        return projectRankedDetail(await lookupDetail(query, { deadline }), query, foreignId, proof);
      } catch (error) {
        if (error instanceof GameFinderBrokerError) throw error;
        throw new GameFinderBrokerError("The ranked match is temporarily unavailable.", { status: 502, code: "provider_unavailable" });
      }
    });
  };
}

module.exports = { bindNativeDetailResponse, createDeepwardRankedDetail, createDeepwardRankedMatchProofs, explicitlyPrivate, matchesNativeDetailUrl };
