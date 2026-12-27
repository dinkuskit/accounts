import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { SandboxedRouteContext } from "emdash/plugin";

/** EmDash's Editor role; Administrators are above it. Lower roles never see Shopper accounts. */
const EDITOR = 40;

/**
 * The Shopper accounts page in the store admin. It says what works today.
 */
export async function accountsAdmin(route: SandboxedRouteContext): Promise<BlockResponse> {
  const user = route.user;
  if (route.ui?.surface !== "admin-page" || typeof user?.role !== "number" || user.role < EDITOR) {
    return { blocks: [{ type: "banner", variant: "error", title: "Shopper accounts is for Editors and Administrators", description: "Ask an Administrator of this site to manage shopper accounts." }] };
  }
  return {
    blocks: [
      { type: "header", text: "Shopper accounts" },
      {
        type: "banner", variant: "default", title: "What shopper sign-in needs",
        description: "Your storefront needs sign-in and account pages that use Accounts. Installing the plugin does not add them. Choose a sender in Settings > Email for the 6-digit codes. Shoppers can stay signed in for 30 days and save one delivery address and phone number. Guest checkout stays available.",
      },
    ],
  };
}
