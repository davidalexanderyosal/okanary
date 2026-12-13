import type { AlertBody, ParsedAlert } from "./common";

/**
 * UOB card alerts (sender unialerts@uobgroup.com).
 *
 * TODO(owner sample needed): no UOB transaction alert has been received yet, so there is no template to parse and this
 * stub returns null. Every UOB alert therefore goes to the Workers AI fallback and lands in the review queue, which is
 * safe but slower. When the first alert arrives, save an anonymised copy as tests/fixtures/uob/<case>.eml (see
 * tests/fixtures/README.md) and write the parser against it. Don't guess the layout.
 */
export function parseUob(_body: AlertBody, _receivedAt: string): ParsedAlert | null {
  return null;
}
