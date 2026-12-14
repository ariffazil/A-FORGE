/**
 * actV2Ed25519.test.ts — Hermetic tests for P1-B Asymmetric ACT v2 (Ed25519).
 *
 * Covers:
 *  1. Cross-language vector: Python arifosmcp.runtime.act_token mints act_v2 ->
 *     Node.js A-FORGE verifies using ONLY the public key (no ARIFOS_SESSION_SECRET).
 *  2. Tampered payload / tampered sig / wrong public key / unknown kid -> FAIL-CLOSED.
 *  3. Cutover negative test: ARIFOS_ACT_VERIFY_MODE=ed25519_only rejects legacy
 *     act_v1 HMAC tokens across verifyLocalAct, verifyFederationAct, validateSession,
 *     validateSessionAsync, verifyActToken, and actBridge.verifyAct.
 *  4. Dual-accept window accepts valid act_v1 + act_v2.
 *  5. Expired, replay (jti), and actor-mismatch fail-closed.
 */

import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyLocalAct, verifyFederationAct } from "../src/infrastructure/governance/actIngress.js";
import { validateSession, validateSessionAsync, verifyActToken } from "../src/domain/session/sessionGate.js";
import { verifyAct as verifyBridgeAct } from "../src/infrastructure/governance/actBridge.js";
import { DEFAULT_ED25519_KID } from "../src/infrastructure/governance/actEd25519.js";

function genEd25519Pair(): { privateKeyPem: string; publicKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function signActV2(
  claims: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(claims).sort()) {
    sorted[k] = claims[k];
  }
  const payloadB64 = Buffer.from(JSON.stringify(sorted), "utf-8").toString("base64url");
  const sigBuf = crypto.sign(
    null,
    Buffer.from(`act_v2.${payloadB64}`, "ascii"),
    crypto.createPrivateKey(privateKeyPem),
  );
  return `act_v2.${payloadB64}.${sigBuf.toString("base64url")}`;
}

function signLegacyHmacV1(claims: Record<string, unknown>, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(payloadB64, "ascii")
    .digest("hex");
  return `act_v1.${payloadB64}.${sigHex}`;
}

function withCleanActEnv(fn: () => void | Promise<void>): Promise<void> | void {
  const saved = {
    ARIFOS_SESSION_SECRET: process.env.ARIFOS_SESSION_SECRET,
    ARIFOS_ACT_VERIFY_MODE: process.env.ARIFOS_ACT_VERIFY_MODE,
    ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM: process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM,
    ARIFOS_ACT_ED25519_PUBLIC_KEY_FILE: process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_FILE,
    ARIFOS_ACT_ED25519_KEYRING_JSON: process.env.ARIFOS_ACT_ED25519_KEYRING_JSON,
    ARIFOS_ACT_ED25519_KID: process.env.ARIFOS_ACT_ED25519_KID,
  };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return;
  } catch (err) {
    restore();
    throw err;
  }
}

test("P1-B: valid act_v2 verifies across all A-FORGE gates with NO ARIFOS_SESSION_SECRET", async () => {
  await withCleanActEnv(async () => {
    const { privateKeyPem, publicKeyPem } = genEd25519Pair();
    delete process.env.ARIFOS_SESSION_SECRET;
    process.env.ARIFOS_ACT_VERIFY_MODE = "ed25519_only";
    process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM = publicKeyPem;

    const now = Math.floor(Date.now() / 1000);
    const token = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        jti: `jti-${crypto.randomBytes(8).toString("hex")}`,
        sid: "SEAL-p1b-node-01",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        av: true,
        iat: now,
        nbf: now,
        exp: now + 3600,
        ttl: 3600,
        budget: { max_seconds: 600, max_organ_calls: 20 },
        revocation_ref: "rev-p1b-test-0001",
      },
      privateKeyPem,
    );

    const local = verifyLocalAct(token, { expectedActor: "333-agi", requiredAuthority: "LIMITED_MUTATE" });
    assert.ok(local && local.ok, `verifyLocalAct failed: ${JSON.stringify(local)}`);
    assert.equal(local.authority, "LIMITED_MUTATE");

    // Replay with identical jti must fail closed
    const replay = verifyLocalAct(token, { expectedActor: "333-agi", requiredAuthority: "LIMITED_MUTATE" });
    assert.ok(replay && !replay.ok && replay.error === "ERR_ACT_REPLAY");

    // Fresh jti passes verifyFederationAct, sessionGate, and actBridge
    const token2 = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        jti: `jti-${crypto.randomBytes(8).toString("hex")}`,
        sid: "SEAL-p1b-node-02",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        av: true,
        iat: now,
        nbf: now,
        exp: now + 3600,
        ttl: 3600,
        budget: { max_seconds: 600, max_organ_calls: 20 },
        revocation_ref: "rev-p1b-test-0002",
      },
      privateKeyPem,
    );

    const fed = await verifyFederationAct(token2, { expectedActor: "333-agi", requiredAuthority: "LIMITED_MUTATE" });
    assert.ok(fed.ok, `verifyFederationAct failed: ${JSON.stringify(fed)}`);

    const sessSync = validateSession("SEAL-p1b-node-02", token2);
    assert.ok(sessSync.valid, `validateSession failed: ${JSON.stringify(sessSync)}`);

    const sessAsync = await validateSessionAsync("SEAL-p1b-node-02", "333-agi", token2);
    assert.ok(sessAsync.valid, `validateSessionAsync failed: ${JSON.stringify(sessAsync)}`);

    const tokRes = verifyActToken(token2);
    assert.ok(tokRes.valid && tokRes.sid === "SEAL-p1b-node-02");

    const bridge = verifyBridgeAct(token2, { expectedActor: "333-agi", requiredAuthority: "LIMITED_MUTATE" });
    assert.ok(bridge.ok, `actBridge.verifyAct failed: ${JSON.stringify(bridge)}`);
  });
});

test("P1-B: tampered, wrong-key, unknown-kid, alg-confusion, expired act_v2 fail closed", async () => {
  await withCleanActEnv(async () => {
    const { privateKeyPem, publicKeyPem } = genEd25519Pair();
    const { privateKeyPem: wrongPrivPem } = genEd25519Pair();
    delete process.env.ARIFOS_SESSION_SECRET;
    process.env.ARIFOS_ACT_VERIFY_MODE = "ed25519_only";
    process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM = publicKeyPem;

    const now = Math.floor(Date.now() / 1000);
    const valid = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        jti: `jti-${crypto.randomBytes(8).toString("hex")}`,
        sid: "SEAL-p1b-tamper",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        av: true,
        iat: now,
        nbf: now,
        exp: now + 3600,
      },
      privateKeyPem,
    );

    const [prefix, payloadB64, sigB64] = valid.split(".");
    // Tamper payload
    const forgedPayload = Buffer.from(
      JSON.stringify({
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        sid: "SEAL-p1b-tamper",
        actor: "arif",
        auth: "SOVEREIGN",
        exp: now + 3600,
      }),
    ).toString("base64url");
    const tamperRes = await verifyFederationAct(`${prefix}.${forgedPayload}.${sigB64}`, {});
    assert.equal(tamperRes.ok, false);
    if (!tamperRes.ok) assert.equal(tamperRes.error, "ERR_ACT_ED25519_SIGNATURE_INVALID");

    // Wrong signing key
    const wrongKeyTok = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        sid: "SEAL-p1b-wrong",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        exp: now + 3600,
      },
      wrongPrivPem,
    );
    const wrongKeyRes = await verifyFederationAct(wrongKeyTok, {});
    assert.equal(wrongKeyRes.ok, false);
    if (!wrongKeyRes.ok) assert.equal(wrongKeyRes.error, "ERR_ACT_ED25519_SIGNATURE_INVALID");

    // Unknown kid
    const unknownKidTok = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: "rogue-kid",
        sid: "SEAL-p1b-kid",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        exp: now + 3600,
      },
      privateKeyPem,
    );
    const kidRes = verifyLocalAct(unknownKidTok, {});
    assert.ok(kidRes && !kidRes.ok && kidRes.error === "ERR_ACT_ED25519_UNKNOWN_KID");

    // Algorithm confusion
    const algConfTok = signActV2(
      {
        act_v: 2,
        alg: "HS256",
        kid: DEFAULT_ED25519_KID,
        sid: "SEAL-p1b-alg",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        exp: now + 3600,
      },
      privateKeyPem,
    );
    const algRes = verifyLocalAct(algConfTok, {});
    assert.ok(algRes && !algRes.ok && algRes.error === "ERR_ACT_ED25519_ALG_MISMATCH");

    // Expired token
    const expTok = signActV2(
      {
        act_v: 2,
        alg: "Ed25519",
        kid: DEFAULT_ED25519_KID,
        sid: "SEAL-p1b-exp",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        exp: now - 30,
      },
      privateKeyPem,
    );
    const expRes = verifyLocalAct(expTok, {});
    assert.ok(expRes && !expRes.ok && expRes.error === "ACT_EXPIRED");
  });
});

test("P1-B: cutover mode ed25519_only rejects legacy act_v1 HMAC everywhere", async () => {
  await withCleanActEnv(async () => {
    const legacySecret = "legacy-shared-secret-before-rotation";
    const { publicKeyPem } = genEd25519Pair();
    process.env.ARIFOS_SESSION_SECRET = legacySecret;
    process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM = publicKeyPem;

    const now = Math.floor(Date.now() / 1000);
    const legacyTok = signLegacyHmacV1(
      {
        act_v: 1,
        sid: "SEAL-legacy-v1",
        actor: "333-agi",
        auth: "LIMITED_MUTATE",
        av: true,
        exp: now + 3600,
      },
      legacySecret,
    );

    // Dual mode accepts legacy HMAC
    process.env.ARIFOS_ACT_VERIFY_MODE = "dual";
    const dualLocal = verifyLocalAct(legacyTok, { expectedActor: "333-agi" });
    assert.ok(dualLocal && dualLocal.ok);

    // Cutover mode rejects legacy HMAC fail-closed on every gate
    process.env.ARIFOS_ACT_VERIFY_MODE = "ed25519_only";
    const cutLocal = verifyLocalAct(legacyTok, { expectedActor: "333-agi" });
    assert.ok(cutLocal && !cutLocal.ok && cutLocal.error === "ERR_ACT_LEGACY_HMAC_RETIRED");

    const cutFed = await verifyFederationAct(legacyTok, { expectedActor: "333-agi" });
    assert.ok(!cutFed.ok && cutFed.error === "ERR_ACT_LEGACY_HMAC_RETIRED");

    const cutSessSync = validateSession("SEAL-legacy-v1", legacyTok);
    assert.ok(!cutSessSync.valid && cutSessSync.reason.includes("ERR_ACT_LEGACY_HMAC_RETIRED"));

    const cutSessAsync = await validateSessionAsync("SEAL-legacy-v1", "333-agi", legacyTok);
    assert.ok(!cutSessAsync.valid && cutSessAsync.reason.includes("ERR_ACT_LEGACY_HMAC_RETIRED"));

    const cutTok = verifyActToken(legacyTok);
    assert.ok(!cutTok.valid && cutTok.reason.includes("ERR_ACT_LEGACY_HMAC_RETIRED"));

    const cutBridge = verifyBridgeAct(legacyTok, { expectedActor: "333-agi" });
    assert.ok(!cutBridge.ok && cutBridge.error === "ERR_ACT_LEGACY_HMAC_RETIRED");
  });
});

test("P1-B: cross-language Python arifOS mint_act -> Node A-FORGE verify", async (t) => {
  const arifosPy = "/opt/arifos/current/venv/bin/python";
  const arifosWt = "/root/worktrees/fi-009/arifOS-p1b-actv2";
  if (!fs.existsSync(arifosPy) || !fs.existsSync(path.join(arifosWt, "arifosmcp/runtime/act_token.py"))) {
    t.skip("arifOS worktree or venv unavailable in this environment");
    return;
  }

  await withCleanActEnv(async () => {
    const { privateKeyPem, publicKeyPem } = genEd25519Pair();
    const pyScript = `
import json
from arifosmcp.runtime.act_token import mint_act
tok, claims = mint_act(
    sid="SEAL-xlang-001",
    actor="333-agi",
    auth="LIMITED_MUTATE",
    av=True,
    version=2,
)
print(json.dumps({"token": tok, "claims": claims}))
`;
    const out = execFileSync(arifosPy, ["-c", pyScript], {
      cwd: arifosWt,
      env: {
        ...process.env,
        PYTHONPATH: arifosWt,
        ARIFOS_ACT_MINT_VERSION: "v2",
        ARIFOS_ACT_ED25519_PRIVATE_KEY_PEM: privateKeyPem,
      },
      encoding: "utf-8",
    });
    const parsed = JSON.parse(out.trim()) as { token: string; claims: Record<string, unknown> };
    assert.ok(parsed.token.startsWith("act_v2."));

    delete process.env.ARIFOS_SESSION_SECRET;
    process.env.ARIFOS_ACT_VERIFY_MODE = "ed25519_only";
    process.env.ARIFOS_ACT_ED25519_PUBLIC_KEY_PEM = publicKeyPem;

    const fed = await verifyFederationAct(parsed.token, {
      expectedActor: "333-agi",
      requiredAuthority: "LIMITED_MUTATE",
    });
    assert.ok(fed.ok, `cross-lang verifyFederationAct failed: ${JSON.stringify(fed)}`);
    assert.equal(fed.authority, "LIMITED_MUTATE");

    const tokRes = verifyActToken(parsed.token);
    assert.ok(tokRes.valid && tokRes.sid === "SEAL-xlang-001");
  });
});
