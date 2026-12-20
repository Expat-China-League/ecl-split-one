import { NextResponse } from "next/server";

// Same-origin GET requests and non-browser callers may omit Origin. Neither
// request header substitutes for authenticating the account or admin session.
export function rejectForeignProfileRequest(request: Request) {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if ((origin !== null && origin !== new URL(request.url).origin) ||
      (site !== null && site !== "same-origin")) {
    return privateProfileJson({ message: "Forbidden" }, 403);
  }
  return null;
}

export function privateProfileJson<T>(body: T, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}
