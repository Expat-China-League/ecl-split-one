import { Prisma } from "@prisma/client";
import { readFile } from "fs/promises";
import { allowsCompatibilityRead } from "@/lib/verified-facts-policy";
import path from "path";
import { STARTING_ELO } from "@/lib/elo";
import { createPublicRiotIdResolver } from "@/lib/account-profile-dto";
import { getRankedSeason, rankedSeasonState } from "@/lib/ranked-season";
import { INHOUSE_MATCH_FILTER } from "@/lib/inhouse-filter";
import {
  enqueueInhouseReportJob,
  queueInhouseReportConfirmation,
} from "@/lib/inhouse-report-jobs";
import { REPORTABLE_INHOUSE_STATUSES } from "@/lib/inhouse-report-lifecycle";
import {
  getFrozenInhouseLeaderboardRows,
  type InhouseLeaderboardRow,
} from "@/lib/inhouse-leaderboard";
import { reportedLzyumiGameIds } from "@/lib/lzyumi-report-dedupe";
import { translateLzyumiTier } from "@/lib/hub-profile";
import { isValidatedLzyumiSnapshot } from "@/lib/lzyumi-snapshot";
import { findInhouseDetailPlayer } from "@/lib/inhouse-roster-identity";
import {
  fetchLzyumiMatchDetail,
  fetchLzyumiRecentGames,
  findPlayerInDetail,
  findPlayerInDetailByRiotId,
  getChinaServer,
  isResolvedRiotIdMatch,
  type LzyumiDetailResponse,
  type LzyumiLookupResponse,
  type LzyumiPlayerDetail,
  type LzyumiRecentMatch,
} from "@/lib/lzyumi";
import {
  RANKED_INHOUSE_CHANNEL_ID,
  normalizeInhouseMembers,
  type KookInhouseMember,
} from "@/lib/kook-inhouse";
import { prisma } from "@/lib/prisma";
import {
  formatRiotId,
  normalizeRiotPart,
  normalizeRiotTag,
} from "@/lib/riot-id";

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

const ACTIVE_REPORT_HOURS = 48;
const REPORT_CONFIRM_MINUTES = 20;
const REPORT_UNAVAILABLE = "Custom game reporting is temporarily unavailable. No report has been submitted.";
const REQUIRED_REPORT_MATCHES = Number(process.env.INHOUSE_REPORT_REQUIRED_MATCHES || 8);
const REPORT_CANDIDATE_LIMIT = Number(process.env.INHOUSE_REPORT_CANDIDATE_LIMIT || 24);
const REPORT_LZYUMI_ALL_COUNT = Number(process.env.INHOUSE_REPORT_LZYUMI_ALL_COUNT || 20);
const REPORT_GAME_EARLY_GRACE_MS = Number(process.env.INHOUSE_REPORT_EARLY_GRACE_MINUTES || 10) * 60 * 1000;
const REPORT_GAME_LATE_WINDOW_MS = Number(process.env.INHOUSE_REPORT_LATE_WINDOW_HOURS || 6) * 60 * 60 * 1000;
const LZYUMI_INHOUSE_LABEL = "\u65b0\u6a21\u5f0f";

let championNamesCache: Map<string, string> | null = null;

type PendingKookReport = {
  source: "kook-report-preview";
  pendingConfirmation: {
    reporterKookUserId: string;
    gameId: string;
    createdAt: string;
    rawMatchData: {
      profile: LzyumiLookupResponse;
      gameId: string;
      detail: LzyumiDetailResponse;
    };
  };
};

function normalizeReportSelector(value: unknown) {
  return clean(value)
    .toLowerCase()
    .replace(/^ih\s*#?\s*/, "")
    .replace(/^#/, "")
    .replace(/^0+(?=\d)/, "");
}

function reportSessionNumber(session: { gameLabel?: string | null }) {
  const label = clean(session.gameLabel);
  const match = label.match(/\b(?:ih|inhouse)\s*#?\s*0*(\d+)\b/i);
  return match?.[1] ?? "";
}

function reportSessionSelector(session: { gameLabel?: string | null }) {
  const number = reportSessionNumber(session);
  return number ? `!report ${number}` : "";
}

function formatReportSessionTime(date: Date) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(5, 16).replace("T", " ");
  }
}

function parseScore(value: unknown) {
  if (typeof value !== "string") return null;
  const match = value.match(/(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)/);
  return match ? `${match[1]}/${match[2]}/${match[3]}` : null;
}

function formatLzyumiResult(value: unknown) {
  const normalized = clean(value).toLowerCase();
  if (["1", "true", "win"].includes(normalized)) return "Win";
  if (["0", "false", "fail", "loss", "lose"].includes(normalized)) return "Loss";
  return "Unknown";
}

async function loadChampionNamesForKook() {
  if (championNamesCache) return championNamesCache;

  const file = await readFile(
    path.join(process.cwd(), "public", "lol", "champions", "champions.json"),
    "utf8",
  );
  const champions = JSON.parse(file.replace(/^\uFEFF/, "")) as Array<{
    id: number;
    name: string;
  }>;
  championNamesCache = new Map(champions.map((champion) => [String(champion.id), champion.name]));
  return championNamesCache;
}

function championName(championId: unknown, championNames: ReadonlyMap<string, string>) {
  const key = clean(String(championId ?? ""));
  if (!key) return "Champion unavailable";
  return championNames.get(key) ?? `Champion ${key}`;
}

function roleName(position: unknown) {
  const normalized = clean(position).toUpperCase().replace(/[\s-]+/g, "_");
  const labels: Record<string, string> = {
    TOP: "Top",
    TOP_LANE: "Top",
    JUNGLE: "Jungle",
    JGL: "Jungle",
    MID: "Mid",
    MIDDLE: "Mid",
    MID_LANE: "Mid",
    ADC: "ADC",
    BOT: "ADC",
    BOTTOM: "ADC",
    BOTTOM_LANE: "ADC",
    SUPPORT: "Support",
    SUP: "Support",
    UTILITY: "Support",
  };

  return labels[normalized] ?? "Role unavailable";
}

function formatGameTime(match: LzyumiRecentMatch) {
  if (match.titleTime) return match.titleTime;
  if (match.title?.includes("<br>")) return match.title.split("<br>").at(-1)?.trim() || "Unknown time";
  return match.title || "Unknown time";
}

function parseLzyumiGameTime(match: LzyumiRecentMatch, referenceDate: Date) {
  const raw = `${match.titleTime ?? ""} ${match.title ?? ""}`;
  const parsed = raw.match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!parsed) return null;

  const referenceChina = new Date(referenceDate.getTime() + 8 * 60 * 60 * 1000);
  const year = referenceChina.getUTCFullYear();
  const candidate = new Date(Date.UTC(
    year,
    Number(parsed[1]) - 1,
    Number(parsed[2]),
    Number(parsed[3]) - 8,
    Number(parsed[4]),
    Number(parsed[5] ?? 0),
  ));

  if (Number.isNaN(candidate.getTime())) return null;

  const monthDelta = candidate.getTime() - referenceDate.getTime();
  if (monthDelta > 180 * 24 * 60 * 60 * 1000) {
    candidate.setUTCFullYear(year - 1);
  }

  return candidate;
}

function reportCandidateSortValue(
  candidate: ReportMatchCandidate,
  sessionCreatedAt: Date,
) {
  return reportGameSortValue(candidate.recentMatch, sessionCreatedAt);
}

function reportGameSortValue(
  match: LzyumiRecentMatch,
  sessionCreatedAt: Date,
) {
  const gameTime = parseLzyumiGameTime(match, sessionCreatedAt);
  if (!gameTime) return Number.MAX_SAFE_INTEGER;

  const delta = gameTime.getTime() - sessionCreatedAt.getTime();
  const beforePenalty = delta < 0 ? 24 * 60 * 60 * 1000 : 0;
  return Math.abs(delta) + beforePenalty;
}

function isReportGameInTimeWindow(match: LzyumiRecentMatch, sessionCreatedAt: Date) {
  const gameTime = parseLzyumiGameTime(match, sessionCreatedAt);
  if (!gameTime) return true;

  const delta = gameTime.getTime() - sessionCreatedAt.getTime();
  return delta >= -REPORT_GAME_EARLY_GRACE_MS && delta <= REPORT_GAME_LATE_WINDOW_MS;
}

function formatReporterLine(
  player: LzyumiPlayerDetail | null,
  championNames: ReadonlyMap<string, string>,
) {
  if (!player) return "Player details unavailable.";

  const riotId = clean(player.nickNameStr || player.nickName) || "Unknown player";
  const kda = parseScore(player.scoreInfo) ?? "KDA unknown";
  const result = formatLzyumiResult(player.win);
  const champion = championName(player.detailChampionId, championNames);
  const role = roleName(player.position);

  return [
    `Player: ${riotId}`,
    `Result: ${result}`,
    `Champion: ${champion}`,
    `Role: ${role}`,
    `KDA: ${kda}`,
  ].join("\n");
}

type SessionReportPlayer = {
  displayName: string;
  kookUserId: string;
  riotName: string | null;
  riotTag: string | null;
  chinaServerId: number | null;
  openId: string | null;
};

async function loadSessionReportPlayers(
  session: Awaited<ReturnType<typeof findReportSessions>>[number],
): Promise<SessionReportPlayer[]> {
  const missingProfileIds = session.players
    .filter((player) => (!player.riotName || !player.riotTag) && player.profileId)
    .map((player) => player.profileId as string);
  const missingKookIds = session.players
    .filter((player) => (!player.riotName || !player.riotTag) && !player.profileId)
    .map((player) => player.kookUserId);

  const [profiles, kookProfiles] = await Promise.all([
    missingProfileIds.length > 0
      ? prisma.accountProfile.findMany({
          where: { id: { in: missingProfileIds } },
          select: { id: true, riotName: true, riotTag: true, chinaServerId: true, openId: true },
        })
      : Promise.resolve([]),
    missingKookIds.length > 0
      ? prisma.accountProfile.findMany({
          where: { kookId: { in: missingKookIds } },
          select: { kookId: true, riotName: true, riotTag: true, chinaServerId: true, openId: true },
        })
      : Promise.resolve([]),
  ]);

  const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
  const profileByKook = new Map(kookProfiles.map((profile) => [profile.kookId!, profile]));

  return session.players.map((sessionPlayer) => {
    const profile =
      (sessionPlayer.profileId ? profileById.get(sessionPlayer.profileId) : null) ??
      profileByKook.get(sessionPlayer.kookUserId) ??
      null;

    return {
      displayName: sessionPlayer.displayName,
      kookUserId: sessionPlayer.kookUserId,
      riotName: sessionPlayer.riotName || profile?.riotName || null,
      riotTag: normalizeRiotTag(sessionPlayer.riotTag || profile?.riotTag) || null,
      chinaServerId: profile?.chinaServerId ?? null,
      openId: profile?.openId ?? null,
    };
  });
}

function matchSessionPlayersToDetail(
  sessionPlayers: SessionReportPlayer[],
  detail: LzyumiDetailResponse,
) {
  const detailPlayers = detail.data?.wgBattleDetailInfo ?? [];

  const matched: string[] = [];
  const missing: string[] = [];

  for (const sessionPlayer of sessionPlayers) {
    const detailPlayer = findInhouseDetailPlayer(sessionPlayer, detailPlayers);

    if (detailPlayer) {
      matched.push(sessionPlayer.displayName);
    } else {
      missing.push(sessionPlayer.displayName);
    }
  }

  return { matched, missing };
}

type ReportMatchCandidate = {
  profile: LzyumiLookupResponse;
  recentMatch: LzyumiRecentMatch;
  detail: LzyumiDetailResponse;
  player: LzyumiPlayerDetail | null;
  rosterMatch: Awaited<ReturnType<typeof matchSessionPlayersToDetail>>;
};

async function findMatchingReportCandidate({
  session,
  profile,
  areaId,
}: {
  session: Awaited<ReturnType<typeof findReportSessions>>[number];
  profile: NonNullable<Awaited<ReturnType<typeof findVerifiedProfile>>>;
  areaId: number;
}): Promise<ReportMatchCandidate | null> {
  const sessionPlayers = await loadSessionReportPlayers(session);
  const reporterOpenId = clean(profile.openId);
  const orderedSearchPlayers = [
    ...sessionPlayers.filter((player) => player.kookUserId === profile.kookId),
    ...sessionPlayers.filter((player) => player.kookUserId !== profile.kookId),
  ];
  const recentGameById = new Map<
    string,
    { game: LzyumiRecentMatch; lookupProfile: LzyumiLookupResponse; openId: string; areaId: number }
  >();

  await Promise.all(
    orderedSearchPlayers.map(async (searchPlayer) => {
      const searchOpenId = clean(searchPlayer.openId);
      const searchAreaId = searchPlayer.chinaServerId ?? areaId;
      const searchRiotId =
        formatRiotId(searchPlayer.riotName ?? "", searchPlayer.riotTag) ??
        clean(searchPlayer.riotName);
      const lookupNames = Array.from(
        new Set([searchRiotId, clean(searchPlayer.riotName)].filter(Boolean)),
      );

      const attempts = searchOpenId
        ? [
            { riotName: searchRiotId, openId: searchOpenId },
            ...lookupNames.map((riotName) => ({ riotName, openId: "" })),
          ]
        : lookupNames.map((riotName) => ({ riotName, openId: "" }));
      const seenAttempts = new Set<string>();

      for (const attempt of attempts) {
        const attemptKey = `${attempt.riotName}::${attempt.openId}`;
        if (seenAttempts.has(attemptKey)) continue;
        seenAttempts.add(attemptKey);

        const result = await fetchLzyumiRecentGames({
          riotName: attempt.riotName,
          openId: attempt.openId,
          areaId: searchAreaId,
          allCount: REPORT_LZYUMI_ALL_COUNT,
          timeoutMs: 12000,
        });
        const resolvedName = result.profile?.battleInfo?.nameInfoNew;
        const resolvedOpenId = clean(result.profile?.battleInfo?.openId) || attempt.openId;
        const isExactProfile =
          Boolean(
            resolvedOpenId &&
            (resolvedName
              ? isResolvedRiotIdMatch(
                  resolvedName,
                  searchPlayer.riotName ?? "",
                  normalizeRiotTag(searchPlayer.riotTag),
                )
              : attempt.openId),
          );

        if (!isExactProfile || !resolvedOpenId || result.games.length === 0) continue;

        const lookupProfile = result.profile ?? {
          battleInfo: {
            openId: resolvedOpenId,
            nameInfoNew: searchRiotId || searchPlayer.displayName,
          },
        };

        for (const game of result.games) {
          if (!game.gameId || recentGameById.has(game.gameId)) continue;
          recentGameById.set(game.gameId, {
            game,
            lookupProfile,
            openId: resolvedOpenId,
            areaId: searchAreaId,
          });
        }

        break;
      }
    }),
  );

  const recentGames = Array.from(recentGameById.entries());
  if (recentGames.length === 0) return null;

  const candidateGameIds = recentGames
    .map(([gameId]) => gameId);
  const reportedGameIds = new Set(await reportedLzyumiGameIds(candidateGameIds, session.id));
  const sortedCandidates = recentGames
    .filter(([gameId]) => !reportedGameIds.has(gameId))
    .filter(([, source]) => isReportGameInTimeWindow(source.game, session.createdAt))
    .sort(([, a], [, b]) => {
      const aIsInhouse = clean(a.game.title).includes(LZYUMI_INHOUSE_LABEL) ? 0 : 1;
      const bIsInhouse = clean(b.game.title).includes(LZYUMI_INHOUSE_LABEL) ? 0 : 1;
      if (aIsInhouse !== bIsInhouse) return aIsInhouse - bIsInhouse;
      return (
        Math.abs(reportGameSortValue(a.game, session.createdAt)) -
        Math.abs(reportGameSortValue(b.game, session.createdAt))
      );
    })
    .slice(0, REPORT_CANDIDATE_LIMIT);

  const candidates = (
    await Promise.all(
      sortedCandidates.map(async ([gameId, source]) => {
        const recentMatch = source.game;

        try {
          const detail = await fetchLzyumiMatchDetail({
            openId: source.openId,
            gameId,
            areaId: source.areaId,
            timeoutMs: 7000,
          });
          const rosterMatch = matchSessionPlayersToDetail(sessionPlayers, detail);
          const player =
            (reporterOpenId ? findPlayerInDetail(detail, reporterOpenId) : null) ??
            findPlayerInDetailByRiotId(
              detail,
              profile.riotName,
              normalizeRiotTag(profile.riotTag),
            );

          return {
            profile: source.lookupProfile,
            recentMatch,
            detail,
            player,
            rosterMatch,
          } satisfies ReportMatchCandidate;
        } catch (error) {
          console.error("KOOK report candidate detail lookup failed:", error);
          return null;
        }
      }),
    )
  ).filter((candidate): candidate is ReportMatchCandidate => Boolean(candidate));

  const exactMatches: ReportMatchCandidate[] = [];
  let bestCandidate: ReportMatchCandidate | null = null;

  for (const candidate of candidates) {
    if (
      !bestCandidate ||
      candidate.rosterMatch.matched.length > bestCandidate.rosterMatch.matched.length
    ) {
      bestCandidate = candidate;
    }

    if (candidate.rosterMatch.matched.length >= REQUIRED_REPORT_MATCHES) {
      exactMatches.push(candidate);
    }
  }

  if (exactMatches.length > 0) {
    return exactMatches.sort(
      (a, b) =>
        reportCandidateSortValue(a, session.createdAt) -
        reportCandidateSortValue(b, session.createdAt),
    )[0];
  }

  return bestCandidate;
}

function pendingReportFromJson(value: unknown): PendingKookReport["pendingConfirmation"] | null {
  if (!value || typeof value !== "object") return null;
  const source = "source" in value ? value.source : null;
  const pendingConfirmation = "pendingConfirmation" in value ? value.pendingConfirmation : null;

  if (source !== "kook-report-preview" || !pendingConfirmation || typeof pendingConfirmation !== "object") {
    return null;
  }

  const pending = pendingConfirmation as PendingKookReport["pendingConfirmation"];
  if (!pending.reporterKookUserId || !pending.gameId || !pending.rawMatchData) return null;

  return pending;
}

async function findReportSessions(kookUserId: string) {
  const activeSince = new Date(Date.now() - ACTIVE_REPORT_HOURS * 60 * 60 * 1000);

  return prisma.inhouseSession.findMany({
    where: {
      status: { in: [...REPORTABLE_INHOUSE_STATUSES] },
      lzyumiGameId: null,
      createdAt: { gte: activeSince },
      players: { some: { kookUserId } },
    },
    include: { players: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
}

function pickReportSession<T extends { id: string; gameLabel?: string | null }>(
  sessions: T[],
  args: string[] = [],
) {
  const selector = normalizeReportSelector(args[0]);
  if (!selector) return sessions.length === 1 ? sessions[0] : null;

  const labelMatch = sessions.find((session) => {
    const number = reportSessionNumber(session);
    return number && normalizeReportSelector(number) === selector;
  });
  if (labelMatch) return labelMatch;

  const numeric = Number(selector);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= sessions.length) {
    return sessions[numeric - 1];
  }

  return sessions.find((session) => session.id.startsWith(selector) || session.id === selector) ?? null;
}

function multipleSessionMessage(sessions: Awaited<ReturnType<typeof findReportSessions>>) {
  return [
    "You have multiple pending inhouses.",
    "",
    ...sessions.map((session, index) => {
      const blue = session.players.filter((player) => player.side === "BLUE").map((player) => player.displayName).join(", ");
      const red = session.players.filter((player) => player.side === "RED").map((player) => player.displayName).join(", ");
      const selector = reportSessionSelector(session) || `!report ${index + 1}`;
      return `${index + 1}. ${session.gameLabel ?? "Ranked Inhouse"} (${formatReportSessionTime(session.createdAt)}) - use ${selector} - Blue: ${blue || "-"} / Red: ${red || "-"}`;
    }),
    "",
    "Type the command shown next to the right game, for example !report 27.",
  ].join("\n");
}

function verifyInstructions() {
  return [
    "To verify your ECL account:",
    "",
    "1. Go to https://eclchina.lol",
    "2. Register or log in",
    "3. Open your Hub/profile",
    "4. Find your KOOK verification code",
    "5. Come back here and type:",
    "",
    "!verify YOURCODE",
    "",
    "Example: !verify AB12CD",
    "",
    "验证 ECL 账号：",
    "1. 打开 https://eclchina.lol",
    "2. 注册或登录",
    "3. 进入 Hub / 个人资料页面",
    "4. 找到 KOOK 验证码",
    "5. 回到 KOOK 输入：!verify 你的验证码",
  ].join("\n");
}

export function formatWelcomeMessage() {
  return [
    "Welcome to the Expat China League (ECL)",
    "欢迎来到 Expat China League（ECL）",
    "",
    "We're a League of Legends community in China, active since 2016 - mixing expats and local players.",
    "我们是一个在中国活跃的英雄联盟社区，成立于2016年，汇聚来自世界各地的玩家与中国本地玩家。",
    "",
    "━━━━━━━━━━━━━━━",
    "",
    "Start here / 新手指南:",
    "- Jump into any channel",
    "- DM an admin if you need help",
    "- Check the guide if you're new to CN servers",
    "",
    "- 可以加入任意频道交流",
    "- 有问题可以私信管理员",
    "- 新玩家请查看新手指南",
    "",
    "━━━━━━━━━━━━━━━",
    "",
    "Want to play? / 想参加比赛？",
    "",
    "Find a team, sign up as a free agent, or verify your account for ranked inhouses:",
    "寻找队伍、以自由人身份报名，或验证账号参加排位内战：",
    "",
    "https://eclchina.lol",
    "",
    "To play ranked inhouses, create/log in to your ECL account, open your Hub/profile, copy your KOOK verification code, then type:",
    "如果想参加排位内战，请登录 ECL 账号，进入 Hub / 个人资料页面，复制 KOOK 验证码，然后输入：",
    "",
    "!verify YOURCODE",
  ].join("\n");
}

export function formatHelpMessage() {
  return [
    "ECL KOOK Commands",
    "",
    "!help - show this command list",
    "!verify CODE - verify your ECL account",
    "!me - check if your KOOK account is verified",
    "!rank - show your ECL ladder rank",
    "!leaderboard - show the top 10 ECL players",
    "!inhouse - check/start ranked inhouse",
    "!ready - confirm the 10 players and balance teams",
    "!forceready - admin only: force start if admins accept the risk",
    "!status - show current inhouse status",
    "!report - report the completed inhouse through ECL.GG",
    "!report 27 - report a specific pending inhouse, such as IH #027",
    "!cancel - admin only: cancel the active inhouse session",
    "!welcome - show the ECL welcome message",
  ].join("\n");
}

export function formatVerifyHelpMessage() {
  return verifyInstructions();
}

async function getLeaderboardRows(): Promise<InhouseLeaderboardRow[]> {
  return getFrozenInhouseLeaderboardRows();
}

async function findVerifiedProfile(kookUserId: string) {
  return prisma.accountProfile.findFirst({
    where: {
      kookId: kookUserId,
      verificationStatus: "VERIFIED",
      accountStatus: "ACTIVE",
    },
    select: {
      id: true,
      displayName: true,
      email: true,
      kookId: true,
      riotName: true,
      riotTag: true,
      chinaServerId: true,
      openId: true,
      currentRank: true,
      lzyumiRawProfile: true,
      lzyumiVerifiedAt: true,
    },
  });
}

async function findPlayerForProfile(profile: Awaited<ReturnType<typeof findVerifiedProfile>>) {
  if (!profile) return null;

  const riotName = normalizeRiotPart(profile.riotName);
  const riotTag = normalizeRiotTag(profile.riotTag);
  const email = clean(profile.email);

  return prisma.player.findFirst({
    where: {
      OR: [
        ...(riotName && riotTag
          ? [
              {
                riotName: {
                  equals: riotName,
                  mode: "insensitive" as const,
                },
                riotTag: {
                  equals: riotTag,
                  mode: "insensitive" as const,
                },
              },
            ]
          : []),
        ...(email
          ? [
              {
                email: {
                  equals: email,
                  mode: "insensitive" as const,
                },
              },
            ]
          : []),
      ],
    },
    include: {
      gameStats: {
        where: INHOUSE_MATCH_FILTER,
        orderBy: { createdAt: "desc" },
      },
    },
  });
}

export async function formatLeaderboardMessage() {
  const leaderboard = (await getLeaderboardRows()).slice(0, 10);

  if (leaderboard.length === 0) {
    return "The ECL leaderboard is empty for now. Play ranked inhouses to get on the board.";
  }

  const privacyProfiles = await prisma.accountProfile.findMany({
    select: {
      riotName: true,
      riotTag: true,
      privacySettings: true,
    },
  });
  const publicRiotId = createPublicRiotIdResolver(privacyProfiles);

  return [
    "ECL Top 10",
    "",
    ...leaderboard.map((row) => {
      const visibleRiotId = publicRiotId(row);
      const riotId = visibleRiotId ? ` (${visibleRiotId})` : "";
      return `${row.rank}. ${row.name}${riotId} - ${row.elo} LP - ${row.wins}W/${row.losses}L`;
    }),
  ].join("\n");
}

export async function formatMeMessage(kookUserId: string) {
  const profile = await findVerifiedProfile(kookUserId);

  if (!profile) {
    return [
      "You are not verified yet.",
      "",
      "Go to https://eclchina.lol, create/log in to your account, open your Hub/profile, copy your KOOK verification code, then type:",
      "",
      "!verify YOURCODE",
    ].join("\n");
  }

  const player = await findPlayerForProfile(profile);
  const season = getRankedSeason();
  const state = season && player ? rankedSeasonState(player.gameStats, season) : null;
  const gamesPlayed = state?.gamesPlayed ?? player?.gameStats.length ?? 0;
  const wins = state?.wins ?? player?.gameStats.filter((stat) => stat.isWin).length ?? 0;
  const losses = gamesPlayed - wins;
  const elo = state?.displayElo ?? player?.elo ?? STARTING_ELO;

  return [
    "You are verified.",
    "",
    `Player: ${profile.displayName}`,
    `Riot ID: ${formatRiotId(profile.riotName, profile.riotTag) ?? "-"}`,
    `ECL LP: ${elo}`,
    `Record: ${wins}W/${losses}L`,
    `China rank: ${isValidatedLzyumiSnapshot(profile.lzyumiRawProfile) ? translateLzyumiTier(profile.currentRank || undefined) : "Refreshing"}`,
  ].join("\n");
}

export async function formatRankMessage(kookUserId: string) {
  const profile = await findVerifiedProfile(kookUserId);

  if (!profile) {
    return [
      "I cannot show your rank yet because your KOOK account is not verified.",
      "",
      "Use !verify CODE after getting your code from https://eclchina.lol.",
    ].join("\n");
  }

  const player = await findPlayerForProfile(profile);
  const leaderboard = await getLeaderboardRows();
  const row = player ? leaderboard.find((entry) => entry.playerId === player.id) : null;

  if (!row) {
    return [
      `${profile.displayName} is verified but has not played a ranked ECL inhouse yet.`,
      `Starting LP: ${STARTING_ELO}`,
    ].join("\n");
  }

  return [
    `${profile.displayName} is ranked #${row.rank} on ECL.`,
    `LP: ${row.elo}`,
    `Record: ${row.wins}W/${row.losses}L`,
    `Win rate: ${row.winRate}`,
    `Streak: ${row.streak}`,
  ].join("\n");
}

export async function formatStatusMessage(members: KookInhouseMember[] = []) {
  const normalizedMembers = normalizeInhouseMembers(members);
  const activeSession = await prisma.inhouseSession.findFirst({
    where: {
      status: "ASSIGNED",
    },
    include: {
      players: true,
    },
    orderBy: {
      createdAt: "desc",
    },
  });

  if (activeSession) {
    const blueCount = activeSession.players.filter((player) => player.side === "BLUE").length;
    const redCount = activeSession.players.filter((player) => player.side === "RED").length;

    return [
      "Ranked inhouse is active.",
      "",
      `Session: ${activeSession.id}`,
      `Blue Side: ${blueCount}/5`,
      `Red Side: ${redCount}/5`,
      "",
      "After the game, any player in the match can type !report.",
    ].join("\n");
  }

  if (normalizedMembers.length > 0) {
    const remaining = Math.max(0, 10 - normalizedMembers.length);
    return [
      "Ranked IH status",
      "",
      `Channel: ${RANKED_INHOUSE_CHANNEL_ID}`,
      `Players: ${normalizedMembers.length}/10`,
      remaining > 0 ? `Waiting for: ${remaining} more` : "Ready for !inhouse",
    ].join("\n");
  }

  return [
    "No active ranked inhouse session is saved right now.",
    "",
    "Join the Ranked IH voice channel and type !inhouse to start.",
  ].join("\n");
}

export async function formatReportPreviewMessage(
  kookUserId: string,
  args: string[] = [],
  responseChannelId?: string | null,
) {
  const profile = await findVerifiedProfile(kookUserId);

  if (!profile) {
    return [
      "I cannot report for you yet because your KOOK account is not verified.",
      "",
      "Use !verify CODE after getting your code from https://eclchina.lol.",
    ].join("\n");
  }

  const sessions = await findReportSessions(kookUserId);

  if (sessions.length === 0) {
    return "No pending inhouse session found for your KOOK account.";
  }

  const session = pickReportSession(sessions, args);

  if (!session) {
    return multipleSessionMessage(sessions);
  }

  if (!allowsCompatibilityRead()) return REPORT_UNAVAILABLE;
  const existingPending = pendingReportFromJson(session.reportRawJson);
  if (existingPending?.reporterKookUserId === kookUserId) {
    return [
      `I already found a report for ${session.gameLabel ?? "this inhouse"}.`,
      "",
      "Type !yes to submit, or !no to cancel.",
    ].join("\n");
  }

  await enqueueInhouseReportJob({
    sessionId: session.id,
    requestedByKookId: kookUserId,
    responseChannelId,
  });

  return [
    `Checking ${session.gameLabel ?? "this inhouse"} through ECL Report Engine.`,
    "",
    "This inhouse is now in reporting, so the next ranked inhouse can start.",
    "I will retry automatically while the match data finishes syncing and post the result here when the match is found.",
    "",
    "If it does not appear soon, an admin can still submit it from the inhouse reporter dashboard.",
  ].join("\n");
}

export async function formatCancelReportMessage(kookUserId: string) {
  const sessions = await findReportSessions(kookUserId);
  const pendingSession = sessions.find((session) => {
    const pending = pendingReportFromJson(session.reportRawJson);
    return pending?.reporterKookUserId === kookUserId;
  });

  if (!pendingSession) {
    return "No pending report confirmation found.";
  }

  await prisma.inhouseSession.update({
    where: { id: pendingSession.id },
    data: { reportRawJson: Prisma.JsonNull },
  });

  return "Cancelled that pending report confirmation.";
}

export async function submitPendingReportMessage(kookUserId: string) {
  const sessions = await findReportSessions(kookUserId);
  const pendingSession = sessions.find((session) => {
    const pending = pendingReportFromJson(session.reportRawJson);
    return pending?.reporterKookUserId === kookUserId;
  });

  if (!pendingSession) {
    return "No pending report confirmation found. Type !report first.";
  }

  const pending = pendingReportFromJson(pendingSession.reportRawJson);
  if (!pending) {
    return "No pending report confirmation found. Type !report first.";
  }

  if (!allowsCompatibilityRead()) return REPORT_UNAVAILABLE;
  const ageMs = Date.now() - new Date(pending.createdAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs > REPORT_CONFIRM_MINUTES * 60 * 1000) {
    await prisma.inhouseSession.update({
      where: { id: pendingSession.id },
      data: { reportRawJson: Prisma.JsonNull },
    });
    return "That report confirmation expired. Type !report again for a fresh lookup.";
  }

  await queueInhouseReportConfirmation({
    sessionId: pendingSession.id,
    requestedByKookId: kookUserId,
  });

  return [
    `Confirmation received for ${pendingSession.gameLabel ?? "this inhouse"}.`,
    "",
    "ECL is applying the result. I will post the final result here.",
    "",
    "Duplicate !yes commands are ignored.",
  ].join("\n");
}

export async function cancelActiveInhouseSession() {
  const activeSession = await prisma.inhouseSession.findFirst({
    where: {
      status: "ASSIGNED",
    },
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
    },
  });

  if (!activeSession) {
    return "No active ranked inhouse session is saved right now.";
  }

  await prisma.inhouseSession.update({
    where: {
      id: activeSession.id,
    },
    data: {
      status: "CANCELLED",
    },
  });

  return `Cancelled active ranked inhouse session ${activeSession.id}.`;
}
