import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Module, { createRequire } from "node:module";
import test from "node:test";
import type { AccountProfile } from "../components/account/PlayerProfileView";

import {
  profileViewScope,
  readOwnerProfile,
  runStoredProfileRefreshFlow,
  selectImplicitProfileRefreshCandidate,
} from "../components/account/player-profile-refresh";

const signedIn = {
  status: "authenticated" as const,
  session: { user: { id: "viewer-a" } },
  accessToken: "test-session-a",
  profile: { id: "profile-a", accountStatus: "ACTIVE", verificationStatus: "VERIFIED" },
};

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

test("the first render isolates profile, match and refresh state across users, routes and session loss", (t) => {
  const load = createRequire(import.meta.url);
  const css = load.resolve("../components/account/ProfileMatchHistoryList.module.css");
  const view = load.resolve("../components/account/PlayerProfileView.tsx");
  const oldCss = load.cache[css];
  const oldView = load.cache[view];
  load.cache[css] = new Module(css);
  delete load.cache[view];
  t.after(() => {
    if (oldCss) load.cache[css] = oldCss;
    else delete load.cache[css];
    if (oldView) load.cache[view] = oldView;
    else delete load.cache[view];
  });
  let hub: Parameters<typeof profileViewScope>[0] = signedIn;
  const modules = Module as typeof Module & { _load: (id: string, ...args: unknown[]) => unknown };
  const original = modules._load;
  t.mock.method(modules, "_load", function (this: typeof Module, id: string, ...args: unknown[]) {
    if (id === "@/app/(hub)/hub/_components/HubBootstrapProvider") return { useHubBootstrap: () => hub };
    return original.call(this, id, ...args);
  });
  const { default: render } = load(view) as typeof import("../components/account/PlayerProfileView");
  // Inspect the actual React key before any effects have run.
  const page = (id = "profile-a") => render({ initialProfile: { id } as AccountProfile });
  const owner = page();
  assert.ok(owner.key);
  assert.ok(!owner.key.includes(signedIn.accessToken));
  assert.equal(owner.props.ownerId, "profile-a");
  assert.notEqual(render().key, owner.key);
  assert.equal(render().props.ownerId, "profile-a");
  assert.notEqual(page("profile-b").key, owner.key);
  assert.equal(page("profile-b").props.ownerId, null);
  assert.equal(page("profile-b").props.accessToken, signedIn.accessToken);
  hub = { ...signedIn, accessToken: "rotated" };
  assert.equal(page().key, owner.key);
  hub = { ...signedIn, session: { user: { id: "viewer-b" } } };
  assert.notEqual(page().key, owner.key);
  hub = { ...signedIn, profile: { ...signedIn.profile, id: "profile-b" } };
  assert.notEqual(page().key, owner.key);
  assert.equal(page().props.ownerId, null);
  hub = { ...signedIn, profile: { ...signedIn.profile, accountStatus: "SUSPENDED" } };
  assert.notEqual(page().key, owner.key);
  assert.equal(page().props.ownerId, null);
  hub = { ...signedIn, profile: { ...signedIn.profile, verificationStatus: "PENDING" } };
  assert.notEqual(page().key, owner.key);
  assert.equal(page().props.ownerId, null);
  assert.equal(render().props.ownerId, "profile-a");
  for (const changed of [
    { ...signedIn, accessToken: null },
    { ...signedIn, status: "loading" as const, profile: null },
    { status: "signed-out" as const, session: null, profile: null, accessToken: null },
  ]) {
    hub = changed;
    assert.notEqual(page().key, owner.key);
    assert.equal(page().props.ownerId, null);
    assert.equal(page().props.accessToken, null);
  }
});

test("a viewer skips the private read and an owner only accepts the bound profile", async t => {
  const stored = { id: signedIn.profile.id };
  const viewer = profileViewScope(signedIn, "profile-b");
  const read = t.mock.fn(async () => stored);
  assert.equal(await readOwnerProfile(viewer.ownerId, read), null);
  assert.equal(read.mock.callCount(), 0);
  for (const publicId of [undefined, stored.id]) {
    const owner = profileViewScope(signedIn, publicId);
    assert.equal(await readOwnerProfile(owner.ownerId, read), stored);
    await assert.rejects(readOwnerProfile(owner.ownerId, async () => ({ id: "different" })));
  }
  assert.equal(read.mock.callCount(), 2);
});

test("an owner read resolving after navigation cannot publish or start a refresh", async () => {
  const state = createFlowState();
  const owner = profileViewScope(signedIn);
  let current = owner;
  const pending = deferred<TestProfile>();
  const flow = runStoredProfileRefreshFlow<TestProfile>({
    async loadStoredProfile() {
      const loaded = await readOwnerProfile(owner.ownerId, () => pending.promise);
      return { visibleProfile: loaded, refreshCandidate: loaded };
    },
    shouldRefresh: () => true,
    refreshProfile: async () => assert.fail("Obsolete refresh"),
    isCurrent: () => current.key === owner.key,
    ...callbacks(state),
  });
  current = profileViewScope(signedIn, "profile-b");
  pending.resolve({ id: "profile-a", rank: "Gold I", lzyumiLastLookupAt: "", recent: null });
  await flow;
  assert.deepEqual(state, createFlowState());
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
