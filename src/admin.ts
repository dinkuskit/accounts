import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { SandboxedRouteContext } from "emdash/plugin";

// EmDash role levels; only Administrators can open Email settings.
const EDITOR = 40;
const ADMINISTRATOR = 50;

/** The Shopper accounts page explains the prerequisites; it is not a readiness check. */
export async function accountsAdmin(route: SandboxedRouteContext): Promise<BlockResponse> {
  const user = route.user;
  if (route.ui?.surface !== "admin-page" || typeof user?.role !== "number" || user.role < EDITOR) {
    return { blocks: [{ type: "banner", variant: "error", title: "Shopper accounts is for Editors and Administrators", description: "Ask an Administrator of this site to manage shopper accounts." }] };
  }
  const senderSetup = user.role >= ADMINISTRATOR
    ? "Choose an email sender in Settings > Email to send the 6-digit sign-in codes."
    : "Ask an Administrator to choose an email sender in Settings > Email to send the 6-digit sign-in codes.";
  return {
    blocks: [
      { type: "header", text: "Shopper accounts" },
      { type: "banner", variant: "default", title: "Set up shopper sign-in", description: "Installing Accounts does not add storefront pages. Your store needs Accounts sign-in and account pages." },
      { type: "section", text: senderSetup },
      { type: "section", text: "Sessions last 30 days. Shoppers can save one delivery address and phone number. Guest checkout still works." },
    ],
  };
}
