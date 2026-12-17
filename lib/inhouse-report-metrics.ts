type PlayerMetrics = {
  goldEarned?: unknown;
  totalDamageDealt?: unknown;
  echartsMap?: { goldEarned?: unknown; totalDamageDealt?: unknown };
};

function units(exact: unknown, fallback: unknown) {
  // The chart contains whole units. A displayed value can be rounded in
  // thousands even when it happens to be an integer. Zero is a real value.
  const n = typeof exact === "string" && /^\d+$/.test(exact) ? Number(exact) : exact;
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) return n;
  // Older prepared reports can supply only full-unit numeric fields.
  // Keep their original conversion and never guess a scale from magnitude.
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback >= 0 && fallback <= 2_147_483_647
    ? Math.floor(fallback) : 0;
}

export function reportMetrics(player: PlayerMetrics) {
  return {
    gold: units(player.echartsMap?.goldEarned, player.goldEarned),
    damage: units(player.echartsMap?.totalDamageDealt, player.totalDamageDealt),
  };
}

export function reportTeamGold(players: PlayerMetrics[]) {
  const total = players.reduce((sum, player) => sum + reportMetrics(player).gold, 0);
  return total <= 2_147_483_647 ? total : null;
}
