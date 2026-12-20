import type { HubBootstrapState } from "@/lib/hub-bootstrap";

export type StoredProfileRefreshLoad<TProfile> = {
  visibleProfile: TProfile | null;
  refreshCandidate: TProfile | null;
};

type ProfileIdentity = {
  id: string;
};

export function profileViewScope(
  hub: Pick<HubBootstrapState, "status" | "profile"> & {
    session: { user: { id: string } } | null;
    accessToken: string | null;
  },
  publicProfileId?: string,
) {
  const { status, session, profile, accessToken } = hub;
  const signedIn = status === "authenticated" && session?.user.id && profile?.id && accessToken
    ? profile
    : null;
  // The account page also handles verification. A public page is only for active players.
  const ownsPage = publicProfileId === undefined || (publicProfileId === signedIn?.id
    && signedIn.accountStatus === "ACTIVE" && signedIn.verificationStatus === "VERIFIED");
  return {
    // Reset the entire subtree before paint, including match details and pending jobs.
    // A routine token rotation for the same account preserves the selected tab.
    key: JSON.stringify([status, session?.user.id, Boolean(accessToken), profile?.id,
      profile?.accountStatus, profile?.verificationStatus, publicProfileId]),
    accessToken: signedIn ? accessToken : null,
    ownerId: signedIn && ownsPage ? signedIn.id : null,
  };
}

export async function readOwnerProfile<TProfile extends ProfileIdentity>(
  ownerId: string | null,
  read: () => Promise<TProfile | null>,
) {
  if (!ownerId) return null;
  const profile = await read();
  if (profile && profile.id !== ownerId) throw new Error("The signed-in profile changed.");
  return profile;
}

/**
 * Public profile navigation must never turn another signed-in viewer into an
 * implicit residential-IP scout. When durable manual permits are enabled, the
 * explicit owner action owns stale refreshes on /hub/me; disabling the flag
 * immediately restores the legacy implicit owner refresh.
 */
export function selectImplicitProfileRefreshCandidate<TProfile extends ProfileIdentity>({
  publicProfile,
  authenticatedProfile,
  manualRefreshPermitsEnabled = false,
}: {
  publicProfile: TProfile | null;
  authenticatedProfile: TProfile | null;
  manualRefreshPermitsEnabled?: boolean;
}) {
  if (!authenticatedProfile) return null;
  if (!publicProfile) {
    return manualRefreshPermitsEnabled ? null : authenticatedProfile;
  }

  return authenticatedProfile.id === publicProfile.id
    ? authenticatedProfile
    : null;
}

type StoredProfileRefreshFlow<TProfile> = {
  loadStoredProfile: () => Promise<StoredProfileRefreshLoad<TProfile>>;
  shouldRefresh: (profile: TProfile) => boolean;
  refreshProfile: (profile: TProfile) => Promise<TProfile | null>;
  isCurrent: () => boolean;
  onStoredProfile: (profile: TProfile | null) => void;
  onReady: () => void;
  onLoadError: (error: unknown) => void;
  onRefreshStart: () => void;
  onRefreshSkipped: () => void;
  onRefreshSuccess: (profile: TProfile) => void;
  onRefreshError: (error: unknown) => void;
  onRefreshEnd: () => void;
};

/**
 * Publishes the stored route-specific profile before starting optional provider
 * enrichment. Every callback is guarded so an obsolete component/user request
 * cannot replace the currently visible profile state.
 */
export async function runStoredProfileRefreshFlow<TProfile>({
  loadStoredProfile,
  shouldRefresh,
  refreshProfile,
  isCurrent,
  onStoredProfile,
  onReady,
  onLoadError,
  onRefreshStart,
  onRefreshSkipped,
  onRefreshSuccess,
  onRefreshError,
  onRefreshEnd,
}: StoredProfileRefreshFlow<TProfile>) {
  let loaded: StoredProfileRefreshLoad<TProfile>;
  try {
    loaded = await loadStoredProfile();
  } catch (error) {
    if (isCurrent()) onLoadError(error);
    return;
  }
  if (!isCurrent()) return;

  onStoredProfile(loaded.visibleProfile);
  onReady();

  const candidate = loaded.refreshCandidate;
  if (!candidate || !shouldRefresh(candidate)) {
    onRefreshSkipped();
    return;
  }

  onRefreshStart();
  try {
    const refreshed = await refreshProfile(candidate);
    if (!isCurrent()) return;
    if (!refreshed) {
      throw new Error("The refreshed profile could not be loaded.");
    }
    onRefreshSuccess(refreshed);
  } catch (error) {
    if (isCurrent()) onRefreshError(error);
  } finally {
    if (isCurrent()) onRefreshEnd();
  }
}
