import { parseCiti } from "./citi";
import type { AlertBody, ParsedAlert } from "./common";
import { parseDbs } from "./dbs";
import { parseUob } from "./uob";

export type Bank = "dbs" | "citi" | "uob";
const PARSERS: Record<Bank, (b: AlertBody, receivedAt: string) => ParsedAlert | null> = { dbs: parseDbs, citi: parseCiti, uob: parseUob };
export const parseAlert = (bank: Bank, body: AlertBody, receivedAt: string): ParsedAlert | null => PARSERS[bank](body, receivedAt);
export type { AlertBody, ParsedAlert } from "./common";
