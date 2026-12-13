import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";

const admin = plugin.routes.admin.handler;
const route = (role, surface = "admin-page") => ({
  input: { type: "page_load" }, ui: { surface, locale: "en", direction: "ltr" },
  user: role === null ? undefined : { id: "u1", email: "staff@example.test", name: "Staff", role, createdAt: "" },
  request: { url: "", method: "POST", headers: {} },
});
const text = response => JSON.stringify(response);

test("the admin route is private and for Editors and Administrators", async () => {
  assert.equal(plugin.routes.admin.public, false);
  assert.equal(plugin.routes.admin.permission, "content:edit_any");
  for (const refused of [route(30), route(null), route(50, "editor-panel")]) {
    const response = await admin(refused, {});
    assert.match(text(response), /Editors and Administrators/);
    assert.doesNotMatch(text(response), /Set up shopper sign-in|Settings > Email/);
  }
});

test("Shopper accounts lists the prerequisites without claiming that sign-in is ready", async () => {
  for (const role of [40, 50]) {
    const response = await admin(route(role), {});
    assert.equal(validateBlockResponse(response).valid, true);
    assert.match(text(response), /Set up shopper sign-in/);
    assert.match(text(response), /Settings > Email/);
    assert.match(text(response), /Installing Accounts does not add storefront pages/);
    assert.match(text(response), /one delivery address and phone number/);
    assert.doesNotMatch(text(response), /Shoppers can sign in with an emailed code/);
  }
});

test("Editors are directed to an Administrator for Email settings", async () => {
  const editor = await admin(route(40), {});
  assert.match(text(editor), /Ask an Administrator to choose an email sender in Settings > Email/);
  const administrator = await admin(route(50), {});
  assert.match(text(administrator), /Choose an email sender in Settings > Email/);
  assert.doesNotMatch(text(administrator), /Ask an Administrator/);
});
