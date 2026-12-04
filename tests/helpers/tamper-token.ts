// A copy of a signed token that no verifier accepts.
//
// Changing a token's last characters is not enough: in base64url the last character of a segment
// carries fewer than 6 significant bits, so a "forged" `…xx` decodes to the same signature about
// one time in a thousand and the forgery is accepted. Change a character in the middle of the last
// segment (a JWT's signature, or the whole of an opaque token) instead, where every bit counts.
export function tamperToken(token: string): string {
  const start = token.lastIndexOf(".") + 1;
  const at = start + Math.floor((token.length - start) / 2);
  const replacement = token[at] === "A" ? "B" : "A";
  return token.slice(0, at) + replacement + token.slice(at + 1);
}
