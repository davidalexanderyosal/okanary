import { describe, expect, it } from "vitest";
import { buildGmailScript, GMAIL_SCRIPT_MANIFEST } from "./gmailScript";

describe("Gmail Apps Script", () => {
  it("is valid JavaScript with this server's address and token filled in (quotes escaped)", () => {
    const js = buildGmailScript("https://okanary.example.workers.dev", 'tok"en');
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain('const OKANARY_URL = "https://okanary.example.workers.dev";');
    expect(js).toContain('const OKANARY_TOKEN = "tok\\"en";');
    expect(js).toContain("unialerts@uobgroup.com");
  });
  it("setup installs one timer and sends the backlog; sendAlerts posts each new alert once with the token", () => {
    const js = buildGmailScript("https://o.example", "T");
    const posted: { url: string; auth: string }[] = [];
    const triggers: string[] = [];
    let store: string | null = null;
    const msg = (id: string, from: string) => ({ getId: () => id, getFrom: () => from, getRawContent: () => "raw " + id });
    const env = {
      ScriptApp: { getProjectTriggers: () => [], deleteTrigger: () => undefined,
        newTrigger: (h: string) => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => triggers.push(h) }) }) }) },
      Logger: { log: () => undefined },
      PropertiesService: { getScriptProperties: () => ({ getProperty: () => store, setProperty: (_k: string, v: string) => { store = v; } }) },
      GmailApp: { search: () => [{ getMessages: () => [msg("a", "UOB <unialerts@uobgroup.com>"), msg("b", "someone@else.com")] }] },
      UrlFetchApp: { fetch: (url: string, o: { headers: { Authorization: string } }) => { posted.push({ url, auth: o.headers.Authorization }); return { getResponseCode: () => 200, getContentText: () => "" }; } },
    };
    const run = new Function(...Object.keys(env), `${js}; setup(); return sendAlerts({});`);
    expect(run(...Object.values(env))).toBe("Sent 0 alert(s).");
    expect(triggers).toEqual(["sendAlerts"]);
    expect(posted).toEqual([{ url: "https://o.example/api/ingest/gmail", auth: "Bearer T" }]);
  });
  it("no-secret variant signs in with Google and stores no token", () => {
    const js = buildGmailScript("https://o.example", null);
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain('Authorization: "Bearer " + ScriptApp.getIdentityToken()');
    expect(js).not.toContain("OKANARY_TOKEN");
    expect(JSON.parse(GMAIL_SCRIPT_MANIFEST).oauthScopes).toContain("openid");
  });
});
