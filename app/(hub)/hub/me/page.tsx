import { HubShell } from "../_components/HubShell";
import PlayerProfileView from "@/components/account/PlayerProfileView";
import { isRiotIdPrivacyEnabled } from "@/lib/riot-id-publication";
import { isLzyumiRefreshPermitEnabled } from "@/lib/lzyumi-refresh-permit-runtime";
import { isLzyumiOwnerWorkerRefreshEnabled } from "@/lib/lzyumi-viewer-refresh-runtime";
import { isPlayerProfileLayoutV2Enabled } from "@/lib/player-profile-layout-runtime";

export const dynamic = "force-dynamic";

export default function MyProfilePage() {
  const playerProfileLayoutV2Enabled = isPlayerProfileLayoutV2Enabled();

  return (
    <HubShell
      active="profile"
      eyebrow="Player Identity"
      title="My Profile"
      description="Your player card, ECL stats, champion pool, match history, and verification status."
      hideHeader={playerProfileLayoutV2Enabled}
    >
      <PlayerProfileView
        layoutV2Enabled={playerProfileLayoutV2Enabled}
        riotIdPrivacyEnabled={isRiotIdPrivacyEnabled()}
        manualRefreshPermitsEnabled={isLzyumiRefreshPermitEnabled()}
        ownerWorkerRefreshEnabled={isLzyumiOwnerWorkerRefreshEnabled()}
      />
    </HubShell>
  );
}
