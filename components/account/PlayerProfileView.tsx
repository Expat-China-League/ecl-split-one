"use client";

import Image from "next/image";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { ArrowLeft, BarChart3, CheckCircle2, Crown, Gamepad2, RefreshCw, Sparkles, UserCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useHubBootstrap } from "@/app/(hub)/hub/_components/HubBootstrapProvider";
import {
  formatLzyumiRank as formatSharedLzyumiRank,
  getLzyumiRankRows as getSharedLzyumiRankRows,
  HUB_ROLE_ICONS,
  hubRoleLabel,
  isSafeProfileImageUrl,
  lzyumiTierColor as getSharedLzyumiTierColor,
  normalizeHubRole,
} from "@/lib/hub-profile";
import {
  isValidatedLzyumiSnapshot,
  shouldRefreshLzyumiSnapshots,
} from "@/lib/lzyumi-snapshot";
import { ProfileImagePreview } from "./ProfileImagePreview";
import { ProfileMatchupsPanel } from "./ProfileMatchupsPanel";
import { ProfileMatchHistoryList, type ProfileMatchHistoryEntry } from "./ProfileMatchHistoryList";
import type { FinalBuildItem } from "@/lib/final-item-slots";
import type { ProfileScoreboard } from "@/lib/profile-inhouse-scoreboard";
import { getChinaServerDisplayName, getCountryOption } from "./account-options";
import {
  loadPlayerProfile,
  requestKookVerificationCode,
} from "./client-account";
import {
  runStoredProfileRefreshFlow,
  selectImplicitProfileRefreshCandidate,
} from "./player-profile-refresh";
import type { ManualLzyumiRefreshResult } from "./manual-lzyumi-refresh";
import type { ViewerLzyumiRefreshResult } from "./viewer-lzyumi-refresh";
import { profileLoadErrorMessage } from "./profile-request";
import type { PlayerProfileDto } from "@/lib/account-profile-dto";
import { inhouseMatchHref } from "@/lib/inhouse-match-route";
import { rankedHistoryEntry } from "@/lib/ranked-history-display";

const ProfilePerformanceRadar = dynamic(
  () => import("./ProfilePerformanceRadar"),
  { ssr: false },
);

const loadOwnerProfileRefresh = () => import("./player-profile-live-refresh");
const loadManualProfileRefresh = () => import("./manual-lzyumi-refresh");
const loadViewerProfileRefresh = () => import("./viewer-lzyumi-refresh");

export type AccountProfile = PlayerProfileDto;

type InhouseHistoryGame = {
  id: string;
  matchId: string;
  gameLabel: string;
  date: string;
  isWin: boolean;
  kills: number;
  deaths: number;
  assists: number;
  lpChange: number;
  eloBefore: number | null;
  eloAfter: number | null;
  isMVP: boolean;
  isSVP: boolean;
  role: string | null;
  championId: string | null;
};

type InhouseProfileData = {
  games: InhouseHistoryGame[];
  lpLedger: null | {
    startingElo: number;
    gameLp: number;
    earnedElo: number;
    inactivityDecay: number;
    displayedElo: number;
    entries: Array<Omit<InhouseHistoryGame, "role" | "championId"> & { items?: (FinalBuildItem | null)[] | null }>;
  };
  summary: null | {
    elo: number;
    rank: number | null;
    games: number;
    wins: number;
    losses: number;
    averageKda: number;
    mvps: number;
    svps: number;
    currentStreak: number;
    streakLabel: string;
    roleStats: Array<{
      role: string;
      games: number;
      pct: number;
      winRate: number;
    }>;
    topChampions: Array<{
      championId: string;
      games: number;
      wins: number;
    }>;
    performance: Array<{ label: string; value: number }>;
  };
};

type LzyumiRankRow = {
  wins?: number;
  total?: number;
  tier?: string;
  rate?: number;
  losses?: number;
  type?: string;
  winPoint?: number;
};

type LzyumiRecentGame = {
  championId?: string | number;
  isWin?: number; // 1 = win, 2 = loss
  title?: string;
  titleTime?: string;
  battleTypeInfo?: string;
  wasMvp?: string;
  wasSvp?: string;
  [key: string]: unknown;
};

type SeasonChampStat = {
  id: string;
  plays: number;
};

type SeasonStats = {
  kda: number | null;
  solo: { rate: number; total: number } | null;
  flex: { rate: number; total: number } | null;
  classic: { rate: number; total: number } | null;
};

/** Parse role from titleTime field e.g. "06-07 12:10:01【中】   胜" */
function parseRoleFromTitleTime(titleTime: string | undefined): string | null {
  if (!titleTime) return null;
  const match = titleTime.match(/【(.+?)】/);
  if (!match) return null;
  const zh = match[1];
  const map: Record<string, string> = {
    "中": "MID",
    "上": "TOP",
    "打野": "JGL",
    "下": "ADC",
    "辅": "SUP",
  };
  return map[zh] ?? null;
}

// lzyumiRankedGames shape: { soloGames: LzyumiRecentGame[], flexGames: LzyumiRecentGame[] }
function getRankedGames(rankedGamesRaw: unknown): { soloGames: LzyumiRecentGame[]; flexGames: LzyumiRecentGame[] } {
  if (!rankedGamesRaw || typeof rankedGamesRaw !== "object") return { soloGames: [], flexGames: [] };
  const rg = rankedGamesRaw as { soloGames?: unknown; flexGames?: unknown };
  return {
    soloGames: Array.isArray(rg.soloGames) ? (rg.soloGames as LzyumiRecentGame[]) : [],
    flexGames: Array.isArray(rg.flexGames) ? (rg.flexGames as LzyumiRecentGame[]) : [],
  };
}

/** Returns true if a game is ARAM (海斗 = Howling Abyss) */
function isAram(game: LzyumiRecentGame): boolean {
  const title = String(game.title ?? "");
  return title.startsWith("海斗");
}

function getCombinedRankedGames(rankedGamesRaw: unknown): LzyumiRecentGame[] {
  const { soloGames, flexGames } = getRankedGames(rankedGamesRaw);
  const all = [...soloGames, ...flexGames].filter((g) => !isAram(g));
  all.sort((a, b) => {
    const ta = String(a.titleTime ?? "");
    const tb = String(b.titleTime ?? "");
    return tb.localeCompare(ta);
  });
  return all.slice(0, 10);
}

type RankedQueue = "solo" | "flex";
type ProfileDataContext = "inhouse" | RankedQueue;

function getRankedQueueGames(
  rankedGamesRaw: unknown,
  queue: RankedQueue,
): LzyumiRecentGame[] {
  const games = getRankedGames(rankedGamesRaw);
  // Stored rows retain newest-first source order even when the yearless dates cross New Year.
  return (queue === "solo" ? games.soloGames : games.flexGames)
    .filter((game) => !isAram(game))
    .slice(0, 20);
}

function getRankedQueueChampionStats(games: LzyumiRecentGame[]) {
  const champions = new Map<string, { plays: number; wins: number }>();
  for (const game of games) {
    const championId = String(game.championId ?? "").trim();
    if (!championId || championId === "0") continue;
    const current = champions.get(championId) ?? { plays: 0, wins: 0 };
    current.plays += 1;
    current.wins += game.isWin === 1 ? 1 : 0;
    champions.set(championId, current);
  }
  return [...champions.entries()]
    .map(([id, values]) => ({ id, ...values }))
    .sort((a, b) => b.plays - a.plays || b.wins - a.wins)
    .slice(0, 6);
}

function parseRecentGameRole(titleTime: string | undefined): string | null {
  if (!titleTime) return null;
  const match = titleTime.match(/【([^】]+)】/);
  if (!match) return null;

  const map: Record<string, string> = {
    "\u4e0a": "TOP",
    "\u6253\u91ce": "JGL",
    "\u4e2d": "MID",
    "\u4e0b": "ADC",
    "\u8f85": "SUP",
  };

  return map[match[1]] ?? null;
}

/** Get season champion stats from lzyumiRecentStat.data.recentState.common_use_champions */
function getSeasonChampStats(recentStatRaw: unknown): SeasonChampStat[] {
  if (!recentStatRaw || typeof recentStatRaw !== "object") return [];
  const rs = recentStatRaw as { data?: { recentState?: { common_use_champions?: Array<{ key: number; value: number }> } } };
  const champs = rs.data?.recentState?.common_use_champions;
  if (!Array.isArray(champs)) return [];
  return champs
    .filter((c) => c.key && c.value > 0)
    .map((c) => ({ id: String(c.key), plays: c.value }))
    .sort((a, b) => b.plays - a.plays);
}

/** Count champions from the fresh filter=1 match list when recent-stat is unavailable. */
function getRecentChampionStats(rawProfile: unknown): SeasonChampStat[] {
  if (!rawProfile || typeof rawProfile !== "object") return [];
  const games = (rawProfile as { data?: unknown }).data;
  if (!Array.isArray(games)) return [];

  const counts = new Map<string, number>();
  for (const game of games) {
    if (!game || typeof game !== "object") continue;
    const championId = (game as { championId?: unknown }).championId;
    if (typeof championId !== "string" && typeof championId !== "number") continue;
    const id = String(championId).trim();
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([id, plays]) => ({ id, plays }))
    .sort((a, b) => b.plays - a.plays || a.id.localeCompare(b.id));
}

/** Get KDA + per-queue win rates from lzyumiRawProfile + lzyumiRecentStat */
function getSeasonStats(rawProfile: unknown, recentStatRaw: unknown): SeasonStats {
  // KDA from recentStat
  const rs = recentStatRaw as { data?: { recentState?: { kda?: number } } } | null;
  const kda = rs?.data?.recentState?.kda ?? null;

  // Per-queue win rates from rawProfile.battleInfo.mapOneInfoList
  const bp = rawProfile as { battleInfo?: { mapOneInfoList?: LzyumiRankRow[] } } | null;
  const rows: LzyumiRankRow[] = bp?.battleInfo?.mapOneInfoList ?? [];

  const findRow = (keyword: string) => {
    const row = rows.find((r) => r.type?.includes(keyword));
    if (!row || row.rate === undefined || row.total === undefined) return null;
    return { rate: row.rate, total: row.total };
  };

  return {
    kda,
    // 单双排 = Solo/Duo ranked (current season = first match)
    solo: findRow("单双排"),
    // 灵活排位 = Flex ranked (current season = first match)
    flex: findRow("灵活排位"),
    // 经典对局 = Classic (normal/blind)
    classic: findRow("经典对局"),
  };
}

function getBattleInfo(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { battleInfo?: unknown };
  const battleInfo = value.battleInfo;
  return battleInfo && typeof battleInfo === "object"
    ? (battleInfo as { mapOneInfoList?: unknown })
    : null;
}

function getRankRows(raw: unknown) {
  const battleInfo = getBattleInfo(raw);
  const rows = Array.isArray(battleInfo?.mapOneInfoList)
    ? (battleInfo.mapOneInfoList as LzyumiRankRow[])
    : [];
  const rankedRows = rows.filter((row) => row.tier && row.tier !== "-");

  return {
    solo:
      rankedRows.find((row) => row.type?.includes("\u5355\u53cc\u6392")) ??
      rankedRows[0] ??
      null,
    flex:
      rankedRows.find((row) => row.type?.includes("\u7075\u6d3b\u6392\u4f4d")) ??
      rankedRows[1] ??
      null,
  };
}

// Map Chinese tier names to English + color
const TIER_ZH_TO_EN: Record<string, string> = {
  "铁": "Iron",
  "青铜": "Bronze",
  "白银": "Silver",
  "黄金": "Gold",
  "铂金": "Platinum",
  "翡翠": "Emerald",
  "钻石": "Diamond",
  "大师": "Master",
  "宗师": "Grandmaster",
  "王者": "Challenger",
};

// Tier colors
const TIER_COLORS: Record<string, string> = {
  Iron: "text-[#8a8a8a]",
  Bronze: "text-[#cd7f32]",
  Silver: "text-[#c0c0c0]",
  Gold: "text-[#ffd84d]",
  Platinum: "text-[#4fc3a1]",
  Emerald: "text-[#48f0df]",
  Diamond: "text-[#7ec8e3]",
  Master: "text-[#c9a0ff]",
  Grandmaster: "text-[#ff6b6b]",
  Challenger: "text-[#f4c842]",
};

function getTierEnglish(tier: string | undefined): string {
  if (!tier || tier === "-") return "Unranked";
  for (const [zh, en] of Object.entries(TIER_ZH_TO_EN)) {
    if (tier.startsWith(zh)) return en;
  }
  return "Unranked";
}

function translateTier(tier: string | undefined): string {
  if (!tier || tier === "-") return "Unranked";
  for (const [zh, en] of Object.entries(TIER_ZH_TO_EN)) {
    if (tier.startsWith(zh)) {
      const division = tier.slice(zh.length).trim();
      return division ? `${en} ${division}` : en;
    }
  }
  return tier;
}

function getTierColor(tier: string | undefined): string {
  const en = getTierEnglish(tier);
  return TIER_COLORS[en] ?? "text-[#aeb5da]";
}

function formatRank(row: LzyumiRankRow | null) {
  if (!row) return { label: "Unranked", lp: null };
  return { label: translateTier(row.tier), lp: row.winPoint ?? 0 };
}

function formatLastUpdated(profile: AccountProfile, now: number): string {
  if (!profile.lzyumiLastLookupAt) return "Never";
  const lastLookupAt = new Date(profile.lzyumiLastLookupAt).getTime();
  if (Number.isNaN(lastLookupAt)) return "Unknown";
  const diffMs = now - lastLookupAt;
  const totalMinutes = Math.floor(diffMs / 60000);
  if (totalMinutes < 1) return "Just now";
  if (totalMinutes < 60) return `${totalMinutes}m ago`;
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function shouldRefreshStats(profile: AccountProfile) {
  return shouldRefreshLzyumiSnapshots(
    profile.lzyumiRawProfile,
    profile.lzyumiRankedGames,
    profile.lzyumiLastLookupAt,
  );
}

export default function PlayerProfileView({
  initialProfile,
  layoutV2Enabled = false,
  manualRefreshPermitsEnabled = false,
  ownerWorkerRefreshEnabled = false,
  riotIdPrivacyEnabled = true,
  viewerRefreshEnabled = false,
  showPersonalMatchPreview = true,
}: {
  initialProfile?: AccountProfile;
  layoutV2Enabled?: boolean;
  manualRefreshPermitsEnabled?: boolean;
  ownerWorkerRefreshEnabled?: boolean;
  riotIdPrivacyEnabled?: boolean;
  viewerRefreshEnabled?: boolean;
  showPersonalMatchPreview?: boolean;
} = {}) {
  const isOwnerProfileRoute = !initialProfile;
  const useOwnerWorkerRefresh = isOwnerProfileRoute && ownerWorkerRefreshEnabled;
  const useManualRefresh = isOwnerProfileRoute && !useOwnerWorkerRefresh;
  const { status: hubStatus, accessToken, session: hubSession } = useHubBootstrap();
  const [loadedProfile, setLoadedProfile] = useState<AccountProfile | null>(initialProfile ?? null);
  const [hasSession, setHasSession] = useState(Boolean(initialProfile));
  const [loading, setLoading] = useState(!initialProfile);
  const [profileLoadError, setProfileLoadError] = useState("");
  const [profileLoadAttempt, setProfileLoadAttempt] = useState(0);
  const [refreshingStats, setRefreshingStats] = useState(false);
  const [statRefreshError, setStatRefreshError] = useState("");
  const [statRefreshSucceeded, setStatRefreshSucceeded] = useState(false);
  const [manualRefreshResult, setManualRefreshResult] = useState<ManualLzyumiRefreshResult | null>(null);
  const [viewerRefreshResult, setViewerRefreshResult] = useState<ViewerLzyumiRefreshResult | null>(null);
  const [viewerRefreshStarting, setViewerRefreshStarting] = useState(false);
  const [inhouseData, setInhouseData] = useState<InhouseProfileData | null>(null);
  const [inhouseLoading, setInhouseLoading] = useState(true);
  const [codeRequesting, setCodeRequesting] = useState(false);
  const [verificationMessage, setVerificationMessage] = useState("");
  const [verificationError, setVerificationError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [profileDataContext, setProfileDataContext] = useState<ProfileDataContext>("inhouse");
  const [shouldAutoReport] = useState(() =>
    typeof window !== "undefined" && window.location.search.includes("autoreport=1"),
  );
  const profileRequestRevision = useRef(0);
  const activeHubUserId = useRef<string | null>(null);
  const router = useRouter();

  useEffect(() => {
    const revision = ++profileRequestRevision.current;
    let cancelled = false;
    const controller = new AbortController();
    const isCurrent = () =>
      !cancelled && profileRequestRevision.current === revision;
    const hubUserId = hubSession?.user.id ?? null;
    const userChanged = activeHubUserId.current !== hubUserId;
    activeHubUserId.current = hubUserId;

    if (userChanged) {
      setViewerRefreshResult(null);
      setViewerRefreshStarting(false);
    }

    if (!initialProfile && userChanged) {
      setLoading(true);
      setLoadedProfile(null);
      setRefreshingStats(false);
      setStatRefreshError("");
      setStatRefreshSucceeded(false);
      setManualRefreshResult(null);
    }

    if (hubStatus === "loading") {
      return () => {
        cancelled = true;
        controller.abort();
      };
    }

    if (!initialProfile) setHasSession(Boolean(accessToken));
    if (!initialProfile) setProfileLoadError("");

    const fallbackProfile = initialProfile ?? null;
    let reloadAccountProfileAfterRefresh = !initialProfile;
    void runStoredProfileRefreshFlow<AccountProfile>({
      async loadStoredProfile() {
        if (!accessToken) {
          return {
            visibleProfile: fallbackProfile,
            refreshCandidate: null,
          };
        }

        const loaded = await loadPlayerProfile(accessToken, { signal: controller.signal });
        const isOwnProfilePage = !initialProfile;
        const isPublicOwner = Boolean(initialProfile && loaded?.id === initialProfile.id);
        reloadAccountProfileAfterRefresh = isOwnProfilePage || isPublicOwner;

        return {
          visibleProfile: reloadAccountProfileAfterRefresh
            ? loaded
            : fallbackProfile,
          refreshCandidate: selectImplicitProfileRefreshCandidate({
            publicProfile: fallbackProfile,
            authenticatedProfile: loaded,
            manualRefreshPermitsEnabled: manualRefreshPermitsEnabled || useOwnerWorkerRefresh,
          }),
        };
      },
      shouldRefresh(profile) {
        return Boolean(
          shouldRefreshStats(profile) &&
          profile.riotName &&
          profile.chinaServerId,
        );
      },
      async refreshProfile(profile) {
        // Keep the established signed-browser flow. The save endpoint remains
        // authoritative for authorization and complete snapshot validation.
        const { refreshLzyumiProfile } = await loadOwnerProfileRefresh();
        return refreshLzyumiProfile(profile, {
          targetProfileId: initialProfile?.id,
          reloadAccountProfile: reloadAccountProfileAfterRefresh,
          accessToken,
        });
      },
      isCurrent,
      onStoredProfile(profile) {
        setLoadedProfile(profile);
      },
      onReady() {
        setLoading(false);
      },
      onLoadError(error) {
        if (!initialProfile) {
          setProfileLoadError(profileLoadErrorMessage(error));
          setLoading(false);
        }
      },
      onRefreshStart() {
        setRefreshingStats(true);
        setStatRefreshError("");
        setStatRefreshSucceeded(false);
      },
      onRefreshSkipped() {
        setRefreshingStats(false);
      },
      onRefreshSuccess(profile) {
        setLoadedProfile(profile);
        setStatRefreshSucceeded(true);
      },
      onRefreshError(error) {
        setStatRefreshError(error instanceof Error ? error.message : "Stats refresh failed");
        setStatRefreshSucceeded(false);
      },
      onRefreshEnd() {
        setRefreshingStats(false);
      },
    });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    accessToken,
    hubSession?.user.id,
    hubStatus,
    initialProfile,
    manualRefreshPermitsEnabled,
    profileLoadAttempt,
    useOwnerWorkerRefresh,
  ]);

  useEffect(() => {
    const statsProfile = initialProfile ?? loadedProfile;
    if (!statsProfile?.id) return;

    let cancelled = false;
    async function loadInhouseData() {
      setInhouseLoading(true);
      try {
        const token = initialProfile ? null : accessToken;
        const query = initialProfile ? `?profileId=${encodeURIComponent(statsProfile!.id)}` : "";
        const response = await fetch(`/api/hub/my-inhouse-history${query}`, {
          cache: "no-store",
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!response.ok) throw new Error(`Inhouse stats failed (${response.status})`);
        const data = (await response.json()) as InhouseProfileData;
        if (!cancelled) setInhouseData(data);
      } catch {
        if (!cancelled) setInhouseData({ games: [], lpLedger: null, summary: null });
      } finally {
        if (!cancelled) setInhouseLoading(false);
      }
    }

    loadInhouseData();
    return () => {
      cancelled = true;
    };
  }, [accessToken, initialProfile, loadedProfile?.id]);

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(interval);
  }, []);

  const profile = loadedProfile ?? initialProfile;
  const workerRefreshEnabled = initialProfile ? viewerRefreshEnabled : useOwnerWorkerRefresh;
  const workerRefreshScope = useOwnerWorkerRefresh ? "owner" : "viewer";
  const workerTargetProfileId = workerRefreshEnabled ? initialProfile?.id ?? profile?.id : undefined;
  const workerTargetNeedsRefresh = Boolean(profile && shouldRefreshStats(profile));
  const viewerRefreshJobId = viewerRefreshResult && (
    viewerRefreshResult.status === "queued" || viewerRefreshResult.status === "refreshing"
  )
    ? viewerRefreshResult.jobId
    : null;

  useEffect(() => {
    if (
      !workerTargetProfileId ||
      !accessToken ||
      hubStatus === "loading"
    ) {
      setViewerRefreshResult(null);
      return;
    }
    if (!workerTargetNeedsRefresh) {
      setViewerRefreshResult((current) => current?.status === "success" ? current : null);
      return;
    }
    if (viewerRefreshResult) return;

    const controller = new AbortController();
    void loadViewerProfileRefresh()
      .then(({ getViewerLzyumiRefreshState }) => getViewerLzyumiRefreshState({
        targetProfileId: workerTargetProfileId,
        accessToken,
        signal: controller.signal,
        scope: workerRefreshScope,
      }))
      .then((result) => {
        if (!controller.signal.aborted) {
          setViewerRefreshResult(result.status === "hidden" ? null : result);
        }
      })
      .catch(() => {
        // An aborted eligibility check is expected during navigation or session changes.
      });

    return () => controller.abort();
  }, [
    accessToken,
    hubStatus,
    viewerRefreshResult,
    workerRefreshScope,
    workerTargetNeedsRefresh,
    workerTargetProfileId,
  ]);

  useEffect(() => {
    if (!workerTargetProfileId || !accessToken || !viewerRefreshJobId) return;

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const { getViewerLzyumiRefreshState } = await loadViewerProfileRefresh();
      const result = await getViewerLzyumiRefreshState({
        targetProfileId: workerTargetProfileId,
        accessToken,
        jobId: viewerRefreshJobId,
        signal: controller.signal,
        scope: workerRefreshScope,
      });
      if (controller.signal.aborted) return;
      if (result.status === "queued" || result.status === "refreshing") {
        setViewerRefreshResult(result);
        timeout = setTimeout(poll, 2500);
        return;
      }
      if (result.status === "success") {
        setViewerRefreshResult(result);
        setNow(Date.now());
        if (workerRefreshScope === "owner") setProfileLoadAttempt((attempt) => attempt + 1);
        else router.refresh();
        return;
      }
      if (result.status === "unavailable") {
        const availability = await getViewerLzyumiRefreshState({
          targetProfileId: workerTargetProfileId,
          accessToken,
          signal: controller.signal,
          scope: workerRefreshScope,
        });
        if (controller.signal.aborted) return;
        setViewerRefreshResult(
          availability.status === "hidden" ? result : availability,
        );
        return;
      }
      setViewerRefreshResult(result.status === "hidden" ? null : result);
    };

    timeout = setTimeout(() => {
      void poll().catch(() => {
        if (!controller.signal.aborted) {
          setViewerRefreshResult({
            status: "failure",
            code: "STATUS_NETWORK_ERROR",
            retryAt: null,
            message: "Refresh status is temporarily unavailable. The previous snapshot was kept.",
          });
        }
      });
    }, 1000);

    return () => {
      controller.abort();
      if (timeout) clearTimeout(timeout);
    };
  }, [accessToken, router, viewerRefreshJobId, workerRefreshScope, workerTargetProfileId]);

  // Auto-report when opened via bot link (?autoreport=1) — redirect to confirm page
  useEffect(() => {
    if (shouldAutoReport && profile && hasSession && !initialProfile) {
      router.replace("/hub/me/report-inhouse");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldAutoReport, profile, hasSession, initialProfile]);

  if (loading) {
    return (
      <section
        aria-busy="true"
        aria-label="Loading profile"
        className="grid gap-4 rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-8 shadow-[0_18px_54px_rgba(0,0,0,0.34)]"
      >
        <div className="h-7 w-48 animate-pulse rounded bg-white/[0.08]" />
        <div className="h-24 animate-pulse rounded-2xl bg-white/[0.05]" />
        <p className="text-sm font-semibold text-[#aeb5da]">Loading your saved profile…</p>
      </section>
    );
  }

  if (!hasSession) {
    return (
      <EmptyProfile
        title="Log in to view your profile"
        description="Your player profile appears here after you sign in with your ECL account."
        actionHref="/login"
        actionLabel="Log in"
      />
    );
  }

  if (profileLoadError) {
    return (
      <EmptyProfile
        title="Your profile could not be loaded"
        description={profileLoadError}
        actionLabel="Try again"
        onAction={() => {
          setLoading(true);
          setProfileLoadError("");
          setProfileLoadAttempt((attempt) => attempt + 1);
        }}
      />
    );
  }

  if (!profile) {
    return (
      <EmptyProfile
        title="Complete your ECL profile"
        description="Your account exists, but the player profile has not been created yet. Finish setup in Settings, then return here."
        actionHref="/hub/settings"
        actionLabel="Open settings"
      />
    );
  }

  const initials = (profile.displayName || profile.riotName || "ECL")
    .slice(0, 2)
    .toUpperCase();
  const showRiotId = !riotIdPrivacyEnabled
    || (profile.privacySettings?.showRiotId ?? true);
  const hasValidatedProfileSnapshot = isValidatedLzyumiSnapshot(profile.lzyumiRawProfile);
  const hasValidatedRankedSnapshot = isValidatedLzyumiSnapshot(profile.lzyumiRankedGames);
  const hasValidatedRecentStat = isValidatedLzyumiSnapshot(profile.lzyumiRecentStat);
  const ranks = hasValidatedProfileSnapshot
    ? getSharedLzyumiRankRows(profile.lzyumiRawProfile, profile.currentRank)
    : { solo: null, flex: null };
  const recentGames = hasValidatedRankedSnapshot
    ? getCombinedRankedGames(profile.lzyumiRankedGames)
    : [];
  const seasonChamps = hasValidatedRecentStat
    ? getSeasonChampStats(profile.lzyumiRecentStat)
    : hasValidatedProfileSnapshot
      ? getRecentChampionStats(profile.lzyumiRawProfile)
      : [];
  const seasonStats = getSeasonStats(
    hasValidatedProfileSnapshot ? profile.lzyumiRawProfile : null,
    hasValidatedRecentStat ? profile.lzyumiRecentStat : null,
  );
  const nationality = getCountryOption(profile.nationality);
  const chinaServerName = getChinaServerDisplayName(
    profile.chinaServerId,
    profile.chinaServerName,
  );
  const bannerPositionY = profile.privacySettings?.bannerPositionY ?? 50;
  const safeBannerUrl = isSafeProfileImageUrl(profile.bannerUrl) ? profile.bannerUrl : null;
  const safeAvatarUrl = isSafeProfileImageUrl(profile.avatarUrl) ? profile.avatarUrl : null;
  const isKookVerified = profile.verificationStatus === "VERIFIED";
  const verification = profile.kookVerifications?.[0] ?? null;
  const lastUpdatedLabel = formatLastUpdated(profile, now);
  const manualRefreshNeeded = shouldRefreshStats(profile);
  const ownerProfileId = profile.id;
  const ownerExpectedRiotId = `${profile.riotName}#${profile.riotTag}`;
  const ownerExpectedAreaId = Number(profile.chinaServerId);
  const manualCooldownActive = manualRefreshResult?.status === "cooldown" && (
    !manualRefreshResult.retryAt || new Date(manualRefreshResult.retryAt).getTime() > now
  );
  const visibleManualRefreshResult = manualRefreshResult?.status === "cooldown" &&
    !manualCooldownActive
    ? null
    : manualRefreshResult;
  const viewerCooldownActive = viewerRefreshResult?.status === "cooldown" && (
    !viewerRefreshResult.retryAt || new Date(viewerRefreshResult.retryAt).getTime() > now
  );
  const viewerRefreshActive = viewerRefreshStarting ||
    viewerRefreshResult?.status === "queued" ||
    viewerRefreshResult?.status === "refreshing";
  const snapshotStatusMessage = viewerRefreshResult && (
    (viewerRefreshResult.status === "cooldown" && viewerCooldownActive) ||
    viewerRefreshResult.status === "unavailable" ||
    viewerRefreshResult.status === "failure"
  )
    ? viewerRefreshResult.message
    : visibleManualRefreshResult &&
    visibleManualRefreshResult.status !== "success" &&
    visibleManualRefreshResult.status !== "up-to-date"
    ? visibleManualRefreshResult.message
    : statRefreshError
      ? statRefreshError
      : visibleManualRefreshResult?.status === "success"
        ? visibleManualRefreshResult.recentStatStatus === "unavailable"
          ? "Recent champion data is unavailable."
          : ""
        : "";
  const rankedRefreshActive = viewerRefreshActive || refreshingStats;
  const rankedRefreshOnCooldown = viewerCooldownActive || manualCooldownActive;
  const rankedRefreshStatusLabel = rankedRefreshActive
    ? "Refreshing ranked snapshot..."
    : rankedRefreshOnCooldown
      ? "Refresh on cooldown"
      : viewerRefreshResult?.status === "unavailable"
        ? "Refresh unavailable"
        : viewerRefreshResult?.status === "failure" || statRefreshError
          ? "Update failed"
          : viewerRefreshResult?.status === "success" || statRefreshSucceeded
            ? "Ranked snapshot updated"
            : `Updated ${lastUpdatedLabel}`;
  const showWorkerRefreshAction = Boolean(viewerRefreshResult) || (useOwnerWorkerRefresh && !manualRefreshNeeded);
  const showRankedRefreshAction = useManualRefresh || showWorkerRefreshAction;
  const rankedRefreshDisabled = useManualRefresh
    ? refreshingStats || !manualRefreshNeeded || manualCooldownActive
    : !viewerRefreshResult ||
      viewerRefreshActive ||
      viewerCooldownActive ||
      viewerRefreshResult?.status === "unavailable" ||
      viewerRefreshResult?.status === "success";
  const rankedRefreshButtonLabel = rankedRefreshActive
    ? "Refreshing..."
    : rankedRefreshOnCooldown
      ? "Cooldown"
      : isOwnerProfileRoute && !manualRefreshNeeded
        ? "Up to date"
        : viewerRefreshResult?.status === "success"
          ? "Updated"
          : viewerRefreshResult?.status === "unavailable"
            ? "Unavailable"
            : "Refresh Riot stats";

  const soloRank = formatSharedLzyumiRank(ranks.solo);
  const flexRank = formatSharedLzyumiRank(ranks.flex);
  const inhouse = inhouseData?.summary ?? null;
  const rankedQueue: RankedQueue = profileDataContext === "flex" ? "flex" : "solo";
  const selectedRankedGames = hasValidatedRankedSnapshot
    ? getRankedQueueGames(profile.lzyumiRankedGames, rankedQueue)
    : [];
  const selectedRankedChampions = getRankedQueueChampionStats(selectedRankedGames.slice(0, 10));
  const selectedRank = rankedQueue === "solo" ? soloRank : flexRank;
  const selectedRankRow = rankedQueue === "solo" ? ranks.solo : ranks.flex;
  const selectedSeasonStats = rankedQueue === "solo" ? seasonStats.solo : seasonStats.flex;

  async function requestFreshKookCode() {
    setCodeRequesting(true);
    setVerificationMessage("");
    setVerificationError("");

    try {
      const nextVerification = await requestKookVerificationCode(accessToken);
      setLoadedProfile((current) =>
        current
          ? {
              ...current,
              kookVerifications: [nextVerification],
            }
          : current,
      );
      setVerificationMessage("New KOOK verification code is ready.");
    } catch (err) {
      setVerificationError(
        err instanceof Error ? err.message : "Could not request a KOOK verification code.",
      );
    } finally {
      setCodeRequesting(false);
    }
  }

  async function manuallyRefreshLeagueData() {
    if (!accessToken) {
      setStatRefreshError("Your session expired. Please log in again.");
      return;
    }

    setRefreshingStats(true);
    setStatRefreshError("");
    setStatRefreshSucceeded(false);
    setManualRefreshResult(null);

    try {
      const { runManualLzyumiRefresh } = await loadManualProfileRefresh();
      const result = await runManualLzyumiRefresh({
        targetProfileId: ownerProfileId,
        accessToken,
        expectedRiotId: ownerExpectedRiotId,
        expectedAreaId: ownerExpectedAreaId,
      });
      setManualRefreshResult(result);

      if (result.status !== "success") {
        if (result.status === "up-to-date") {
          const current = await loadPlayerProfile(accessToken);
          if (current) setLoadedProfile(current);
          setNow(Date.now());
        }
        if (result.status === "failure") setStatRefreshError(result.message);
        return;
      }

      const refreshed = await loadPlayerProfile(accessToken);
      if (refreshed) setLoadedProfile(refreshed);
      setNow(Date.now());
      setStatRefreshSucceeded(true);
    } catch {
      setStatRefreshError(
        "League data could not be refreshed. Your previous snapshot was kept.",
      );
    } finally {
      setRefreshingStats(false);
    }
  }

  async function refreshWorkerLeagueData() {
    if (!workerTargetProfileId || !accessToken) return;
    setViewerRefreshStarting(true);
    try {
      const { startViewerLzyumiRefresh } = await loadViewerProfileRefresh();
      const result = await startViewerLzyumiRefresh({
        targetProfileId: workerTargetProfileId,
        accessToken,
        scope: workerRefreshScope,
      });
      setViewerRefreshResult(result.status === "hidden" ? null : result);
    } finally {
      setViewerRefreshStarting(false);
    }
  }

  if (layoutV2Enabled) {
    const backHref = isOwnerProfileRoute ? "/hub/dashboard" : "/hub/players";
    const backLabel = isOwnerProfileRoute ? "Dashboard" : "Players";

    return (
      <div className="space-y-6">
        <Link
          href={backHref}
          className="inline-flex items-center gap-2 text-sm font-bold text-[#aeb5da] transition hover:text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#36D7FF]"
        >
          <ArrowLeft aria-hidden="true" size={17} />
          {backLabel}
        </Link>

        {!isKookVerified && (
          <KookVerificationNotice
            code={verification?.code ?? null}
            expiresAt={verification?.expiresAt ?? null}
            requesting={codeRequesting}
            message={verificationMessage}
            error={verificationError}
            onRequestCode={requestFreshKookCode}
          />
        )}

        <section className="@container overflow-hidden rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] shadow-[0_24px_70px_rgba(0,0,0,0.42)]">
          <div className="relative h-[clamp(13rem,22vw,22rem)]">
            {safeBannerUrl ? (
              <ProfileImagePreview src={safeBannerUrl} label={`cover photo for ${profile.displayName}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={safeBannerUrl}
                  alt=""
                  className="h-full w-full object-cover"
                  style={{ objectPosition: `50% ${bannerPositionY}%` }}
                />
              </ProfileImagePreview>
            ) : (
              <div className="h-full bg-[radial-gradient(circle_at_80%_15%,rgba(72,240,223,0.32),transparent_28%),linear-gradient(135deg,#252b64,#10131f_58%,#07090f)]" />
            )}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-[#191a1f] to-transparent" />
          </div>

          <div className="grid items-start gap-y-4 px-4 pb-5 @md:px-6 @min-[54rem]:grid-cols-[fit-content(42%)_minmax(0,1fr)] @min-[54rem]:gap-x-8 @min-[72rem]:gap-x-12">
            <div className="flex min-w-0 items-start gap-3 @md:gap-5">
              <div className="relative z-10 -mt-8 flex size-24 shrink-0 items-center justify-center overflow-hidden rounded-[1.4rem] bg-[#24262d] text-3xl font-black text-white ring-[5px] ring-[#191a1f] @md:-mt-10 @md:size-36 @md:rounded-[1.65rem] @md:text-4xl">
                {safeAvatarUrl ? (
                  <ProfileImagePreview src={safeAvatarUrl} label={`profile photo for ${profile.displayName}`}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={safeAvatarUrl} alt="" className="h-full w-full bg-[#101116] object-contain" />
                  </ProfileImagePreview>
                ) : (
                  initials
                )}
              </div>

              <div className="min-w-0 pt-3 @md:pt-4">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="min-w-0 text-2xl leading-tight font-black text-white [overflow-wrap:anywhere] @md:text-3xl">
                    {profile.displayName}
                  </h1>
                  {isKookVerified && (
                    <span
                      title="KOOK verified"
                      className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-[#19d27f]/12 text-[#19d27f] ring-1 ring-[#19d27f]/35"
                    >
                      <CheckCircle2 size={17} strokeWidth={3} />
                    </span>
                  )}
                  {nationality?.code && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={`https://flagcdn.com/w40/${nationality.code.toLowerCase()}.png`}
                      alt={nationality.name}
                      title={nationality.name}
                      width={24}
                      height={17}
                      className="rounded-sm object-cover shadow-md"
                    />
                  )}
                </div>
                {showRiotId && (
                  <p className="mt-1 text-xs font-semibold text-[#aeb5da] [overflow-wrap:anywhere] @md:text-sm">
                    {profile.riotName}#{profile.riotTag}
                    {chinaServerName ? ` · ${chinaServerName}` : ""}
                  </p>
                )}
                {(profile.primaryRole || profile.secondaryRole) && (
                  <dl className="mt-2.5 flex flex-wrap gap-1.5">
                    {profile.primaryRole && <ProfileHeroRole role={profile.primaryRole} label="Primary" />}
                    {profile.secondaryRole && <ProfileHeroRole role={profile.secondaryRole} label="Secondary" />}
                  </dl>
                )}
              </div>
            </div>

            <div className="min-w-0 border-t border-white/10 pt-4 @min-[54rem]:mt-4 @min-[54rem]:border-t-0 @min-[54rem]:border-l @min-[54rem]:pt-0 @min-[54rem]:pl-7 @min-[72rem]:flex @min-[72rem]:items-center @min-[72rem]:gap-x-6">
              <dl aria-label="Player ranks" className="grid min-w-0 gap-y-2.5 @min-[24rem]:grid-cols-3 @min-[24rem]:divide-x @min-[24rem]:divide-white/10 @min-[72rem]:flex-1">
                <HeroRankSummary
                  label="ECL Rank"
                  value={inhouseLoading ? "..." : inhouse?.rank ? `#${inhouse.rank}` : "Unranked"}
                  meta={inhouseLoading ? "Loading rating" : `${inhouse?.elo ?? 800} ELO`}
                  accent="text-white"
                />
                <HeroRankSummary
                  label="Solo/Duo"
                  value={soloRank.label}
                  meta={soloRank.lp === null ? "No LP" : `${soloRank.lp} LP`}
                  accent={getSharedLzyumiTierColor(ranks.solo?.tier)}
                />
                <HeroRankSummary
                  label="Flex"
                  value={flexRank.label}
                  meta={flexRank.lp === null ? "No LP" : `${flexRank.lp} LP`}
                  accent={getSharedLzyumiTierColor(ranks.flex?.tier)}
                />
              </dl>

              <div className="mt-3 flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5 @min-[72rem]:mt-0 @min-[72rem]:max-w-44 @min-[72rem]:flex-col @min-[72rem]:items-end">
                <p
                  className="text-right text-[11px] leading-snug font-medium text-[#aeb5c8]"
                  title={snapshotStatusMessage || undefined}
                >
                  Riot · {rankedRefreshStatusLabel}
                </p>
                {showRankedRefreshAction && (
                  <button
                    type="button"
                    onClick={useManualRefresh ? manuallyRefreshLeagueData : refreshWorkerLeagueData}
                    disabled={rankedRefreshDisabled}
                    className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#0f66d8] px-3 py-1.5 text-[9px] font-black uppercase tracking-[0.08em] text-white transition hover:bg-[#247cf0] disabled:cursor-not-allowed disabled:bg-white/[0.07] disabled:text-[#6b7280]"
                  >
                    <RefreshCw aria-hidden="true" className={`h-3 w-3 ${rankedRefreshActive ? "animate-spin" : ""}`} />
                    {rankedRefreshButtonLabel}
                  </button>
                )}
              </div>
            </div>
          </div>
        </section>

        <div
          className="grid grid-cols-3 gap-1.5 rounded-2xl border border-white/[0.08] bg-[#191a1f] p-1.5"
          role="tablist"
          aria-label="Player statistics"
        >
          {([
            ["inhouse", "ECL Inhouse"],
            ["solo", "Solo/Duo"],
            ["flex", "Flex"],
          ] as const).map(([context, label]) => {
            const selected = profileDataContext === context;
            const selectedClass = context === "inhouse"
              ? "bg-[linear-gradient(90deg,rgba(91,37,115,0.9),rgba(79,24,51,0.82))] text-white ring-1 ring-[#ce54ff]/65"
              : "bg-[linear-gradient(90deg,rgba(0,112,145,0.88),rgba(0,55,92,0.82))] text-white ring-1 ring-[#36D7FF]/65";
            return (
              <button
                key={context}
                id={`profile-data-${context}-tab`}
                type="button"
                role="tab"
                aria-controls="profile-data-panel"
                aria-selected={selected}
                onClick={() => setProfileDataContext(context)}
                className={`min-h-11 rounded-xl px-2 py-2.5 text-[11px] font-black uppercase tracking-[0.04em] transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#36D7FF] sm:px-4 sm:text-sm ${selected ? selectedClass : "text-[#8f97b5] hover:bg-white/[0.04] hover:text-white"}`}
              >
                {label}
              </button>
            );
          })}
        </div>

        <section
          id="profile-data-panel"
          role="tabpanel"
          aria-labelledby={`profile-data-${profileDataContext}-tab`}
          className="space-y-5"
        >
          <div className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-4 shadow-[0_18px_54px_rgba(0,0,0,0.34)] sm:p-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#8f97b5]">
                  {profileDataContext === "inhouse" ? "Community matches · ECL rating" : `Riot ranked · ${profileDataContext === "solo" ? "Solo/Duo" : "Flex"}`}
                </p>
                <h2 className="mt-1 text-xl font-black text-white sm:text-2xl">
                  {profileDataContext === "inhouse" ? "Inhouse performance" : `${profileDataContext === "solo" ? "Solo/Duo" : "Flex"} performance`}
                </h2>
              </div>
              <p className={`text-xs font-black ${profileDataContext === "inhouse" ? "text-[#c9c2ff]" : "text-[#48f0df]"}`}>
                {profileDataContext === "inhouse"
                  ? inhouseLoading ? "Loading recorded games..." : `${inhouse?.games ?? 0} recorded games`
                  : rankedRefreshStatusLabel}
              </p>
            </div>

            {profileDataContext === "inhouse" ? (
              <div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
                <ProfileSummaryMetric label="ELO" value={inhouseLoading ? "..." : String(inhouse?.elo ?? 800)} accent="text-[#ffd84d]" />
                <ProfileSummaryMetric label="Rank" value={inhouseLoading ? "..." : inhouse?.rank ? `#${inhouse.rank}` : "-"} />
                <ProfileSummaryMetric
                  label="W / L"
                  value={inhouseLoading ? "..." : (
                    <>
                      <span className="text-[#48f0df]">{inhouse?.wins ?? 0}</span>
                      <span className="text-[#8f97b5]">–</span>
                      <span className="text-[#ff5060]">{inhouse?.losses ?? 0}</span>
                    </>
                  )}
                />
                <ProfileSummaryMetric label="Avg KDA" value={inhouseLoading ? "..." : (inhouse?.averageKda ?? 0).toFixed(2)} />
              </div>
            ) : (
              <>
                <div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
                  <ProfileSummaryMetric label="Tier" value={selectedRank.label} accent={getSharedLzyumiTierColor(selectedRankRow?.tier)} />
                  <ProfileSummaryMetric label="LP" value={selectedRank.lp === null ? "-" : String(selectedRank.lp)} accent="text-[#ffd84d]" />
                  <ProfileSummaryMetric label="Win rate" value={selectedSeasonStats ? `${selectedSeasonStats.rate.toFixed(1)}%` : "-"} accent="text-[#48f0df]" />
                  <ProfileSummaryMetric label="Games" value={selectedSeasonStats ? String(selectedSeasonStats.total) : "-"} />
                </div>

              </>
            )}
          </div>

          {profileDataContext === "inhouse" ? (
            <>
              <div className="grid gap-5 xl:grid-cols-[22rem_minmax(0,1fr)_22rem]">
                <DeferredPerformanceRadar data={inhouse?.performance ?? []} loading={inhouseLoading} />
                <InhouseStatsPanel summary={inhouse} loading={inhouseLoading} />
                <HighlightsPanel summary={inhouse} loading={inhouseLoading} />
              </div>
              {isKookVerified && profile.accountStatus === "ACTIVE" && (
                <ProfileMatchupsPanel key={profile.id} profileId={profile.id} accessToken={accessToken} />
              )}
              {showPersonalMatchPreview && (
                <InhouseMatchHistory
                  key={profile.id}
                  publicProfileId={initialProfile?.id}
                  accessToken={initialProfile ? null : accessToken}
                  data={inhouseData}
                  loading={inhouseLoading}
                />
              )}
            </>
          ) : (
            <RankedQueuePanel
              queue={rankedQueue}
              champions={selectedRankedChampions}
              games={selectedRankedGames}
            />
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {!isKookVerified && (
        <KookVerificationNotice
          code={verification?.code ?? null}
          expiresAt={verification?.expiresAt ?? null}
          requesting={codeRequesting}
          message={verificationMessage}
          error={verificationError}
          onRequestCode={requestFreshKookCode}
        />
      )}

      <section className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_24rem]">
        {/* Hero card */}
        <div className="relative overflow-hidden rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] shadow-[0_24px_70px_rgba(0,0,0,0.42)]">
          {safeBannerUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={safeBannerUrl}
              alt=""
              className="h-44 w-full object-cover"
              style={{ objectPosition: `50% ${bannerPositionY}%` }}
            />
          ) : (
            <div className="h-44 bg-[radial-gradient(circle_at_80%_15%,rgba(72,240,223,0.32),transparent_28%),linear-gradient(135deg,#252b64,#10131f_58%,#07090f)]" />
          )}
          <div className="-mt-14 flex flex-col gap-6 px-4 pb-5 sm:px-7 sm:pb-7 md:flex-row md:items-end">
            <div className="flex h-28 w-28 shrink-0 items-center justify-center overflow-hidden rounded-[1.7rem] bg-[#24262d] text-4xl font-black text-white ring-4 ring-[#191a1f] sm:h-32 sm:w-32">
              {safeAvatarUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={safeAvatarUrl} alt="" className="h-full w-full object-cover" />
              ) : (
                initials
              )}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="break-words text-3xl font-black tracking-normal text-white sm:text-4xl md:text-5xl">
                  {profile.displayName}
                </h2>
                {isKookVerified && (
                  <span
                    title="KOOK verified"
                    className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-[#19d27f]/12 text-[#19d27f] ring-1 ring-[#19d27f]/35"
                  >
                    <CheckCircle2 size={21} strokeWidth={3} />
                  </span>
                )}
                {nationality?.code && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={`https://flagcdn.com/w40/${nationality.code.toLowerCase()}.png`}
                    alt={nationality.name}
                    title={nationality.name}
                    width={28}
                    height={20}
                    className="rounded-sm object-cover shadow-md"
                  />
                )}
              </div>

              {showRiotId && (
                <p className="mt-3 break-words text-base font-bold text-[#aeb5da]">
                  Riot ID: {profile.riotName}#{profile.riotTag}
                  {chinaServerName ? ` · ${chinaServerName}` : ""}
                </p>
              )}

              {/* Role icons + rank tags */}
              <div className="mt-5 flex flex-wrap items-center gap-3">
                {/* Primary role — large icon with label */}
                {profile.primaryRole && (
                  <RoleBadge role={profile.primaryRole} label="Primary" />
                )}
                {profile.secondaryRole && (
                  <RoleBadge role={profile.secondaryRole} label="Secondary" />
                )}

                {/* Rank tags with tier-matched colors */}
                {ranks.solo && (
                  <RankTag
                    label="Solo/Duo"
                    tier={soloRank.label}
                    lp={soloRank.lp}
                    color={getSharedLzyumiTierColor(ranks.solo?.tier)}
                  />
                )}
                {ranks.flex && (
                  <RankTag
                    label="Flex"
                    tier={flexRank.label}
                    lp={flexRank.lp}
                    color={getSharedLzyumiTierColor(ranks.flex?.tier)}
                  />
                )}
                {!ranks.solo && !ranks.flex && (
                  <span className="rounded-full bg-white/[0.07] px-4 py-2 text-sm font-bold text-[#6b7280]">
                    Unranked
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        <aside className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
          <p className="text-xs font-black uppercase tracking-[0.16em] text-[#aeb5da]">
            Inhouse Record
          </p>
          <div className="mt-5 grid grid-cols-2 gap-4">
            <Metric label="ELO" value={inhouseLoading ? "..." : String(inhouse?.elo ?? 800)} accent="text-[#ffd84d]" />
            <Metric label="Rank" value={inhouseLoading ? "..." : inhouse?.rank ? `#${inhouse.rank}` : "-"} accent="text-[#ff1728]" />
            <Metric label="W/L" value={inhouseLoading ? "..." : `${inhouse?.wins ?? 0}-${inhouse?.losses ?? 0}`} />
            <Metric
              label="Avg KDA"
              value={inhouseLoading ? "..." : (inhouse?.averageKda ?? 0).toFixed(2)}
            />
          </div>
          <div className="mt-4 rounded-2xl border border-white/[0.08] bg-white/[0.04] px-4 py-3">
            <p className="text-[10px] font-black uppercase tracking-[0.14em] text-[#aeb5da]">
              Ranked stats
            </p>
            {viewerRefreshActive || refreshingStats ? (
              <p className="mt-1 text-sm font-black text-[#ffd84d] animate-pulse">Refreshing...</p>
            ) : viewerCooldownActive ? (
              <p className="mt-1 text-sm font-black text-[#ffd84d]">Refresh on cooldown</p>
            ) : viewerRefreshResult?.status === "unavailable" ? (
              <p className="mt-1 text-sm font-black text-[#ff6b6b]">Refresh unavailable</p>
            ) : viewerRefreshResult?.status === "failure" ? (
              <p className="mt-1 text-sm font-black text-[#ff6b6b]">Update failed</p>
            ) : viewerRefreshResult?.status === "success" ? (
              <p className="mt-1 text-sm font-black text-[#48f0df]">Stats updated</p>
            ) : visibleManualRefreshResult?.status === "cooldown" ? (
              <p className="mt-1 text-sm font-black text-[#ffd84d]">Refresh on cooldown</p>
            ) : visibleManualRefreshResult?.status === "unavailable" ? (
              <p className="mt-1 text-sm font-black text-[#ff6b6b]">Refresh unavailable</p>
            ) : visibleManualRefreshResult?.status === "up-to-date" ? (
              <p className="mt-1 text-sm font-black text-[#48f0df]">Up to date</p>
            ) : statRefreshError ? (
              <p className="mt-1 text-sm font-black text-[#ff6b6b]" title={statRefreshError}>Update failed</p>
            ) : statRefreshSucceeded ? (
              <p className="mt-1 text-sm font-black text-[#48f0df]">Stats updated</p>
            ) : (
              <p className="mt-1 text-lg font-black text-[#48f0df]">Updated {lastUpdatedLabel}</p>
            )}
            {snapshotStatusMessage && (
              <p className="mt-1 text-[11px] font-semibold text-[#6b7280]">
                {snapshotStatusMessage}
              </p>
            )}
            {manualCooldownActive && manualRefreshResult?.retryAt && (
              <p className="mt-2 text-[11px] font-bold text-[#ffd84d]">
                Available after {new Date(manualRefreshResult.retryAt).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}.
              </p>
            )}
            {viewerCooldownActive && viewerRefreshResult?.status === "cooldown" && viewerRefreshResult.retryAt && (
              <p className="mt-2 text-[11px] font-bold text-[#ffd84d]">
                Available after {new Date(viewerRefreshResult.retryAt).toLocaleString([], {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}.
              </p>
            )}
            {useManualRefresh && (
              <div className="mt-4 border-t border-white/[0.08] pt-4">
                <button
                  type="button"
                  onClick={manuallyRefreshLeagueData}
                  disabled={refreshingStats || !manualRefreshNeeded || manualCooldownActive}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#0f66d8] px-4 py-2.5 text-xs font-black uppercase tracking-[0.1em] text-white transition hover:bg-[#247cf0] disabled:cursor-not-allowed disabled:bg-white/[0.07] disabled:text-[#6b7280]"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`h-4 w-4 ${refreshingStats ? "animate-spin" : ""}`}
                  />
                  {refreshingStats
                    ? "Refreshing..."
                    : manualCooldownActive
                      ? "Refresh on cooldown"
                      : manualRefreshNeeded
                        ? "Refresh stats"
                        : "Up to date"}
                </button>
              </div>
            )}
            {!useManualRefresh && showWorkerRefreshAction && (
              <div className="mt-4 border-t border-white/[0.08] pt-4">
                <button
                  type="button"
                  onClick={refreshWorkerLeagueData}
                  disabled={rankedRefreshDisabled}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#0f66d8] px-4 py-2.5 text-xs font-black uppercase tracking-[0.1em] text-white transition hover:bg-[#247cf0] disabled:cursor-not-allowed disabled:bg-white/[0.07] disabled:text-[#6b7280]"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`h-4 w-4 ${viewerRefreshActive ? "animate-spin" : ""}`}
                  />
                  {viewerRefreshActive
                    ? "Refreshing..."
                    : viewerCooldownActive
                      ? "Refresh on cooldown"
                      : viewerRefreshResult?.status === "success"
                        ? "Updated"
                        : viewerRefreshResult?.status === "unavailable"
                          ? "Refresh unavailable"
                          : useOwnerWorkerRefresh && !manualRefreshNeeded
                            ? "Up to date"
                            : "Refresh stats"}
                </button>
              </div>
            )}
          </div>

        </aside>
      </section>

      <section className="grid gap-5 xl:grid-cols-[22rem_minmax(0,1fr)_22rem]">
        <DeferredPerformanceRadar data={inhouse?.performance ?? []} loading={inhouseLoading} />
        <InhouseStatsPanel summary={inhouse} loading={inhouseLoading} />
        <AwardsPanel summary={inhouse} loading={inhouseLoading} />
      </section>

      {isKookVerified && profile.accountStatus === "ACTIVE" && (
        <ProfileMatchupsPanel key={profile.id} profileId={profile.id} accessToken={accessToken} />
      )}

      <ChampionsPanel
        seasonChamps={seasonChamps}
        seasonStats={seasonStats}
        recentGames={recentGames}
      />

      {showPersonalMatchPreview && (
        <ProfileMatchHistoryPreview
          ledger={inhouseData?.lpLedger ?? null}
          loading={inhouseLoading}
        />
      )}
    </div>
  );
}

function ProfileHeroRole({ role, label }: { role: string; label: string }) {
  const normalized = normalizeHubRole(role);
  return (
    <div className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border border-[#424653] bg-[#2a2d37] px-2 py-1 text-xs leading-4">
      <dt className="text-[11px] font-medium text-[#b9c0d3]">{label}</dt>
      <dd className="inline-flex min-w-0 items-center gap-1 font-bold text-[#f0f2f7] [overflow-wrap:anywhere]">
        {normalized && <Image src={HUB_ROLE_ICONS[normalized]} alt="" width={14} height={14} className="brightness-0 invert" />}
        {normalized ? hubRoleLabel(normalized) : role}
      </dd>
    </div>
  );
}

function HeroRankSummary({
  label,
  value,
  meta,
  accent,
}: {
  label: string;
  value: string;
  meta: string;
  accent: string;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)_auto] items-baseline gap-x-2 @min-[24rem]:block @min-[24rem]:px-3 @min-[24rem]:first:pl-0 @min-[24rem]:last:pr-0 @min-[54rem]:px-5">
      <dt className="text-[10px] font-bold uppercase tracking-[0.1em] text-[#a2a9be]">{label}</dt>
      <dd className={`text-base leading-tight font-black [overflow-wrap:anywhere] @min-[24rem]:mt-1 @md:text-xl ${accent}`}>{value}</dd>
      <dd className="text-xs font-medium text-[#abb1c3] @min-[24rem]:mt-0.5">{meta}</dd>
    </div>
  );
}

function ProfileSummaryMetric({
  label,
  value,
  accent = "text-white",
}: {
  label: string;
  value: ReactNode;
  accent?: string;
}) {
  return (
    <div className="min-w-0 rounded-xl bg-white/[0.055] px-3 py-2 ring-1 ring-white/[0.06]">
      <p className="text-[9px] font-black uppercase tracking-[0.13em] text-[#aeb5da]">{label}</p>
      <p className={`mt-1 flex items-baseline gap-1 truncate text-xl font-black leading-none ${accent}`}>{value}</p>
    </div>
  );
}

function HighlightsPanel({
  summary,
  loading,
}: {
  summary: InhouseProfileData["summary"];
  loading: boolean;
}) {
  const value = (number: number | undefined) => (loading ? "..." : String(number ?? 0));
  const highlights = [
    { label: "MVP", value: value(summary?.mvps), color: "text-[#ffd84d]", bg: "bg-[#ffd84d]/10" },
    { label: "SVP", value: value(summary?.svps), color: "text-[#c0c0c0]", bg: "bg-white/[0.06]" },
    { label: "Games", value: value(summary?.games), color: "text-[#48f0df]", bg: "bg-[#48f0df]/10" },
    { label: "Current streak", value: loading ? "..." : summary?.streakLabel ?? "-", color: "text-[#ff6b6b]", bg: "bg-[#ff6b6b]/10" },
  ];

  return (
    <section className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <div className="flex items-center gap-3">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[#8b7cff]/14 text-[#c9c2ff]">
          <Crown size={24} />
        </span>
        <div>
          <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">Inhouse only</p>
          <h3 className="text-xl font-black text-white">Highlights</h3>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-3">
        {highlights.map((highlight) => (
          <div key={highlight.label} className={`rounded-2xl p-4 ${highlight.bg}`}>
            <p className="text-[10px] font-black uppercase tracking-[0.12em] text-[#aeb5da]">{highlight.label}</p>
            <p className={`mt-1 text-2xl font-black ${highlight.color}`}>{highlight.value}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

const inhouseDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

function MatchHistorySection({
  title,
  seasonTrend,
  inhouse = false,
  children,
}: {
  title: string;
  seasonTrend?: ReactNode;
  inhouse?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 overflow-hidden rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] px-5 py-5 sm:px-6">
        <div className="flex items-center gap-3">
          <span className={`flex size-11 shrink-0 items-center justify-center rounded-xl ${inhouse ? "bg-[#8b7cff]/14 text-[#c9c2ff]" : "bg-[#36d7ff]/10 text-[#36d7ff]"}`}>
            <Gamepad2 size={22} aria-hidden="true" />
          </span>
          <div>
            {inhouse && <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">Active ranked-inhouse season</p>}
            <h3 className="text-xl font-black text-white">{title}</h3>
          </div>
        </div>
        {seasonTrend}
      </header>
      {children}
    </section>
  );
}

function InhouseMatchHistory({
  data,
  loading,
  publicProfileId,
  accessToken,
}: {
  data: InhouseProfileData | null;
  loading: boolean;
  publicProfileId?: string;
  accessToken: string | null;
}) {
  const loadScoreboard = useCallback(async (statId: string, signal: AbortSignal): Promise<ProfileScoreboard> => {
    const query = new URLSearchParams({ scoreboardId: statId });
    if (publicProfileId) query.set("profileId", publicProfileId);
    const response = await fetch(`/api/hub/my-inhouse-history?${query}`, {
      signal,
      cache: "no-store",
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    });
    if (!response.ok) throw new Error(`Scoreboard request failed (${response.status})`);
    const { scoreboard } = await response.json();
    if (!Array.isArray(scoreboard?.allies) || !Array.isArray(scoreboard?.enemies)) throw new Error("Scoreboard unavailable");
    return scoreboard;
  }, [publicProfileId, accessToken]);
  const ledger = data?.lpLedger ?? null;
  const gamesById = new Map((data?.games ?? []).map(game => [game.id, game]));
  const entries: ProfileMatchHistoryEntry[] = (ledger?.entries ?? []).map(game => {
    const recorded = gamesById.get(game.id);
    return {
      id: game.id,
      isWin: game.isWin,
      championId: recorded?.championId,
      role: recorded?.role,
      dateLabel: inhouseDate.format(new Date(game.date)),
      gameLabel: game.gameLabel,
      href: inhouseMatchHref({ id: game.gameLabel, routeId: game.matchId }),
      award: game.isMVP ? "MVP" : game.isSVP ? "SVP" : null,
      kda: `${game.kills}/${game.deaths}/${game.assists}`,
      items: game.items,
      lpChange: game.lpChange,
      eloBefore: game.eloBefore,
      eloAfter: game.eloAfter,
    };
  });

  return (
    <MatchHistorySection
      title="Inhouse Match History"
      inhouse
      seasonTrend={
        !loading && ledger && (
          <div className="rounded-xl bg-black/20 px-4 py-2.5 ring-1 ring-white/[0.08]">
            <p className="text-[9px] font-black uppercase tracking-[0.14em] text-[#8f97b5]">LP trend</p>
            <p className="mt-0.5 text-sm font-black text-white">
              {ledger.startingElo} <span className="text-[#6b7280]">→</span> <span className="text-[#ffd84d]">{ledger.displayedElo}</span>
              <span className="ml-2 text-xs text-[#19d27f]">{ledger.gameLp >= 0 ? "+" : ""}{ledger.gameLp} games</span>
              {ledger.inactivityDecay > 0 && <span className="ml-2 text-xs text-[#ff6b6b]">−{ledger.inactivityDecay} inactivity</span>}
            </p>
          </div>
        )
      }
    >

      {loading ? (
        <div className="px-6 py-10 text-center text-sm font-semibold text-[#ffd84d]">
          <span className="animate-pulse">Loading inhouse history…</span>
        </div>
      ) : !ledger ? (
        <div className="px-6 py-10 text-center text-sm font-semibold text-[#6b7280]">No active season match history is available.</div>
      ) : entries.length === 0 ? (
        <div className="px-6 py-10 text-center text-sm font-semibold text-[#6b7280]">No inhouse matches recorded this season.</div>
      ) : (
        <ProfileMatchHistoryList entries={entries} label="Inhouse match history" inhouse loadScoreboard={loadScoreboard} />
      )}
    </MatchHistorySection>
  );
}

function RankedQueuePanel({
  queue,
  champions,
  games,
}: {
  queue: RankedQueue;
  champions: Array<{ id: string; plays: number; wins: number }>;
  games: LzyumiRecentGame[];
}) {
  const queueLabel = queue === "solo" ? "Solo/Duo" : "Flex";

  return (
    <>
      {champions.length > 0 && (
        <section className="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] px-5 py-4 sm:px-6">
          <h3 className="flex items-center gap-2 text-base font-black text-white">
            <Sparkles className="text-[#36d7ff]" size={18} aria-hidden="true" />
            Recent Champions
          </h3>
          <ul className="flex flex-wrap gap-2">
            {champions.map((champion) => (
              <li key={champion.id} className="flex items-center gap-2 rounded-xl bg-white/[0.04] px-2.5 py-1.5 ring-1 ring-white/[0.06]">
                <ChampionIcon id={champion.id} size={32} />
                <div>
                  <p className="text-xs font-black text-white">{champion.plays}G</p>
                  <p className="text-[10px] font-bold text-[#aeb5da]">{champion.wins}W</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <MatchHistorySection title={`${queueLabel} Match History`}>
        {games.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm font-semibold text-[#aeb5da]">No recent {queueLabel} games found.</p>
        ) : (
          <ProfileMatchHistoryList
            key={queue}
            entries={games.map(rankedHistoryEntry)}
            label={`${queueLabel} match history`}
          />
        )}
      </MatchHistorySection>
    </>
  );
}

// Roles without FILL for inhouse stats
const INHOUSE_ROLES: { key: string; label: string }[] = [
  { key: "TOP", label: "Top" },
  { key: "JGL", label: "Jungle" },
  { key: "MID", label: "Mid" },
  { key: "ADC", label: "ADC" },
  { key: "SUP", label: "Support" },
];

function InhouseStatsPanel({
  summary,
  loading,
}: {
  summary: InhouseProfileData["summary"];
  loading: boolean;
}) {
  const roleStats = INHOUSE_ROLES.map((role) => ({
    ...role,
    ...(summary?.roleStats.find((stat) => stat.role === role.key) ?? {
      pct: 0,
      winRate: 0,
      games: 0,
    }),
  }));

  return (
    <section className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-xl font-black text-white">Inhouse Stats</h3>
        <span className="rounded-full bg-white/[0.06] px-3 py-1 text-xs font-black text-[#aeb5da]">
          ECL
        </span>
      </div>

      <div className="mt-4 space-y-2">
        {roleStats.map(({ key, label, pct, winRate, games }) => (
          <div key={key} className="flex items-center gap-3">
            <RoleIcon role={key} size={18} />
            <span className="w-14 text-xs font-black text-[#d7dcff]">{label}</span>
            <div className="flex-1 overflow-hidden rounded-full bg-white/[0.06]" style={{ height: 6 }}>
              <div
                className="h-full rounded-full bg-[#ff1728]"
                style={{ width: `${pct}%`, minWidth: pct > 0 ? 4 : 0 }}
              />
            </div>
            <span className="w-8 text-right text-xs font-black text-[#ff1728]">
              {loading ? "..." : pct > 0 ? `${pct}%` : "-"}
            </span>
            <span className="w-12 text-right text-xs font-bold text-[#aeb5da]">
              {loading ? "..." : games > 0 ? `${winRate}% WR` : "-"}
            </span>
          </div>
        ))}
      </div>

      <div className="mt-4 space-y-2">
        <p className="text-xs font-black uppercase tracking-[0.14em] text-[#aeb5da]">
          Top Inhouse Champions
        </p>
        {loading ? (
          <p className="text-xs font-semibold text-[#6b7280]">Loading recorded games...</p>
        ) : summary?.topChampions.length ? (
          <div className="flex flex-wrap gap-3">
            {summary.topChampions.map((champion) => (
              <div key={champion.championId} className="flex items-center gap-2 rounded-xl bg-white/[0.04] p-2">
                <ChampionIcon id={champion.championId} size={34} />
                <div>
                  <p className="text-xs font-black text-white">{champion.games}G</p>
                  <p className="text-[10px] font-bold text-[#6b7280]">{champion.wins}W</p>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs font-semibold text-[#6b7280]">No recorded champions yet.</p>
        )}
      </div>
    </section>
  );
}

function ChampionIcon({ id, size = 56 }: { id: string | number; size?: number }) {
  return (
    <div
      className="overflow-hidden rounded-2xl bg-[#2f3568] shrink-0"
      style={{ width: size, height: size }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/lol/champions/${id}.png`}
        alt={`Champion ${id}`}
        className="h-full w-full object-cover"
        onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
      />
    </div>
  );
}

function SeasonStatsPill({
  label,
  rate,
  total,
  color,
}: {
  label: string;
  rate: number;
  total: number;
  color: string;
}) {
  return (
    <div className="flex items-center gap-2 rounded-2xl bg-white/[0.05] px-4 py-2">
      <span className="text-[10px] font-black uppercase tracking-[0.12em] text-[#6b7280]">{label}</span>
      <span className={`text-sm font-black ${color}`}>{rate.toFixed(1)}%</span>
      <span className="text-[10px] font-bold text-[#6b7280]">{total}G</span>
    </div>
  );
}

function ChampionsPanel({
  seasonChamps,
  seasonStats,
  recentGames,
}: {
  seasonChamps: SeasonChampStat[];
  seasonStats: SeasonStats;
  recentGames: LzyumiRecentGame[];
}) {
  const hasSeasonStats =
    seasonStats.kda !== null ||
    seasonStats.solo !== null ||
    seasonStats.flex !== null ||
    seasonStats.classic !== null;

  return (
    <section className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] shadow-[0_18px_54px_rgba(0,0,0,0.34)] overflow-hidden">
      <div className="grid md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-white/[0.07]">
        {/* LEFT — Season stats: most played champions */}
        <div className="p-6">
          <div className="flex items-center gap-3 mb-5">
            <Sparkles className="text-[#ff1728]" size={20} />
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">
                ECL.GG snapshot · Recent games
              </p>
              <h2 className="text-lg font-black text-white">Recent Champions</h2>
            </div>
          </div>

          {seasonChamps.length === 0 ? (
            <p className="text-sm font-semibold text-[#aeb5da]">
              No champion data available.
            </p>
          ) : (
            <div className="flex flex-wrap gap-3">
              {seasonChamps.map((champ) => (
                <div key={champ.id} className="flex flex-col items-center gap-1">
                  <ChampionIcon id={champ.id} size={52} />
                  <p className="text-[10px] font-bold text-[#6b7280]">{champ.plays}G</p>
                </div>
              ))}
            </div>
          )}

          {/* Season stats row */}
          {hasSeasonStats && (
            <div className="mt-5 flex flex-wrap gap-2">
              {seasonStats.kda !== null && (
                <div className="flex items-center gap-2 rounded-2xl bg-white/[0.05] px-4 py-2">
                  <span className="text-[10px] font-black uppercase tracking-[0.12em] text-[#6b7280]">KDA</span>
                  <span className="text-sm font-black text-[#ffd84d]">{seasonStats.kda.toFixed(2)}</span>
                </div>
              )}
              {seasonStats.solo && (
                <SeasonStatsPill
                  label="Solo/Duo"
                  rate={seasonStats.solo.rate}
                  total={seasonStats.solo.total}
                  color="text-[#4fc3a1]"
                />
              )}
              {seasonStats.flex && (
                <SeasonStatsPill
                  label="Flex"
                  rate={seasonStats.flex.rate}
                  total={seasonStats.flex.total}
                  color="text-[#7ec8e3]"
                />
              )}
              {seasonStats.classic && (
                <SeasonStatsPill
                  label="Classic"
                  rate={seasonStats.classic.rate}
                  total={seasonStats.classic.total}
                  color="text-[#aeb5da]"
                />
              )}
            </div>
          )}
        </div>

        {/* RIGHT — Recent 10 ranked games */}
        <div className="p-6">
          <div className="flex items-center gap-3 mb-5">
            <BarChart3 className="text-[#ff1728]" size={20} />
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">
                ECL.GG snapshot · Ranked queues
              </p>
              <h2 className="text-lg font-black text-white">Reported Games</h2>
            </div>
          </div>

          {recentGames.length === 0 ? (
            <p className="text-sm font-semibold text-[#aeb5da]">
              No recent ranked games found.
            </p>
          ) : (
            <div className="flex flex-wrap gap-3">
              {recentGames.map((game, i) => {
                const champId = game.championId ?? "0";
                const isWin = game.isWin === 1;
                const isMvp = game.wasMvp === "mvp";
                const isSvp = game.wasSvp === "svp";
                const title = game.title ?? "";
                const mode = title.startsWith("单双") ? "Solo" : title.startsWith("灵活") ? "Flex" : "Ranked";
                const role = parseRecentGameRole(game.titleTime) ?? parseRoleFromTitleTime(game.titleTime);
                return (
                  <div key={i} className="flex flex-col items-center gap-1">
                    <div className="relative">
                      <ChampionIcon id={champId} size={52} />
                      <span
                        className={`absolute -bottom-1 -right-1 h-4 w-4 rounded-full border-2 border-[#191a1f] ${isWin ? "bg-[#48f0df]" : "bg-[#ff1728]"}`}
                      />
                      {(isMvp || isSvp) && (
                        <span className="absolute -top-1 -left-1 rounded-full bg-[#ffd84d] px-1 text-[8px] font-black text-black">
                          {isMvp ? "MVP" : "SVP"}
                        </span>
                      )}
                    </div>
                    {/* Role icon or mode label */}
                    {role ? (
                      <RoleIcon role={role} size={14} />
                    ) : (
                      <p className="text-[9px] font-bold text-[#6b7280]">{mode}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function ProfileMatchHistoryPreview({
  ledger,
  loading,
}: {
  ledger: InhouseProfileData["lpLedger"];
  loading: boolean;
}) {

  function formatDate(iso: string) {
    const d = new Date(iso);
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  }

  return (
    <section className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <div className="mb-5 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <BarChart3 className="text-[#ff1728]" size={24} />
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">
              Verifiable Season Ledger
            </p>
            <h2 className="text-xl font-black text-white">LP Tracker</h2>
          </div>
        </div>
        <Link
          href="/hub/inhouses"
          className="rounded-xl bg-white/[0.05] px-4 py-2 text-xs font-black text-[#aeb5da] transition hover:bg-white/[0.09]"
        >
          View all →
        </Link>
      </div>

      {loading ? (
        <div className="rounded-[1.2rem] border border-white/[0.08] bg-black/20 px-6 py-8 text-center">
          <p className="animate-pulse text-sm font-semibold text-[#ffd84d]">Loading…</p>
        </div>
      ) : !ledger ? (
        <div className="rounded-[1.2rem] border border-white/[0.08] bg-black/20 px-6 py-8 text-center">
          <p className="text-sm font-semibold text-[#6b7280]">No active season ledger is available.</p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-4">
            <LedgerValue label="Season start" value={ledger.startingElo} />
            <LedgerValue label="Game LP" value={ledger.gameLp} signed />
            <LedgerValue label="Inactivity" value={-ledger.inactivityDecay} signed />
            <LedgerValue label="Current LP" value={ledger.displayedElo} accent />
          </div>
          <p className="text-xs font-semibold text-[#8f97b5]">
            {ledger.startingElo} {ledger.gameLp >= 0 ? "+" : "−"} {Math.abs(ledger.gameLp)} game LP {ledger.inactivityDecay > 0 ? `− ${ledger.inactivityDecay} inactivity` : "− 0 inactivity"} = <span className="font-black text-[#ffd84d]">{ledger.displayedElo} LP</span>
          </p>
          {ledger.entries.length === 0 ? (
            <div className="rounded-[1.2rem] border border-white/[0.08] bg-black/20 px-6 py-8 text-center">
              <p className="text-sm font-semibold text-[#6b7280]">No inhouse matches recorded this season.</p>
            </div>
          ) : (
            <div className="max-h-[34rem] overflow-auto rounded-[1.2rem] border border-white/[0.08]">
              <table className="w-full min-w-[48rem] text-sm">
            <thead>
              <tr className="sticky top-0 z-10 border-b border-white/[0.08] bg-[#1d1e24]">
                <th className="px-4 py-3 text-left text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">Game</th>
                <th className="px-4 py-3 text-left text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">Date</th>
                <th className="px-4 py-3 text-left text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">Result</th>
                <th className="px-4 py-3 text-left text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">KDA</th>
                <th className="px-4 py-3 text-right text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">LP</th>
                <th className="px-4 py-3 text-right text-[10px] font-black uppercase tracking-[0.14em] text-[#6b7280]">Before → After</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {ledger.entries.map((g) => (
                <tr key={g.id} className="transition hover:bg-white/[0.03]">
                  <td className="px-4 py-3 font-black text-[#d7dcff]">
                    <Link className="underline decoration-white/20 underline-offset-4 hover:text-white" href={inhouseMatchHref({ id: g.gameLabel, routeId: g.matchId })}>
                      {g.gameLabel}
                    </Link>
                    {g.isMVP && <span className="ml-2 rounded-full bg-[#ffd84d] px-1.5 py-0.5 text-[9px] font-black text-black">MVP</span>}
                    {g.isSVP && <span className="ml-2 rounded-full bg-[#aeb5da] px-1.5 py-0.5 text-[9px] font-black text-black">SVP</span>}
                  </td>
                  <td className="px-4 py-3 text-[#6b7280]">{formatDate(g.date)}</td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2.5 py-1 text-[10px] font-black ${g.isWin ? "bg-[#48f0df]/10 text-[#48f0df]" : "bg-[#ff1728]/10 text-[#ff1728]"}`}>
                      {g.isWin ? "WIN" : "LOSS"}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-bold text-[#c6ccd8]">{g.kills}/{g.deaths}/{g.assists}</td>
                  <td className="px-4 py-3 text-right font-black">
                    <span className={g.lpChange >= 0 ? "text-[#19d27f]" : "text-[#ff6b6b]"}>
                      {g.lpChange >= 0 ? "+" : ""}{g.lpChange}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right font-black text-[#ffd84d]">
                    {typeof g.eloBefore === "number" && typeof g.eloAfter === "number"
                      ? `${g.eloBefore} → ${g.eloAfter}`
                      : "Unavailable"}
                  </td>
                </tr>
              ))}
            </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function LedgerValue({
  label,
  value,
  signed = false,
  accent = false,
}: {
  label: string;
  value: number;
  signed?: boolean;
  accent?: boolean;
}) {
  return (
    <div className="rounded-xl border border-white/[0.08] bg-black/20 px-4 py-3">
      <p className="text-[9px] font-black uppercase tracking-[0.14em] text-[#6b7280]">{label}</p>
      <p className={`mt-1 text-lg font-black ${accent ? "text-[#ffd84d]" : value < 0 ? "text-[#ff6b6b]" : "text-white"}`}>
        {signed && value > 0 ? "+" : ""}{value}
      </p>
    </div>
  );
}

function EmptyProfile({
  title,
  description,
  actionHref,
  actionLabel,
  onAction,
}: {
  title: string;
  description: string;
  actionHref?: string;
  actionLabel: string;
  onAction?: () => void;
}) {
  return (
    <section className="rounded-[1.7rem] border border-dashed border-white/[0.14] bg-[#191a1f] p-10 text-center shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <UserCircle className="mx-auto text-[#ff1728]" size={38} />
      <h2 className="mt-5 text-2xl font-black text-white">{title}</h2>
      <p className="mx-auto mt-3 max-w-2xl text-sm font-semibold leading-6 text-[#aeb5da]">
        {description}
      </p>
      {actionHref ? (
        <Link
          href={actionHref}
          className="mt-7 inline-flex rounded-2xl bg-[#ff1728] px-5 py-3 text-sm font-black text-white transition hover:bg-[#d91524]"
        >
          {actionLabel}
        </Link>
      ) : (
        <button
          type="button"
          onClick={onAction}
          className="mt-7 inline-flex rounded-2xl bg-[#ff1728] px-5 py-3 text-sm font-black text-white transition hover:bg-[#d91524]"
        >
          {actionLabel}
        </button>
      )}
    </section>
  );
}

function KookVerificationNotice({
  code,
  expiresAt,
  requesting,
  message,
  error,
  onRequestCode,
}: {
  code: string | null;
  expiresAt: string | null;
  requesting: boolean;
  message: string;
  error: string;
  onRequestCode: () => void;
}) {
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    const refresh = () => setNowMs(Date.now());
    const initialRefresh = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 1000);
    return () => {
      window.clearTimeout(initialRefresh);
      window.clearInterval(interval);
    };
  }, []);
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const isExpired = nowMs > 0 && Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
  const expiryLabel =
    expiresAt && Number.isFinite(expiresAtMs)
      ? new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(expiresAtMs))
      : null;
  const usableCode = code && !isExpired ? code : null;

  return (
    <section className="rounded-[1.4rem] border border-[#ffd84d]/35 bg-[#2a2110] p-5 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-black uppercase tracking-[0.16em] text-[#ffd84d]">
            KOOK verification required
          </p>
          <h2 className="mt-2 text-2xl font-black text-white">
            Your profile is hidden until KOOK is linked.
          </h2>
          <div className="mt-4 grid gap-2 text-sm font-semibold leading-6 text-[#f2dfad]">
            <p>1. Open KOOK and message the ECL verification bot.</p>
            <p>
              2. Send your code:
              <span className="ml-2 inline-flex rounded-lg border border-[#ffd84d]/35 bg-black/25 px-2 py-1 font-black tracking-[0.12em] text-white">
                {usableCode ?? "Request a fresh code"}
              </span>
            </p>
            <p>3. Return to the Hub after the bot confirms your account.</p>
          </div>
          {expiryLabel && (
            <p className="mt-3 text-xs font-bold text-[#cdbf95]">
              {isExpired ? "This code expired" : "Code expires"} {expiryLabel}.
            </p>
          )}
          {message && <p className="mt-3 text-sm font-bold text-[#ffd84d]">{message}</p>}
          {error && <p className="mt-3 text-sm font-bold text-red-200">{error}</p>}
        </div>

        <div className="shrink-0">
          <button
            type="button"
            onClick={onRequestCode}
            disabled={requesting}
            className="w-full rounded-xl bg-[#ff1728] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] text-white transition hover:bg-[#d91524] disabled:cursor-not-allowed disabled:opacity-60 lg:w-auto"
          >
            {requesting ? "Preparing code..." : usableCode ? "Refresh code" : "Get KOOK code"}
          </button>
          <Link
            href="/hub/settings"
            className="mt-3 block rounded-xl border border-white/10 px-5 py-3 text-center text-sm font-black uppercase tracking-[0.12em] text-white transition hover:border-[#ffd84d]/45"
          >
            Profile settings
          </Link>
        </div>
      </div>
    </section>
  );
}

function DeferredPerformanceRadar({
  data,
  loading,
}: {
  data: Array<{ label: string; value: number }>;
  loading: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible) return;
    const container = containerRef.current;
    if (!container) return;
    if (typeof IntersectionObserver === "undefined") {
      const timeout = window.setTimeout(() => setVisible(true), 0);
      return () => window.clearTimeout(timeout);
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [visible]);

  return (
    <div ref={containerRef}>
      {visible ? (
        <ProfilePerformanceRadar data={data} loading={loading} />
      ) : (
        <section
          className="min-h-[22rem] rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]"
          aria-label="Performance radar loads when it approaches the viewport"
        >
          <div className="h-14 w-52 animate-pulse rounded-2xl bg-white/[0.05]" />
          <div className="mt-6 h-56 animate-pulse rounded-2xl bg-white/[0.035]" />
        </section>
      )}
    </div>
  );
}

function AwardsPanel({
  summary,
  loading,
}: {
  summary: InhouseProfileData["summary"];
  loading: boolean;
}) {
  const value = (number: number | undefined) => (loading ? "..." : String(number ?? 0));
  const awards = [
    { label: "MVP", value: value(summary?.mvps), color: "text-[#ffd84d]", bg: "bg-[#ffd84d]/10" },
    { label: "SVP", value: value(summary?.svps), color: "text-[#c0c0c0]", bg: "bg-white/[0.06]" },
    { label: "Wins", value: value(summary?.wins), color: "text-[#19d27f]", bg: "bg-[#19d27f]/10" },
    { label: "Current Streak", value: loading ? "..." : summary?.streakLabel ?? "-", color: "text-[#ff6b6b]", bg: "bg-[#ff6b6b]/10" },
  ];

  return (
    <section className="rounded-[1.7rem] border border-white/[0.08] bg-[#191a1f] p-6 shadow-[0_18px_54px_rgba(0,0,0,0.34)]">
      <div className="flex items-center gap-3">
        <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#8b7cff]/14 text-[#c9c2ff]">
          <Crown size={27} />
        </span>
        <div>
          <p className="text-[10px] font-black uppercase tracking-[0.16em] text-[#6b7280]">
            Inhouse Only
          </p>
          <h3 className="text-xl font-black text-white">Awards</h3>
        </div>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-3">
        {awards.map(({ label, value, color, bg }) => (
          <div key={label} className={`rounded-2xl ${bg} p-4`}>
            <p className="text-[10px] font-black uppercase tracking-[0.14em] text-[#aeb5da]">
              {label}
            </p>
            <p className={`mt-1 text-3xl font-black ${color}`}>{value}</p>
          </div>
        ))}
      </div>
      <p className="mt-4 text-xs font-semibold text-[#6b7280]">
        Populated from ECL inhouse match records.
      </p>
    </section>
  );
}

const ROLE_ICON_MAP: Record<string, string> = {
  TOP: "/lol/roles/top.png",
  JGL: "/lol/roles/jungle.png",
  MID: "/lol/roles/mid.png",
  ADC: "/lol/roles/bot.png",
  SUP: "/lol/roles/support.png",
  FILL: "/lol/roles/fill.png",
};

function RoleIcon({ role, size = 20 }: { role: string; size?: number }) {
  const src = ROLE_ICON_MAP[role?.toUpperCase()];
  if (!src) return null;
  return (
    <Image
      src={src}
      alt={role}
      width={size}
      height={size}
      className="shrink-0 object-contain"
      style={{ filter: "brightness(0) invert(1)" }}
    />
  );
}

/** Large role badge for the hero card — icon + label pill */
function RoleBadge({ role, label }: { role: string; label: string }) {
  const src = ROLE_ICON_MAP[role.toUpperCase()];
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/[0.08] ring-1 ring-white/[0.12]">
        {src && (
          <Image
            src={src}
            alt={role}
            width={28}
            height={28}
            className="object-contain"
            style={{ filter: "brightness(0) invert(1)" }}
          />
        )}
      </div>
      <span className="text-[10px] font-black uppercase tracking-[0.12em] text-[#6b7280]">{label}</span>
    </div>
  );
}

/** Rank tag with tier-matched color */
function RankTag({
  label,
  tier,
  lp,
  color,
}: {
  label: string;
  tier: string;
  lp: number | null;
  color: string;
}) {
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div className={`rounded-2xl bg-white/[0.06] px-4 py-2 ring-1 ring-white/[0.08]`}>
        <p className="text-[10px] font-black uppercase tracking-[0.12em] text-[#6b7280]">{label}</p>
        <p className={`text-base font-black ${color}`}>{tier}</p>
        {lp !== null && (
          <p className="text-[10px] font-bold text-[#6b7280]">{lp} LP</p>
        )}
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  accent = "text-white",
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="rounded-2xl bg-white/[0.05] p-4">
      <p className="text-xs font-black uppercase tracking-[0.14em] text-[#aeb5da]">
        {label}
      </p>
      <p className={`mt-2 text-3xl font-black ${accent}`}>{value}</p>
    </div>
  );
}
