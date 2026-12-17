// Checks that the prover's tier list in the backend example holds no tier that endpoints.json caps at zero workers. A tier
// with zero workers cannot run a worker, and a ping would still wake nothing it may use, so the prover never pings it
// (docs/gpu-prover.md, "GPU tiers"). Run: node --test deploy/runpod. No call reaches RunPod.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const tiers = read("./endpoints.json").endpoints;
const listed = read("../app-server/config/backend/backend.json.example").remote.endpoints;

/** The RunPod endpoint id in a tier URL such as https://<id>.api.runpod.ai. */
const idOf = (url) => new URL(url).hostname.split(".")[0];

test("the prover's tier list holds no tier with zero workers", () => {
  for (const entry of listed) {
    const tier = tiers.find((candidate) => candidate.id === idOf(entry.url));
    assert.ok(tier, `${entry.label} (${entry.url}) is not a tier of endpoints.json`);
    assert.ok(tier.workers.max >= 1, `${entry.label} has workers.max ${tier.workers.max} in endpoints.json and must not be in remote.endpoints`);
  }
});

test("every tier with workers in endpoints.json is in the prover's list", () => {
  const listedIds = listed.map((entry) => idOf(entry.url));
  for (const tier of tiers.filter((candidate) => candidate.pair === "sepolia-pls943" && candidate.workers.max >= 1)) {
    assert.ok(listedIds.includes(tier.id), `${tier.label} has workers and is missing from remote.endpoints`);
  }
});
