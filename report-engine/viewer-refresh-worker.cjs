"use strict";

class ViewerRefreshWorkerError extends Error {
  constructor(message, terminalCode = "PROVIDER_UNAVAILABLE") {
    super(message);
    this.name = "ViewerRefreshWorkerError";
    this.terminalCode = terminalCode;
  }
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function riotIdKey(value) {
  const normalized = clean(value).normalize("NFKC");
  const marker = normalized.lastIndexOf("#");
  if (marker <= 0 || marker === normalized.length - 1) return "";
  return `${normalized.slice(0, marker).trim().toLocaleLowerCase()}#${normalized.slice(marker + 1).trim().toLocaleLowerCase()}`;
}

function validateViewerRefreshClaim(value) {
  const job = record(value);
  const target = record(job?.target);
  if (
    !job ||
    !clean(job.id) ||
    !/^[0-9a-f]{64}$/i.test(clean(job.leaseToken)) ||
    !target ||
    !clean(target.profileId) ||
    !clean(target.riotName) ||
    !clean(target.riotTag) ||
    !Number.isSafeInteger(target.chinaServerId) ||
    target.chinaServerId <= 0 ||
    !clean(target.openId) ||
    !(typeof target.expectedLastLookupAt === "string" || target.expectedLastLookupAt === null)
  ) {
    throw new ViewerRefreshWorkerError("The viewer refresh claim is malformed.", "INTERNAL_ERROR");
  }
  return job;
}

function optionalString(source, key) {
  return typeof source?.[key] === "string" ? source[key] : undefined;
}

function optionalNumber(source, key) {
  return typeof source?.[key] === "number" && Number.isFinite(source[key])
    ? source[key]
    : undefined;
}

function compact(source) {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined));
}

function projectGame(value) {
  const game = record(value);
  const gameId = clean(game?.gameId);
  if (!gameId) {
    throw new ViewerRefreshWorkerError("The provider returned malformed history.");
  }
  return compact({
    gameId,
    championId:
      typeof game.championId === "string" || typeof game.championId === "number"
        ? game.championId
        : undefined,
    isWin: optionalNumber(game, "isWin"),
    wasMvp: optionalString(game, "wasMvp"),
    wasSvp: optionalString(game, "wasSvp"),
    title: optionalString(game, "title"),
    titleTime: optionalString(game, "titleTime"),
  });
}

function projectGames(value) {
  if (!Array.isArray(value) || value.length > 20) {
    throw new ViewerRefreshWorkerError("The provider returned malformed history.");
  }
  return value.map(projectGame);
}

function projectRanks(value) {
  if (!Array.isArray(value)) {
    throw new ViewerRefreshWorkerError("The provider returned malformed rank data.");
  }
  return value.slice(0, 8).map((entry) => {
    const row = record(entry);
    if (!row) throw new ViewerRefreshWorkerError("The provider returned malformed rank data.");
    return compact({
      type: optionalString(row, "type"),
      tier: optionalString(row, "tier"),
      winPoint: optionalNumber(row, "winPoint"),
      wins: optionalNumber(row, "wins"),
      losses: optionalNumber(row, "losses"),
      total: optionalNumber(row, "total"),
      rate: optionalNumber(row, "rate"),
    });
  });
}

function projectProfile(value, identity) {
  const profile = record(value);
  const battleInfo = record(profile?.battleInfo);
  if (!profile || !battleInfo) {
    throw new ViewerRefreshWorkerError("The provider returned a malformed profile.");
  }
  return {
    code: 1,
    battleInfo: {
      nameInfoNew: identity.resolvedRiotId,
      openId: identity.openId,
      areaId: identity.areaId,
      mapOneInfoList: projectRanks(battleInfo.mapOneInfoList),
    },
    data: projectGames(profile.data),
  };
}

function projectHistory(value) {
  const history = record(value);
  if (!history || Number(history.code) !== 1) {
    throw new ViewerRefreshWorkerError("The provider queue is unavailable.");
  }
  return { code: 1, data: projectGames(history.data) };
}

function projectRecent(value) {
  const outcome = record(value);
  if (outcome?.status !== "available") {
    return { status: "unavailable", reason: "network-rejected" };
  }
  const response = record(outcome.value);
  const data = record(response?.data);
  const recentState = record(data?.recentState);
  if (!response || Number(response.code) !== 1 || !data || !recentState) {
    return { status: "unavailable", reason: "malformed" };
  }
  const champions = Array.isArray(recentState.common_use_champions)
    ? recentState.common_use_champions.slice(0, 32).map((value) => {
        const champion = record(value);
        return compact({
          key: optionalNumber(champion, "key"),
          value: optionalNumber(champion, "value"),
        });
      }).filter((entry) => Number.isFinite(entry.key) && Number.isFinite(entry.value))
    : [];
  return {
    status: "available",
    value: {
      code: 1,
      data: {
        recentState: compact({
          kda: optionalNumber(recentState, "kda"),
          common_use_champions: champions,
        }),
      },
    },
  };
}

function projectViewerRefreshSnapshot(job, providerResult) {
  const claim = validateViewerRefreshClaim(job);
  const provider = record(providerResult);
  const expectedRiotId = `${claim.target.riotName}#${claim.target.riotTag}`;
  const resolvedRiotId = clean(provider?.resolvedRiotId);
  const areaId = Number(provider?.areaId);
  const openId = clean(provider?.openId);
  if (
    !provider ||
    riotIdKey(resolvedRiotId) !== riotIdKey(expectedRiotId) ||
    areaId !== claim.target.chinaServerId ||
    openId !== claim.target.openId
  ) {
    throw new ViewerRefreshWorkerError(
      "The provider resolved a different identity.",
      "IDENTITY_MISMATCH",
    );
  }

  const queues = record(provider.queues);
  const solo = record(queues?.SOLO_DUO);
  const flex = record(queues?.FLEX);
  if (solo?.status !== "available" || flex?.status !== "available") {
    throw new ViewerRefreshWorkerError("The provider queue history is unavailable.");
  }

  return {
    ...(provider.observedAt !== undefined ? { observedAt: provider.observedAt } : {}),
    profileResponse: projectProfile(provider.profile, {
      resolvedRiotId,
      areaId,
      openId,
    }),
    soloResponse: projectHistory(solo.value),
    flexResponse: projectHistory(flex.value),
    recentStat: projectRecent(provider.recent),
  };
}

function failureTerminalCode(error) {
  if (error instanceof ViewerRefreshWorkerError) return error.terminalCode;
  return clean(error?.code).toLowerCase() === "identity_mismatch"
    ? "IDENTITY_MISMATCH"
    : "PROVIDER_UNAVAILABLE";
}

async function finalizeWithReplay(finalize, input) {
  try {
    return await finalize(input);
  } catch (error) {
    const status = Number(error?.response?.status);
    if (Number.isInteger(status) && status > 0 && status < 500) throw error;
    return finalize(input);
  }
}

async function processViewerRefreshJob({ job, lookupProvider, finalize, onFailure = () => {} }) {
  const claim = validateViewerRefreshClaim(job);
  let stage = "lookup";
  let snapshot;
  try {
    const providerResult = await lookupProvider({
      riotId: `${claim.target.riotName}#${claim.target.riotTag}`,
      areaId: claim.target.chinaServerId,
    });
    stage = "projection";
    snapshot = projectViewerRefreshSnapshot(claim, providerResult);
  } catch (error) {
    onFailure(stage, error);
    return finalizeWithReplay(finalize, {
      jobId: claim.id,
      leaseToken: claim.leaseToken,
      outcome: {
        status: "FAILED",
        terminalCode: failureTerminalCode(error),
      },
    });
  }

  return finalizeWithReplay(finalize, {
    jobId: claim.id,
    leaseToken: claim.leaseToken,
    outcome: {
      status: "SUCCEEDED",
      expectedTarget: claim.target,
      snapshot,
    },
  });
}

module.exports = {
  ViewerRefreshWorkerError,
  failureTerminalCode,
  finalizeWithReplay,
  processViewerRefreshJob,
  projectViewerRefreshSnapshot,
  validateViewerRefreshClaim,
};
