/**
 * ONE spelling for an email address, wherever the auth layer keys on one.
 *
 * `a@bücher.de` and `a@xn--bcher-kva.de` are the same mailbox — the second is what SMTP
 * carries, the first is what a person types — and `A@X.test` is `a@x.test`. Every place
 * that stores, looks up or compares an address by value goes through {@linkcode emailKey},
 * so a user registered through one sign-in flow is found by every other: the alternative
 * (which shipped) was a credentials account at `a@bücher.de` that a magic link duplicated
 * and a password reset could not find.
 *
 * It also refuses, everywhere an address enters the auth layer, an address or provider account
 * id holding a control character ({@linkcode hasControlCharacter}): some SQLite bindings
 * (node:sqlite on Deno before the Denext-Deno fork's 3.0.0-denext.38) cut a TEXT value at an
 * embedded NUL when it is read back, so `victim@x.test\0anything` would come back as
 * `victim@x.test` and be re-keyed as the victim's address at the user's next update.
 *
 * Kept dependency-free on purpose: the adapters import it, and they must stay as light
 * as the storage they wrap.
 *
 * @module
 */

/** Printable ASCII — anything else in a domain is an internationalised name. */
const PRINTABLE_ASCII = /^[ -~]*$/;
/** Characters the URL parser would read as more than a host name. */
const NOT_A_HOST = /[\s/?#:@\\%[\]]/;

/**
 * `address` with an internationalised domain in its ASCII (punycode) form — `a@bücher.de`
 * becomes `a@xn--bcher-kva.de` — so the identifier and the recipient are what SMTP carries.
 * The local part is left as is (an SMTPUTF8 one still fails the address check), and a domain
 * the URL parser would read as more than a host name is refused.
 *
 * @param address A trimmed, lower-cased address.
 * @returns The address with an ASCII domain, or `null` when the domain is not a host name.
 */
export function asciiDomain(address: string): string | null {
  const at = address.lastIndexOf("@");
  const domain = address.slice(at + 1);
  if (at < 0 || PRINTABLE_ASCII.test(domain)) return address;
  if (NOT_A_HOST.test(domain)) return null;
  try {
    return address.slice(0, at + 1) + new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Whether `value` holds a character no email address or provider account id may carry: a C0
 * control (U+0000–U+001F, NUL and line breaks included), DEL (U+007F) or a lone UTF-16
 * surrogate (which no storage encodes faithfully).
 *
 * @param value The address or id as received.
 * @returns `true` when it must be refused.
 */
export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * An email address or provider account id refused because it holds a control character
 * ({@linkcode hasControlCharacter}). The message never echoes the value.
 */
export class InvalidIdentityError extends Error {
  /**
   * Create an error for a refused identity value.
   *
   * @param what What was refused (`"email address"`, `"provider account id"`), for the message.
   */
  constructor(what: string) {
    super(`refused an ${what} holding a control character`);
    this.name = "InvalidIdentityError";
  }
}

/**
 * Throw {@linkcode InvalidIdentityError} when `value` holds a control character.
 *
 * @param value The address or id (anything that isn't a string passes: absent fields are the
 *   caller's to require).
 * @param what What it is, for the message.
 * @throws {InvalidIdentityError} When `value` is a string holding a control character.
 */
export function assertNoControlCharacter(value: unknown, what: string): void {
  if (typeof value === "string" && hasControlCharacter(value)) throw new InvalidIdentityError(what);
}

/**
 * The key an address is stored under: trimmed, lower-cased, and with an internationalised
 * domain in its punycode form. An address whose domain is not a host name keeps its trimmed,
 * lower-cased spelling, because a store still needs SOME key for it; validation is
 * {@link ./verification.ts | normalizeEmailIdentifier}'s job — except for control characters,
 * which no flow may store and which are refused here.
 *
 * @param email The address as submitted or stored.
 * @returns The one spelling every auth flow agrees on.
 * @throws {InvalidIdentityError} When the address holds a control character.
 */
export function emailKey(email: string): string {
  assertNoControlCharacter(email, "email address");
  const folded = email.trim().toLowerCase();
  return asciiDomain(folded) ?? folded;
}

/**
 * The key to LOOK an address up under, or `undefined` when no stored user can have it (it
 * holds a control character, which {@linkcode emailKey} never stores): a lookup by such an
 * address finds nobody instead of throwing.
 *
 * @param email The address as submitted.
 * @returns Its key, or `undefined`.
 */
export function lookupEmailKey(email: string): string | undefined {
  return hasControlCharacter(email) ? undefined : emailKey(email);
}
