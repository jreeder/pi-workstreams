import assert from "node:assert/strict";
import test from "node:test";
import {
  parseFrontmatter,
  serializeFrontmatter,
  upsertFrontmatter,
} from "../src/core/schema/frontmatter.ts";

test("parseFrontmatter parses scalars, inline arrays, nested maps, and object lists", () => {
  const input = [
    "---",
    "schema: workstream/v1",
    "slug: api-gateway-sync",
    'name: "API <-> Gateway: Integration"',
    "lifecycle: active",
    "repos: [core-service@dev, web-client@dev]",
    "tracker:",
    "  provider: jira",
    "  project: ACME",
    "  parent: ACME-412",
    "links:",
    "  - id: ACME-412",
    "    role: epic",
    '    url: "https://jira.example.com/browse/ACME-412"',
    "  - id: ACME-418",
    "    role: tracks",
    "---",
    "",
    "# Heading",
    "Body text.",
  ].join("\n");

  const parsed = parseFrontmatter(input);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.data.schema, "workstream/v1");
  assert.equal(parsed.data.slug, "api-gateway-sync");
  assert.equal(parsed.data.name, "API <-> Gateway: Integration");
  assert.deepEqual(parsed.data.repos, ["core-service@dev", "web-client@dev"]);
  assert.deepEqual(parsed.data.tracker, {
    provider: "jira",
    project: "ACME",
    parent: "ACME-412",
  });
  assert.deepEqual(parsed.data.links, [
    {
      id: "ACME-412",
      role: "epic",
      url: "https://jira.example.com/browse/ACME-412",
    },
    {
      id: "ACME-418",
      role: "tracks",
    },
  ]);
  assert.match(parsed.body, /^# Heading/m);
});

test("serializeFrontmatter and upsertFrontmatter preserve body and round-trip cleanly", () => {
  const raw = "# Plain Legacy Doc\n\nSome prose.\n";
  const updated = upsertFrontmatter(raw, {
    schema: "workstream/v1",
    slug: "demo-ws",
    lifecycle: "active",
    repos: ["repo-a"],
    tracker: { provider: "github", project: "org/repo", parent: "#42" },
    links: [{ id: "#42", role: "epic" }],
  });

  const reparsed = parseFrontmatter(updated);
  assert.equal(reparsed.hasFrontmatter, true);
  assert.equal(reparsed.data.slug, "demo-ws");
  assert.deepEqual(reparsed.data.repos, ["repo-a"]);
  assert.deepEqual(reparsed.data.tracker, {
    provider: "github",
    project: "org/repo",
    parent: "#42",
  });
  assert.deepEqual(reparsed.data.links, [{ id: "#42", role: "epic" }]);
  assert.equal(reparsed.body.trim(), "# Plain Legacy Doc\n\nSome prose.");

  const serialized = serializeFrontmatter(reparsed.data);
  assert.match(serialized, /^---\n/);
  assert.match(serialized, /\n---$/);
});
