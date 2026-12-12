import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import test from "node:test";

import {
  runStoredProfileRefreshFlow,
  selectImplicitProfileRefreshCandidate,
} from "../components/account/player-profile-refresh";

type TestProfile = {
  id: string;
  rank: string;
  lzyumiLastLookupAt: string;
  recent: string | null;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createFlowState() {
  return {
    profile: null as TestProfile | null,
    ready: false,
    refreshing: false,
    error: "",
    successCount: 0,
    endCount: 0,
  };
}

function callbacks(state: ReturnType<typeof createFlowState>) {
  return {
    onStoredProfile(profile: TestProfile | null) {
      state.profile = profile;
    },
    onReady() {
      state.ready = true;
    },
    onLoadError(error: unknown) {
      state.error = error instanceof Error ? error.message : "load failed";
    },
    onRefreshStart() {
      state.refreshing = true;
      state.error = "";
    },
    onRefreshSkipped() {
      state.refreshing = false;
    },
    onRefreshSuccess(profile: TestProfile) {
      state.profile = profile;
      state.successCount += 1;
    },
    onRefreshError(error: unknown) {
      state.error = error instanceof Error ? error.message : "refresh failed";
    },
    onRefreshEnd() {
      state.refreshing = false;
      state.endCount += 1;
    },
  };
}

test("the owner refresh card uses concise player-facing copy", async () => {
  const source = await readFile(
    new URL("../components/account/PlayerProfileView.tsx", import.meta.url),
    "utf8",
  );

  assert.match(source, />\s*Ranked stats\s*</);
  assert.match(source, /Updated \{lastUpdatedLabel\}/);
  assert.match(source, /\? "Refreshing\.\.\."/);
  assert.match(source, /\? "Refresh stats"/);
  assert.match(source, /: "Up to date"/);
  assert.doesNotMatch(source, /League snapshot/);
  assert.doesNotMatch(source, /This sends a fixed ECL\.GG request/);
});

test("the owner route passes independent server-side worker and permit flags", async (t) => {
  const previousPermit = process.env.LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED;
  const previousWorker = process.env.LZYUMI_OWNER_WORKER_REFRESH_ENABLED;
  // The route test runs directly in Node, outside Next's CSS module loader.
  const loader = createRequire(import.meta.url);
  const css = loader.resolve("../components/account/ProfileMatchHistoryList.module.css");
  const previousCss = loader.cache[css];
  loader.cache[css] = new Module(css);
  t.after(() => {
    if (previousCss) loader.cache[css] = previousCss;
    else delete loader.cache[css];
  });
  const { default: MyProfilePage } = await import("../app/(hub)/hub/me/page");

  try {
    process.env.LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED = "true";
    process.env.LZYUMI_OWNER_WORKER_REFRESH_ENABLED = "false";
    const enabledPage = MyProfilePage();
    assert.equal(
      enabledPage.props.children.props.manualRefreshPermitsEnabled,
      true,
    );
    assert.equal(enabledPage.props.children.props.ownerWorkerRefreshEnabled, false);

    process.env.LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED = "false";
    process.env.LZYUMI_OWNER_WORKER_REFRESH_ENABLED = "true";
    const disabledPage = MyProfilePage();
    assert.equal(
      disabledPage.props.children.props.manualRefreshPermitsEnabled,
      false,
    );
    assert.equal(disabledPage.props.children.props.ownerWorkerRefreshEnabled, true);
  } finally {
    if (previousPermit === undefined) {
      delete process.env.LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED;
    } else {
      process.env.LZYUMI_MANUAL_REFRESH_PERMITS_ENABLED = previousPermit;
    }
    if (previousWorker === undefined) {
      delete process.env.LZYUMI_OWNER_WORKER_REFRESH_ENABLED;
    } else {
      process.env.LZYUMI_OWNER_WORKER_REFRESH_ENABLED = previousWorker;
    }
  }
});

test("public profile navigation never runs an implicit refresh through another viewer", async () => {
  const publicProfile = {
    id: "synthetic-public-profile",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: null,
  };
  const authenticatedProfile = {
    ...publicProfile,
    id: "synthetic-viewer-profile",
  };
  const state = createFlowState();
  let refreshCalls = 0;

  await runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      return {
        visibleProfile: publicProfile,
        refreshCandidate: selectImplicitProfileRefreshCandidate({
          publicProfile,
          authenticatedProfile,
        }),
      };
    },
    shouldRefresh: () => true,
    async refreshProfile() {
      refreshCalls += 1;
      return publicProfile;
    },
    isCurrent: () => true,
    ...callbacks(state),
  });

  assert.equal(state.profile, publicProfile);
  assert.equal(state.ready, true);
  assert.equal(state.refreshing, false);
  assert.equal(refreshCalls, 0);
});

test("flag off preserves the authenticated owner's legacy implicit refresh", () => {
  const authenticatedProfile = {
    id: "synthetic-owner-profile",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: null,
  };

  assert.equal(selectImplicitProfileRefreshCandidate({
    publicProfile: null,
    authenticatedProfile,
    manualRefreshPermitsEnabled: false,
  }), authenticatedProfile);
  assert.equal(selectImplicitProfileRefreshCandidate({
    publicProfile: authenticatedProfile,
    authenticatedProfile,
  }), authenticatedProfile);
});

test("flag on displays the stored owner snapshot without starting the legacy implicit refresh", async () => {
  const stored: TestProfile = {
    id: "synthetic-owner-profile",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: "stored-recent",
  };
  const state = createFlowState();
  let refreshCalls = 0;

  await runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      return {
        visibleProfile: stored,
        refreshCandidate: selectImplicitProfileRefreshCandidate({
          publicProfile: null,
          authenticatedProfile: stored,
          manualRefreshPermitsEnabled: true,
        }),
      };
    },
    shouldRefresh: () => true,
    async refreshProfile() {
      refreshCalls += 1;
      return stored;
    },
    isCurrent: () => true,
    ...callbacks(state),
  });

  assert.equal(state.profile, stored);
  assert.equal(state.ready, true);
  assert.equal(state.refreshing, false);
  assert.equal(refreshCalls, 0);
});

test("publishes the stored snapshot while browser refresh is still pending, then replaces it atomically", async () => {
  const stored: TestProfile = {
    id: "synthetic-profile",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: "stored-recent",
  };
  const fresh: TestProfile = {
    id: stored.id,
    rank: "Diamond I",
    lzyumiLastLookupAt: "2026-11-12T00:00:00.000Z",
    recent: null,
  };
  const refresh = deferred<TestProfile | null>();
  const storedReady = deferred<void>();
  const state = createFlowState();

  const flow = runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      return { visibleProfile: stored, refreshCandidate: stored };
    },
    shouldRefresh: () => true,
    refreshProfile: () => refresh.promise,
    isCurrent: () => true,
    ...callbacks(state),
    onReady() {
      state.ready = true;
      storedReady.resolve();
    },
  });

  await storedReady.promise;
  assert.equal(state.ready, true);
  assert.equal(state.refreshing, true);
  assert.equal(state.profile, stored);
  assert.equal(state.profile.lzyumiLastLookupAt, "2026-11-10T00:00:00.000Z");
  assert.equal(state.successCount, 0);

  refresh.resolve(fresh);
  await flow;
  assert.equal(state.profile, fresh);
  assert.equal(state.profile.lzyumiLastLookupAt, "2026-11-12T00:00:00.000Z");
  assert.equal(state.profile.recent, null);
  assert.equal(state.refreshing, false);
  assert.equal(state.successCount, 1);
});

test("a stored-profile load failure exits loading through an actionable error callback", async () => {
  const state = createFlowState();

  await runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      throw new Error("profile request timed out");
    },
    shouldRefresh: () => false,
    async refreshProfile() {
      return null;
    },
    isCurrent: () => true,
    ...callbacks(state),
  });

  assert.equal(state.ready, false);
  assert.equal(state.refreshing, false);
  assert.equal(state.error, "profile request timed out");
});

test("a required refresh failure keeps the previous snapshot and successful timestamp", async () => {
  const stored: TestProfile = {
    id: "synthetic-profile",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: "stored-recent",
  };
  const state = createFlowState();

  await runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      return { visibleProfile: stored, refreshCandidate: stored };
    },
    shouldRefresh: () => true,
    async refreshProfile() {
      throw new Error("provider code 7");
    },
    isCurrent: () => true,
    ...callbacks(state),
  });

  assert.equal(state.profile, stored);
  assert.equal(state.profile.lzyumiLastLookupAt, "2026-11-10T00:00:00.000Z");
  assert.equal(state.error, "provider code 7");
  assert.equal(state.refreshing, false);
  assert.equal(state.successCount, 0);
});

test("an obsolete refresh result after user change or unmount cannot change visible UI state", async () => {
  const stored: TestProfile = {
    id: "synthetic-profile-a",
    rank: "Gold I",
    lzyumiLastLookupAt: "2026-11-10T00:00:00.000Z",
    recent: null,
  };
  const staleFresh: TestProfile = {
    ...stored,
    rank: "Diamond I",
    lzyumiLastLookupAt: "2026-11-12T00:00:00.000Z",
  };
  const refresh = deferred<TestProfile | null>();
  const refreshStarted = deferred<void>();
  const state = createFlowState();
  let current = true;

  const flow = runStoredProfileRefreshFlow({
    async loadStoredProfile() {
      return { visibleProfile: stored, refreshCandidate: stored };
    },
    shouldRefresh: () => true,
    refreshProfile() {
      refreshStarted.resolve();
      return refresh.promise;
    },
    isCurrent: () => current,
    ...callbacks(state),
  });

  await refreshStarted.promise;
  current = false;
  refresh.resolve(staleFresh);
  await flow;

  assert.equal(state.profile, stored);
  assert.equal(state.successCount, 0);
  assert.equal(state.endCount, 0);
});

test("refresh API rejects unauthenticated writes at the server boundary", async () => {
  const { POST } = await import("../app/api/hub/refresh-my-profile/route");
  const response = await POST(new Request("http://localhost/api/hub/refresh-my-profile", {
    method: "POST",
    body: JSON.stringify({}),
  }));

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { message: "Not authenticated" });
});
