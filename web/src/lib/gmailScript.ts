/**
 * The Google Apps Script that sends bank card alerts from the owner's Gmail to Okanary (D-91).
 * The Setup page fills in this server's address and the ingest token, so the owner only pastes it and runs setup().
 * Gmail search covers the alert senders the Worker trusts; Okanary re-checks sender + Google's DKIM verdict and
 * ignores repeats, so a message sent twice is harmless.
 */
export const GMAIL_ALERT_SENDERS = ["unialerts@uobgroup.com", "ibanking.alert@dbs.com", "alerts@citibank.com.sg"];

/**
 * Manifest for the no-secret variant: GmailApp needs the full mail scope (the script only reads); openid + email let
 * ScriptApp.getIdentityToken() return a Google-signed token that Okanary checks instead of a shared secret (D-92).
 */
export const GMAIL_SCRIPT_MANIFEST = JSON.stringify({
  timeZone: "Asia/Singapore", runtimeVersion: "V8", exceptionLogging: "STACKDRIVER",
  oauthScopes: ["https://mail.google.com/", "https://www.googleapis.com/auth/script.external_request", "https://www.googleapis.com/auth/script.scriptapp", "openid", "https://www.googleapis.com/auth/userinfo.email"],
}, null, 2);

/** token = the ingest token (pasted by the owner), or null for the no-secret variant that signs in with Google. */
export function buildGmailScript(origin: string, token: string | null): string {
  const auth = token === null ? "ScriptApp.getIdentityToken()" : "OKANARY_TOKEN";
  return `// Okanary: send bank card alerts from Gmail to Okanary.
// 1) Paste this whole file into a new project at script.google.com (replace what's there).
// 2) Choose "setup" in the function menu at the top and press Run. Approve Google's permission screen.
// That's all: it then runs by itself every minute. It only reads alert emails from the senders below.

const OKANARY_URL = ${JSON.stringify(origin)};
${token === null ? "// Signs in as you with a Google ID token: no secret is stored here (needs appsscript.json from Okanary)." : `const OKANARY_TOKEN = ${JSON.stringify(token)};`}
const SENDERS = ${JSON.stringify(GMAIL_ALERT_SENDERS)};

/** Run once: installs the every-minute timer and sends the last 14 days of alerts. */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "sendAlerts") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("sendAlerts").timeBased().everyMinutes(1).create();
  Logger.log("Okanary is set up. " + sendAlerts(14));
}

/** Sends new alert emails to Okanary. Called every minute by the timer. */
function sendAlerts(days) {
  var lookback = typeof days === "number" ? days : 2;
  var props = PropertiesService.getScriptProperties();
  var done = JSON.parse(props.getProperty("done") || "{}");
  var query = "from:(" + SENDERS.join(" OR ") + ") newer_than:" + lookback + "d";
  var sent = 0, failed = 0;
  GmailApp.search(query, 0, 100).forEach(function (thread) {
    thread.getMessages().forEach(function (m) {
      var id = m.getId();
      if (done[id]) return;
      var from = m.getFrom().toLowerCase();
      if (!SENDERS.some(function (s) { return from.indexOf(s) >= 0; })) return;
      var res = UrlFetchApp.fetch(OKANARY_URL + "/api/ingest/gmail", {
        method: "post", contentType: "message/rfc822", payload: m.getRawContent(),
        headers: { Authorization: "Bearer " + ${auth} }, muteHttpExceptions: true, followRedirects: false,
      });
      var code = res.getResponseCode();
      if (code === 200) { done[id] = Date.now(); sent++; return; }
      failed++;
      if (code === 401) throw new Error("Okanary rejected the sign-in. Copy the script again from Okanary's Setup page.");
      if (code === 403) throw new Error("Okanary hasn't approved this script yet: " + res.getContentText());
      if (code >= 300 && code < 400) throw new Error("Okanary sent a sign-in page: allow /api/ingest/ through Cloudflare Access (Okanary README).");
      Logger.log("Okanary " + code + ": " + res.getContentText().slice(0, 200));
    });
  });
  var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  Object.keys(done).forEach(function (k) { if (done[k] < cutoff) delete done[k]; });
  props.setProperty("done", JSON.stringify(done));
  return "Sent " + sent + " alert(s)" + (failed ? ", " + failed + " failed (see log)" : "") + ".";
}
`;
}
