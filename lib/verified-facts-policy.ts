// Static server deployment selectors. Unknown values cannot re-enable a legacy read.
export function allowsCompatibilityRead() {
  return (process.env.ECL_FACTS_COMPATIBILITY || "legacy") === "legacy";
}

export function unsupportedRead() {
  return Response.json(
    { code: "CAPABILITY_UNAVAILABLE", message: "This player data operation is unavailable." },
    { status: 503, headers: { "Cache-Control": "private, no-store" } },
  );
}
