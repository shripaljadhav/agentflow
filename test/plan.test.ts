import { test } from "node:test";
import assert from "node:assert/strict";
import { assertValidPlan, flattenPlan, type PlanSpec } from "../src/plan/schema.js";
import { platformsFromTicketBody } from "../src/proof/platforms.js";

const ac = ["Given a visitor, when they do it, then it works."];

function plan(overrides: Partial<PlanSpec> = {}): PlanSpec {
  return {
    product: "Walk Share",
    epics: [
      {
        id: "E1",
        title: "Routes",
        features: [
          {
            id: "F1.1",
            title: "Record",
            stories: [
              { id: "S1.1.1", title: "Draw", acceptanceCriteria: ac },
              { id: "S1.1.2", title: "Save", acceptanceCriteria: ac, dependsOn: ["S1.1.1"] },
              { id: "S1.1.3", title: "Pick provider", acceptanceCriteria: ac, readyForAgent: false, platforms: ["web-mobile"] },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

test("a well-formed plan validates", () => {
  assert.doesNotThrow(() => assertValidPlan(plan()));
});

test("plan validation rejects each kind of broken plan", () => {
  const cases: [string, unknown, RegExp][] = [
    ["not an object", null, /YAML object/],
    ["no product", { ...plan(), product: "" }, /missing "product"/],
    ["no epics", plan({ epics: [] }), /non-empty "epics"/],
    ["epic without features", plan({ epics: [{ id: "E1", title: "e", features: [] }] }), /non-empty "features"/],
    [
      "feature without stories",
      plan({ epics: [{ id: "E1", title: "e", features: [{ id: "F1", title: "f", stories: [] }] }] }),
      /non-empty "stories"/,
    ],
    [
      "duplicate id",
      plan({ epics: [{ id: "E1", title: "e", features: [{ id: "E1", title: "f", stories: [{ id: "S", title: "s", acceptanceCriteria: ac }] }] }] }),
      /Duplicate id "E1"/,
    ],
    [
      "story without acceptance criteria",
      plan({ epics: [{ id: "E1", title: "e", features: [{ id: "F1", title: "f", stories: [{ id: "S", title: "s", acceptanceCriteria: [] }] }] }] }),
      /non-empty "acceptanceCriteria"/,
    ],
    [
      "dependency on an unknown id",
      plan({ epics: [{ id: "E1", title: "e", features: [{ id: "F1", title: "f", stories: [{ id: "S", title: "s", acceptanceCriteria: ac, dependsOn: ["NOPE"] }] }] }] }),
      /depends on "NOPE"/,
    ],
    [
      "unknown story platform",
      plan({ epics: [{ id: "E1", title: "e", features: [{ id: "F1", title: "f", stories: [{ id: "S", title: "s", acceptanceCriteria: ac, platforms: ["ios" as never] }] }] }] }),
      /unknown platform "ios"/,
    ],
    ["unknown plan platform", plan({ platforms: ["tv" as never] }), /unknown platform "tv"/],
  ];
  for (const [name, input, message] of cases) {
    assert.throws(() => assertValidPlan(input), message, name);
  }
});

test("flattenPlan orders parents before children and labels stories", () => {
  const nodes = flattenPlan(plan());
  assert.deepEqual(
    nodes.map((n) => `${n.kind}:${n.id}`),
    ["epic:E1", "feature:F1.1", "story:S1.1.1", "story:S1.1.2", "story:S1.1.3"],
  );
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  assert.equal(byId["F1.1"].parentId, "E1");
  assert.equal(byId["S1.1.1"].parentId, "F1.1");
  assert.deepEqual(byId["S1.1.1"].labels, ["type:story", "ready-for-agent"]);
  assert.deepEqual(byId["S1.1.3"].labels, ["type:story"], "a story needing a human isn't ready-for-agent");
  assert.deepEqual(byId["S1.1.2"].dependsOn, ["S1.1.1"]);
});

test("story bodies carry the acceptance criteria and a parseable Prove on line", () => {
  const byId = Object.fromEntries(flattenPlan(plan()).map((n) => [n.id, n]));
  assert.match(byId["S1.1.1"].body, /## Acceptance criteria\n\n- Given a visitor/);
  assert.equal(platformsFromTicketBody(byId["S1.1.1"].body), undefined, "no platforms -> no Prove on line");
  assert.deepEqual(platformsFromTicketBody(byId["S1.1.3"].body), ["web-mobile"]);
  assert.match(byId["S1.1.2"].body, /Depends on: S1\.1\.1/);
});
