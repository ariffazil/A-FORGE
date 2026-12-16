#!/usr/bin/env node
/**
 * owner_summary must follow the health body's ok flag.
 * Identity present is not a green lamp when ok is false.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOwnerSummary } from "../src/interfaces/healthOwnerSummary.js";

const PRESENT = "fb3c88911e6c3a53e91863ec0cb1908621d9083ea2fdea0503f84d19a003d5c4";

test("ok false with identity present is not GREEN and does not claim service_healthy", () => {
  const owner_summary = buildOwnerSummary(false, PRESENT);
  const body = { ok: false, identity: PRESENT, owner_summary };
  assert.equal(body.ok, false);
  assert.notEqual(body.identity, "UNAVAILABLE");
  assert.notEqual(body.owner_summary.color, "GREEN");
  assert.equal(body.owner_summary.reasons.includes("identity_present"), true);
  assert.equal(body.owner_summary.reasons.includes("service_healthy"), false);
});

test("ok true with identity present is GREEN", () => {
  const owner_summary = buildOwnerSummary(true, PRESENT);
  const body = { ok: true, identity: PRESENT, owner_summary };
  assert.equal(body.owner_summary.color, "GREEN");
  assert.deepEqual(body.owner_summary.reasons, ["identity_present", "service_healthy"]);
});

test("missing identity stays YELLOW even when ok is true", () => {
  const owner_summary = buildOwnerSummary(true, "UNAVAILABLE");
  assert.equal(owner_summary.color, "YELLOW");
  assert.deepEqual(owner_summary.reasons, ["identity_missing"]);
});
