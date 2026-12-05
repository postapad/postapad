// Pure license policy logic (no I/O). Used by scripts/check-licenses.mjs and its tests.
// Policy: D-028 / I-21. Runtime dependencies must be permissive and MIT-compatible.

export const ALLOWED_LICENSES = Object.freeze([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "Unlicense",
  "CC0-1.0",
  "BlueOak-1.0.0",
]);

/**
 * Parse an SPDX-style expression into an AST.
 * Grammar (OR binds looser than AND, both are upper-case operators):
 *   or      := and ( "OR" and )*
 *   and     := primary ( "AND" primary )*
 *   primary := "(" or ")" | licenseId
 * A "WITH" exception is not supported and makes the expression invalid (fail closed).
 * Throws on any syntax error.
 */
export function parseLicenseExpression(expression) {
  if (typeof expression !== "string" || expression.trim() === "") {
    throw new Error("empty license expression");
  }
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let pos = 0;

  const peek = () => tokens[pos];
  const take = () => tokens[pos++];

  function parseOr() {
    const branches = [parseAnd()];
    while (peek() === "OR") {
      take();
      branches.push(parseAnd());
    }
    return branches.length === 1 ? branches[0] : { op: "OR", args: branches };
  }

  function parseAnd() {
    const parts = [parsePrimary()];
    while (peek() === "AND") {
      take();
      parts.push(parsePrimary());
    }
    return parts.length === 1 ? parts[0] : { op: "AND", args: parts };
  }

  function parsePrimary() {
    const token = take();
    if (token === undefined) throw new Error("unexpected end of license expression");
    if (token === "(") {
      const inner = parseOr();
      if (take() !== ")") throw new Error("missing ')' in license expression");
      return inner;
    }
    if (token === ")" || token === "AND" || token === "OR" || token === "WITH") {
      throw new Error(`unexpected '${token}' in license expression`);
    }
    if (peek() === "WITH") {
      throw new Error(`'WITH' exceptions are not allowed by policy (${token} WITH ...)`);
    }
    return { op: "ID", id: token };
  }

  const ast = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`unexpected '${tokens[pos]}' in license expression`);
  }
  return ast;
}

/**
 * Evaluate an expression AST against an allowlist.
 * OR: any branch allowed. AND: every part allowed. Leaf ids match case-insensitively.
 */
function evaluate(node, allowedLookup) {
  if (node.op === "ID") return allowedLookup.has(node.id.toLowerCase());
  if (node.op === "OR") return node.args.some((arg) => evaluate(arg, allowedLookup));
  if (node.op === "AND") return node.args.every((arg) => evaluate(arg, allowedLookup));
  return false;
}

/**
 * True when the SPDX expression is allowed by the policy.
 * Returns false (never throws) for malformed or non-SPDX strings such as "SEE LICENSE IN ...".
 */
export function isLicenseAllowed(expression, allowed = ALLOWED_LICENSES) {
  let ast;
  try {
    ast = parseLicenseExpression(expression);
  } catch {
    return false;
  }
  const lookup = new Map(allowed.map((id) => [id.toLowerCase(), id]));
  return evaluate(ast, lookup);
}

/**
 * Extract the license expression from a package.json-like object.
 * Handles `license` as a string or { type }, and the legacy `licenses` array (joined with AND).
 * Returns null when no license is declared.
 */
export function readLicenseField(pkgJson) {
  if (!pkgJson || typeof pkgJson !== "object") return null;
  const { license, licenses } = pkgJson;
  if (typeof license === "string" && license.trim() !== "") return license.trim();
  if (license && typeof license === "object" && typeof license.type === "string") {
    return license.type.trim() || null;
  }
  if (Array.isArray(licenses) && licenses.length > 0) {
    const types = licenses
      .map((entry) => (typeof entry === "string" ? entry : entry?.type))
      .filter((type) => typeof type === "string" && type.trim() !== "")
      .map((type) => `(${type.trim()})`);
    return types.length > 0 ? types.join(" AND ") : null;
  }
  return null;
}
