import type { applyD1Migrations } from "cloudflare:test";

declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    INGEST_TOKEN?: string;
    FIXTURES: Record<string, string>;
    /** tests/fixtures/<bank>/<case>.eml as base64, keyed "dbs/local-instore". */
    BANK_FIXTURES: Record<string, string>;
    /** worker/seed/card-sample-month.sql */
    CARD_SEED_SQL: string;
    FORWARD_TO?: string;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  }
}
