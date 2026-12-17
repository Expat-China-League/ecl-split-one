// Static server deployment selectors. Unknown values cannot re-enable a legacy read.
export function allowsCompatibilityRead() {
  return (process.env.ECL_FACTS_COMPATIBILITY || "legacy") === "legacy";
}

// Decide before acquiring queue work. A disabled reader is a deployment
// choice and must never count as a failed refresh for a player.
export function allowsProfileRefresh() {
  return allowsCompatibilityRead() || process.env.ECL_FACTS_SCHEDULED_SOURCE === "verified";
}

export function unsupportedRead() {
  return Response.json(
    { code: "CAPABILITY_UNAVAILABLE", message: "This player data operation is unavailable." },
    { status: 503, headers: { "Cache-Control": "private, no-store" } },
  );
}
