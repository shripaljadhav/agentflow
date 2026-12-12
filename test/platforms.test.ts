import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertPlatforms,
  platformsFromTicketBody,
  requiredPlatforms,
  resolveTarget,
  targetsFor,
} from "../src/proof/platforms.js";
import { assertValidSpec } from "../src/proof/schema.js";

test("a target's platform is inferred from its device or screen size", () => {
  const cases: [Parameters<typeof resolveTarget>[0], string][] = [
    [{ device: "Pixel 7" }, "web-mobile"],
    [{ device: "iPhone 15" }, "web-mobile"],
    [{ device: "iPad Pro 11" }, "web-tablet"],
    [{ viewport: [800, 1000] }, "web-tablet"],
    [{ viewport: [1440, 900] }, "web-desktop"],
    [{ viewport: [2560, 1440] }, "web-large"],
    [{ viewport: [3840, 2160] }, "web-large"],
    [{}, "web-desktop"],
  ];
  for (const [target, platform] of cases) {
    assert.equal(resolveTarget(target).platform, platform, JSON.stringify(target));
  }
});

test("an explicit platform, viewport and browser win over the device's own", () => {
  const t = resolveTarget({ device: "Pixel 7", viewport: [500, 900], platform: "web-tablet", browser: "webkit", name: "custom" });
  assert.deepEqual(t, { name: "custom", platform: "web-tablet", device: "Pixel 7", browser: "webkit", viewport: { width: 500, height: 900 } });
});

test("an unknown device is rejected with suggestions", () => {
  assert.throws(() => resolveTarget({ device: "iPhone 99" }), /Unknown device "iPhone 99"\. Did you mean: iPhone/);
});

test("targets come from the spec, else the project's platforms, else one desktop run", () => {
  assert.deepEqual(
    targetsFor([{ device: "Pixel 7" }], ["web-desktop", "web-large"]).map((t) => t.platform),
    ["web-mobile"],
    "the spec's own targets win",
  );
  assert.deepEqual(
    targetsFor(undefined, ["web-desktop", "web-mobile", "web-tablet", "web-large"]).map((t) => t.platform),
    ["web-desktop", "web-mobile", "web-tablet", "web-large"],
  );
  const fallback = targetsFor(undefined, undefined);
  assert.equal(fallback.length, 1);
  assert.deepEqual(fallback[0].viewport, { width: 1280, height: 720 }, "same as Playwright's old default");
});

test("two targets with the same name are rejected", () => {
  assert.throws(() => targetsFor([{ device: "Pixel 7" }, { device: "Pixel 7" }], undefined), /both named/);
});

test("platform lists are validated", () => {
  assert.deepEqual(assertPlatforms(["web-mobile"], "x"), ["web-mobile"]);
  assert.throws(() => assertPlatforms(["android"], "x"), /unknown platform "android".*Native/);
  assert.throws(() => assertPlatforms("web-mobile", "x"), /must be a list/);
});

test("the Prove on line is found in markdown, HTML and rich-text ticket bodies", () => {
  const cases: [string, string[] | undefined][] = [
    ["## Platforms\n\nProve on: web-mobile, web-tablet", ["web-mobile", "web-tablet"]],
    ["<h2>Platforms</h2><div>Prove on: web-mobile, web-desktop</div><div>next</div>", ["web-mobile", "web-desktop"]],
    ["<p>**Prove on:** web-large</p>", ["web-large"]],
    ["Prove on: `web-mobile`", ["web-mobile"]],
    ["nothing here", undefined],
  ];
  for (const [body, expected] of cases) assert.deepEqual(platformsFromTicketBody(body), expected, body);
  assert.throws(() => platformsFromTicketBody("Prove on: ios"), /unknown platform/);
});

test("required platforms: ticket line, else project config, else none", () => {
  assert.deepEqual(requiredPlatforms("Prove on: web-mobile", ["web-desktop", "web-mobile"]).platforms, ["web-mobile"]);
  assert.deepEqual(requiredPlatforms("no line", ["web-desktop", "web-mobile"]).platforms, ["web-desktop", "web-mobile"]);
  assert.deepEqual(requiredPlatforms("no line", undefined).platforms, []);
});

test("acceptance specs validate targets and step platforms", () => {
  const base = { name: "n", baseUrl: "http://x", steps: [{ action: "goto", path: "/" }] };
  assert.doesNotThrow(() => assertValidSpec({ ...base, targets: [{ device: "Pixel 7" }] }));
  assert.throws(() => assertValidSpec({ ...base, targets: [] }), /non-empty list/);
  assert.throws(() => assertValidSpec({ ...base, steps: [{ action: "goto", path: "/", only: ["ios"] }] }), /steps\[0\]\.only/);
});
