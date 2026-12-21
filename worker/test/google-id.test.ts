import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Deps } from "../src/deps";
import { _resetJwksCache } from "../src/google-id";
import { _resetRateLimit } from "../src/routes/ingest";

const NOW = new Date("2026-12-03T05:00:00Z");
const b64u = (b: ArrayBuffer | Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

let keys: CryptoKeyPair, jwk: JsonWebKey;
async function idToken(claims: Record<string, unknown>, kid = "k1", signer = keys.privateKey) {
  const h = b64u(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
  const p = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}
const good = (o: Record<string, unknown> = {}) => ({ iss: "https://accounts.google.com", aud: "script-client.apps.googleusercontent.com", email: "Owner@Example.com", email_verified: true, exp: NOW.getTime() / 1000 + 3000, ...o });
const deps = (): Deps => ({ now: () => NOW, fetch: (async (u: RequestInfo | URL) =>
  String(u).startsWith("https://www.googleapis.com/oauth2/v3/certs") ? Response.json({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }) : new Response("{}", { status: 404 })) as typeof fetch });
const raw = ["Authentication-Results: mx.google.com; dkim=pass header.i=@uobgroup.com", "Date: Thu, 03 Dec 2026 04:33:40 +0000", "From: unialerts@uobgroup.com",
  "Message-ID: <g1@uobgroup.com>", "Subject: UOB", "Content-Type: text/plain", "", "A transaction of SGD 5.00 was made with your UOB Card ending 4444 on 03/12/26 at SHOP. If unauthorised, call 24/7 Fraud Hotline now", ""].join("\r\n");
const post = async (bearer: string) => createApp(deps()).request("/api/ingest/gmail", { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: raw }, env);
const set = (k: string, v: string) => env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(k, v).run();
const get = async (k: string) => (await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(k).first<{ value: string }>())?.value;

describe("Gmail intake with a Google ID token (no shared secret, D-92)", () => {
  beforeEach(async () => {
    _resetJwksCache(); _resetRateLimit();
    keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
    await set("ingest_token", "secret-token");
    await set("gmail_owner_email", "owner@example.com");
  });

  it("the owner's token for a not-yet-approved script is refused and its audience recorded; once approved it is accepted", async () => {
    const t = await idToken(good());
    expect((await post(t)).status).toBe(403);
    expect(await get("gmail_script_aud_seen")).toBe("script-client.apps.googleusercontent.com");
    await set("gmail_script_aud", "script-client.apps.googleusercontent.com");
    const r = await post(t);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, outcome: { action: expect.any(String) } });
  });
  it("refuses other emails, bad signatures, expired or unverified tokens", async () => {
    await set("gmail_script_aud", "script-client.apps.googleusercontent.com");
    const other = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    for (const t of [
      await idToken(good({ email: "someone@else.com" })),
      await idToken(good(), "k1", other.privateKey),
      await idToken(good({ exp: NOW.getTime() / 1000 - 3600 })),
      await idToken(good({ email_verified: false })),
      await idToken(good({ iss: "evil.example" })),
    ]) expect((await post(t)).status).toBe(401);
    expect(await get("gmail_script_aud_seen")).toBeUndefined();
  });
  it("without gmail_owner_email no ID token is accepted; the ingest token still works", async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key = 'gmail_owner_email'").run();
    expect((await post(await idToken(good()))).status).toBe(401);
    expect((await post("secret-token")).status).toBe(200);
  });
});
