import assert from "node:assert/strict";
import test from "node:test";
import { checkForUpdate } from "../release-update.js";

function popup(t, installed, releaseCheck) {
  const cache = { releaseCheck };
  const link = { hidden: true };
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: installed }) },
    storage: { local: { get: async () => cache, set: async data => Object.assign(cache, data) } },
  };
  t.after(() => { delete globalThis.chrome; });
  return { link, cache };
}

test("a newer release shows the update link and reopening uses the cached result", async t => {
  const { link } = popup(t, "1.9.0");
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ tag_name: "v1.10.0" }));
  await checkForUpdate(link);
  assert.equal(link.hidden, false);
  assert.match(link.title, /1\.10\.0/);
  await checkForUpdate(link);
  assert.equal(request.mock.callCount(), 1);
});

test("equivalent, older, prerelease and invalid versions do not prompt", async t => {
  const { link, cache } = popup(t, "1.10.0");
  for (const release of [{ tag_name: "v1.10.0.0" }, { tag_name: "v1.9.9" },
    { tag_name: "v2.0", prerelease: true }, { tag_name: "v2.0-rc1" }]) {
    cache.releaseCheck = {};
    t.mock.method(globalThis, "fetch", async () => Response.json(release));
    await checkForUpdate(link);
    assert.equal(link.hidden, true);
    t.mock.restoreAll();
  }
});

test("a failed refresh keeps a known update and backs off on subsequent opens", async t => {
  const { link } = popup(t, "1.4.0", { version: "1.5.0", nextCheck: 0 });
  const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  await checkForUpdate(link);
  await checkForUpdate(link);
  assert.equal(link.hidden, false);
  assert.equal(request.mock.callCount(), 1);
});
