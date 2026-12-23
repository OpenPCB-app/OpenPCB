import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { validateSharedLock } from "./check-shared-lock.mjs";

function fixture() {
  const name = "@openpcb/opclib-pack";
  const specifier = "github:OpenPCB-app/shared#opclib-pack-v0.3.0";
  return {
    manifest: { dependencies: { [name]: specifier } },
    lock: { packages: {
      "": { dependencies: { [name]: specifier } },
      [`node_modules/${name}`]: {
        version: "0.3.0",
        resolved: `git+ssh://git@github.com/OpenPCB-app/shared.git#${"a".repeat(40)}`,
      },
    } },
  };
}

test("published tag and immutable lock version agree", () => {
  const { manifest, lock } = fixture();
  assert.deepEqual(validateSharedLock(manifest, lock), []);
});

test("the historical stale opclib lock fails", () => {
  const { manifest, lock } = fixture();
  lock.packages["node_modules/@openpcb/opclib-pack"].version = "0.2.0";
  assert.match(validateSharedLock(manifest, lock).join("\n"), /locked version 0\.2\.0 differs from tag version 0\.3\.0/);
});

test("mutable resolutions and mismatched declarations fail", () => {
  const { manifest, lock } = fixture();
  lock.packages["node_modules/@openpcb/opclib-pack"].resolved = "github:OpenPCB-app/shared#main";
  lock.packages[""].dependencies["@openpcb/opclib-pack"] = "github:OpenPCB-app/shared#opclib-pack-v0.2.0";
  assert.equal(validateSharedLock(manifest, lock).length, 2);
});

function vendoredFixture() {
  const name = "@openpcb/contracts";
  const specifier = "file:vendor/contracts/openpcb-contracts.tgz";
  const archive = Buffer.from("archive bytes");
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  return {
    archive,
    manifest: { dependencies: { [name]: specifier } },
    lock: { packages: {
      "": { dependencies: { [name]: specifier } },
      [`node_modules/${name}`]: { version: "1.0.0", resolved: specifier, integrity },
    } },
  };
}

test("a vendored archive that matches its locked hash is accepted", () => {
  const { manifest, lock, archive } = vendoredFixture();
  assert.deepEqual(validateSharedLock(manifest, lock, () => archive), []);
});

test("a changed, missing or differently locked vendored archive fails", () => {
  const { manifest, lock, archive } = vendoredFixture();
  assert.match(
    validateSharedLock(manifest, lock, () => Buffer.from("other bytes")).join("\n"),
    /does not match the locked integrity hash/,
  );
  assert.match(
    validateSharedLock(manifest, lock, () => { throw new Error("ENOENT"); }).join("\n"),
    /vendored archive is missing/,
  );
  lock.packages["node_modules/@openpcb/contracts"].resolved = "file:vendor/contracts/other.tgz";
  assert.match(validateSharedLock(manifest, lock, () => archive).join("\n"), /differs from package\.json/);
});

test("an archive outside vendor/ is not an accepted source", () => {
  const { manifest, lock, archive } = vendoredFixture();
  manifest.dependencies["@openpcb/contracts"] = "file:vendor/../elsewhere/contracts.tgz";
  assert.match(
    validateSharedLock(manifest, lock, () => archive).join("\n"),
    /expected a published package-specific shared tag/,
  );
});
