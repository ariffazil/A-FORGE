import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { isLoopbackHost, verifyAforgeBearerHeader } from "../src/interfaces/mcp/serve.js";

function makeHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const b64u = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  const header = b64u({ alg: "HS256", typ: "JWT" });
  const body = b64u(payload);
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

const SIGNING_KEY = "test-signing-key-unit-only-0123456789abcdef";
const STATIC_TOK = "test-static-token-unit-only-fedcba9876543210";

test("verifyAforgeBearerHeader fails closed when no secrets are configured", () => {
  const res = verifyAforgeBearerHeader(`Bearer ${STATIC_TOK}`, {});
  assert.equal(res.ok, false);
  assert.equal(res.reason, "no_auth_secret_configured");
});

test("verifyAforgeBearerHeader rejects missing or malformed header", () => {
  const opts = { signingKey: SIGNING_KEY, staticToken: STATIC_TOK };
  assert.equal(verifyAforgeBearerHeader(undefined, opts).ok, false);
  assert.equal(verifyAforgeBearerHeader("Basic abc123", opts).ok, false);
  assert.equal(verifyAforgeBearerHeader("Bearer ", opts).ok, false);
});

test("verifyAforgeBearerHeader rejects wrong static token", () => {
  const res = verifyAforgeBearerHeader("Bearer wrong-token", {
    signingKey: SIGNING_KEY,
    staticToken: STATIC_TOK,
  });
  assert.equal(res.ok, false);
});

test("verifyAforgeBearerHeader accepts exact static token", () => {
  const res = verifyAforgeBearerHeader(`Bearer ${STATIC_TOK}`, {
    signingKey: SIGNING_KEY,
    staticToken: STATIC_TOK,
  });
  assert.equal(res.ok, true);
  assert.equal(res.sub, "tailnet-static");
});

test("verifyAforgeBearerHeader accepts valid HS256 JWT and rejects expired or bad-sig JWT", () => {
  const now = 1_800_000_000;
  const goodJwt = makeHs256Jwt({ sub: "fi-009", exp: now + 300 }, SIGNING_KEY);
  const expiredJwt = makeHs256Jwt({ sub: "fi-009", exp: now - 10 }, SIGNING_KEY);
  const badSigJwt = makeHs256Jwt({ sub: "fi-009", exp: now + 300 }, "wrong-key-999");

  const ok = verifyAforgeBearerHeader(`Bearer ${goodJwt}`, {
    signingKey: SIGNING_KEY,
    nowSec: now,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.sub, "fi-009");

  const exp = verifyAforgeBearerHeader(`Bearer ${expiredJwt}`, {
    signingKey: SIGNING_KEY,
    nowSec: now,
  });
  assert.equal(exp.ok, false);
  assert.equal(exp.reason, "jwt_expired");

  const bad = verifyAforgeBearerHeader(`Bearer ${badSigJwt}`, {
    signingKey: SIGNING_KEY,
    nowSec: now,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "jwt_invalid_signature");
});

test("isLoopbackHost accepts loopback hosts only", () => {
  assert.equal(isLoopbackHost("127.0.0.1:7072"), true);
  assert.equal(isLoopbackHost("localhost:7072"), true);
  assert.equal(isLoopbackHost("[::1]:7072"), true);
  assert.equal(isLoopbackHost("100.64.0.2:7072"), false);
  assert.equal(isLoopbackHost("af-forge.arifOS.ts.net:7072"), false);
  assert.equal(isLoopbackHost("forge.arif-fazil.com"), false);
});
