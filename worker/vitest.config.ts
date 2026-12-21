import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(fileURLToPath(new URL("./migrations", import.meta.url)));
  // Email fixtures (worker/fixtures/*.txt) are read here, on the Node side, and handed to tests as a binding.
  const dir = fileURLToPath(new URL("./fixtures", import.meta.url));
  const fixtures = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".txt")).map((f) => [f.replace(/\.txt$/, ""), readFileSync(`${dir}/${f}`, "utf8")]));
  // Anonymised real bank alert templates (tests/fixtures/<bank>/<case>.eml, or .txt when only the text part exists), byte-exact as base64 ("dbs/local-instore").
  const bankDir = fileURLToPath(new URL("../tests/fixtures", import.meta.url));
  const bankFixtures: Record<string, string> = {};
  for (const bank of readdirSync(bankDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const f of readdirSync(`${bankDir}/${bank.name}`).filter((x) => /\.(eml|txt)$/.test(x))) {
      bankFixtures[`${bank.name}/${f.replace(/\.(eml|txt)$/, "")}`] = readFileSync(`${bankDir}/${bank.name}/${f}`).toString("base64");
    }
  }
  return {
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      poolOptions: {
        workers: {
          singleWorker: true,
          wrangler: { configPath: "./wrangler.test.jsonc" },
          miniflare: { bindings: { TEST_MIGRATIONS: migrations, FIXTURES: fixtures, BANK_FIXTURES: bankFixtures, CARD_SEED_SQL: readFileSync(fileURLToPath(new URL("./seed/card-sample-month.sql", import.meta.url)), "utf8") } },
        },
      },
    },
  };
});
