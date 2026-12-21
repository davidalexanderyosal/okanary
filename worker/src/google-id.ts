import type { Deps } from "./deps";

/**
 * Verifies a Google-signed OpenID Connect ID token (RS256), e.g. from Apps Script's ScriptApp.getIdentityToken().
 * Used by the Gmail alert intake so the owner's script needs no shared secret (D-92). Checks signature against
 * Google's published keys, issuer, expiry and a verified email. The caller decides which email and audience to accept.
 */
export interface GoogleIdClaims { email: string; aud: string; exp: number; iss: string; email_verified?: boolean | string }

const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
let jwksCache: { at: number; keys: Record<string, JsonWebKey> } | null = null;
export const _resetJwksCache = () => { jwksCache = null; };

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

async function googleKeys(deps: Deps, now: number, refresh = false): Promise<Record<string, JsonWebKey>> {
  if (!refresh && jwksCache && now - jwksCache.at < 3600_000) return jwksCache.keys;
  const res = await deps.fetch(JWKS_URL);
  if (!res.ok) throw new Error(`google keys ${res.status}`);
  const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const keys = Object.fromEntries((body.keys ?? []).filter((k) => k.kid).map((k) => [k.kid!, k]));
  jwksCache = { at: now, keys };
  return keys;
}

export const looksLikeJwt = (t: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t);

export async function verifyGoogleIdToken(token: string, deps: Deps): Promise<GoogleIdClaims | null> {
  if (!looksLikeJwt(token)) return null;
  const [h, p, s] = token.split(".") as [string, string, string];
  let header: { alg?: string; kid?: string }, claims: GoogleIdClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
  } catch { return null; }
  if (header.alg !== "RS256" || !header.kid) return null;
  const now = deps.now().getTime();
  let keys = await googleKeys(deps, now);
  if (!keys[header.kid]) keys = await googleKeys(deps, now, true); // Google rotates keys
  const jwk = keys[header.kid];
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;
  if (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 < now - 60_000) return null;
  if (!(claims.email_verified === true || claims.email_verified === "true") || !claims.email || !claims.aud) return null;
  return { ...claims, email: claims.email.toLowerCase() };
}
