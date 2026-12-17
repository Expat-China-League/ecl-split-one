// Disposable fixture adapter only. It does not claim a job, confirm a
// result, connect to a database or issue any write or notification.
import type { claimNextInhouseReportJob, ReportJobRawMatchData } from "../../lib/inhouse-report-jobs";
import type { LzyumiDetailResponse } from "../../lib/lzyumi";
import { formatRiotId } from "../../lib/riot-id";
import { findInhouseDetailPlayer } from "../../lib/inhouse-roster-identity";
import { check, china, identity, instant, openCustomSample, text, unique, type CustomSample, type Score } from "./custom-facts";

type Fixture = CustomSample & {
  job: NonNullable<Awaited<ReturnType<typeof claimNextInhouseReportJob>>>;
  seasonStartedAt: Date | null;
  gameBindings: { chinaServerId: number; id: string; gameId: string }[];
};

// Keep the original case and padding. Canonical base64 for a 16-byte key
// has two padding characters and four unused bits in its last symbol.
function validGameKey(value: string) {
  return text(value) && (/^[1-9]\d*$/.test(value) || /^[A-Za-z0-9+/]{21}[AQgw]==$/.test(value));
}

function reportedKey(value: string) {
  const key = value.trim();
  return /^\d+$/.test(key) ? key.replace(/^0+(?=\d)/, "") : key;
}

function roster(input: Fixture) {
  const {job, playerBindings} = input;
  const {players} = job.session;
  const reporter = job.reporter;
  check(job.action === "DISCOVER" && job.session.id === job.sessionId && text(job.sessionId) &&
    reporter && text(job.requestedByKookId) && reporter.kookId === job.requestedByKookId, "reporter");
  check(players.length === 10 && players.filter(p => p.side === "BLUE").length === 5 &&
    players.filter(p => p.side === "RED").length === 5 && unique(players.map(p => p.kookUserId)) &&
    unique(players.map(p => p.openId)) && unique(players.map(identity)), "roster");
  const rows = players.map(player => {
    check(text(player.kookUserId) && player.chinaServerId === reporter.chinaServerId, "identity");
    const matches = playerBindings.filter(binding =>
      binding.chinaServerId === player.chinaServerId && binding.openId === player.openId);
    check(matches.length === 1 && identity(matches[0]) === identity(player), "binding");
    return { player, binding: matches[0] };
  });
  const owner = rows.find(r => r.player.kookUserId === job.requestedByKookId)?.binding;
  check(owner && reporter.openId === owner.openId && identity(reporter) === identity(owner), "reporter");
  return { rows, owner };
}

function board(scores: Score[], rows: ReturnType<typeof roster>["rows"], gameId: string) {
  const teamDetails = [100, 200].map(team => {
    const members = scores.filter(s => s.team === team);
    const sum = (key: "kills" | "deaths" | "assists" | "gold") => {
      const total = members.reduce((n, p) => n + p[key], 0);
      check(total <= 2_147_483_647);
      return total;
    };
    return { teamId: String(team), win: members[0].won ? "Win" : "Fail", totalKills: sum("kills"),
      totalDeaths: sum("deaths"), totalAssists: sum("assists"), totalGoldEarned: sum("gold") };
  });
  const wgBattleDetailInfo = scores.map(s => {
    const row = rows.find(r => r.binding.playerId === s.playerId);
    check(row && (row.player.side === "BLUE" ? 100 : 200) === s.team, "roster");
    const p = row.binding;
    return { nickNameStr: formatRiotId(p.riotName, p.riotTag)!, openIdNow: p.openId, translateAreaId: p.chinaServerId,
      teamId: String(s.team), win: s.won ? "Win" : "Fail", wasMvp: s.mvp ? "1" : "0", wasSvp: s.svp ? "1" : "0",
      detailChampionId: s.champion, scoreInfo: [s.kills, s.deaths, s.assists].join("/"),
      // The scoreboard interprets top-level fields as rounded thousands.
      echartsMap: { goldEarned: s.gold, totalDamageDealt: s.damage } };
  });
  check(rows.every(r => findInhouseDetailPlayer(r.player, wgBattleDetailInfo)), "roster");
  return { code: 1, data: { gameId, gameType: "CUSTOM_GAME", wgBattleDetailInfo, teamDetails } } satisfies LzyumiDetailResponse;
}

export async function prepareCustomReport(fixture: Fixture) {
  const {input, read} = openCustomSample(fixture);
  const {job, gameBindings, seasonStartedAt} = input;
  const {owner, rows} = roster(input);
  const session = instant(job.session.createdAt), now = Date.now();
  check(session <= now && now - session <= 48 * 3_600_000 &&
    (seasonStartedAt === null || (seasonStartedAt instanceof Date && session >= +seasonStartedAt)), "session_time");
  const {games, details} = await read(owner);
  const candidates = games.filter(g => {
    const start = instant(g.startedAt);
    return start >= session - 600_000 && start <= session + 6 * 3_600_000 &&
      (seasonStartedAt === null || start >= +seasonStartedAt);
  });
  check(candidates.length > 0, "no_match");
  check(candidates.length === 1, "ambiguous");
  const card = candidates[0];
  // Use the same locally approved key as earlier reports. A new UUID
  // must never become an alternate key for the same game.
  const links = gameBindings.filter(b => b.id === card.id);
  check(links.length === 1 && links[0].chinaServerId === owner.chinaServerId &&
    gameBindings.every(b => validGameKey(b.gameId)) &&
    gameBindings.filter(b => b.gameId === links[0].gameId).length === 1, "binding");
  const gameId = links[0].gameId;
  check(!job.reportedGameIds.some(id => reportedKey(id) === gameId), "already_reported");
  const started = china(instant(card.startedAt));
  // The existing report parser takes its year from the ready session.
  check(started.slice(0, 4) === china(session).slice(0, 4), "session_time");
  return {
    gameId, game: { gameId, titleTime: started.slice(5, 19).replace("T", " ") },
    profile: { code: 1, battleInfo: { openId: owner.openId, areaId: owner.chinaServerId,
      nameInfoNew: formatRiotId(owner.riotName, owner.riotTag)! } },
    detail: board(await details(card), rows, gameId),
  } satisfies ReportJobRawMatchData;
}
