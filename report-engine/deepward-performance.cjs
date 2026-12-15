"use strict";

const recentFields = ["play_times", "win_times", "kill_30days", "death_30days", "assist_30days", "kda", "daysRate"];
const careerFields = [
  "highest_game_score", "kda", "longest_game_num", "max_consecutive_wins", "most_assists_num",
  "most_damage_num", "most_damage_taken_num", "most_gold_earned_num", "most_kills_num",
  "most_minions_kill_num", "most_spree_kills_num", "most_turrets_kill_num", "shortest_game_num",
  "total_assists", "total_god_likes", "total_kills", "total_mvp_times", "total_penta_kills",
  "total_quadra_kills", "total_svp_times", "total_triple_kills", "total_ward_placed",
];

function numericFields(source, names) {
  return Object.fromEntries(names.flatMap((key) => {
    const raw = source?.[key];
    const value = typeof raw === "string" && /^\d{1,10}(?:\.\d{1,10})?$/.test(raw.trim()) ? Number(raw) : raw;
    if (!Number.isFinite(value) || value < 0 || value > 2147483647) return [];
    if (!Number.isInteger(value) && !["kda", "daysRate", "highest_game_score"].includes(key)) return [];
    return [[key, value]];
  }));
}

function projectPerformance(value) {
  const recent = numericFields(value?.recent, recentFields);
  const career = numericFields(value?.career, careerFields);
  if (!Object.keys(recent).length && !Object.keys(career).length) return null;
  return {
    ...(Object.keys(recent).length ? { recent } : {}),
    ...(Object.keys(career).length ? { career } : {}),
  };
}

// The authenticated history page already requests these summaries while resolving the player.
// Keep only results tied to that exact provider identity for the duration of one lookup.
function observeRankedPerformance(page, referer, areaId) {
  const origin = new URL(referer).origin;
  const responses = new Map();
  function observe(response) {
    if (!response.ok() || response.request().method() !== "GET") return;
    const url = new URL(response.url());
    if (url.origin !== origin || url.pathname !== "/lzyumi/lol/info/getPlayerRecentStat") return;
    const openId = url.searchParams.get("openId");
    if (!openId || url.searchParams.getAll("openId").length !== 1 || openId.length > 256 || responses.has(openId)) return;
    if (url.searchParams.getAll("areaId").some(value => Number(value) !== areaId)) return;
    const reading = response.json().then((body) => {
      const data = body?.data;
      if (String(body?.code) !== "1" || !data) return null;
      if ([body, data, data.recentState, data.gameCareer].some(scope =>
        (scope?.openId != null && scope.openId !== openId) ||
        (scope?.areaId != null && Number(scope.areaId) !== areaId))) return null;
      return projectPerformance({ recent: data.recentState, career: data.gameCareer });
    }).catch(() => null);
    responses.set(openId, reading);
  }
  page.on("response", observe);
  return {
    async read(openId) {
      const reading = responses.get(openId);
      if (!reading) return null;
      let timer;
      try {
        return await Promise.race([reading, new Promise(resolve => { timer = setTimeout(() => resolve(null), 1200); })]);
      } finally { clearTimeout(timer); }
    },
    close() {
      page.off("response", observe);
      responses.clear();
    },
  };
}

module.exports = { observeRankedPerformance, projectPerformance };
