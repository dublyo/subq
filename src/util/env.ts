// Edge-safe environment helpers. No node:* imports, no unguarded `process`.

import { SubqValidationError } from "../errors";

export function readEnv(name: string): string | undefined {
  try {
    if (typeof process !== "undefined" && process.env) {
      const v = process.env[name];
      return v && v.trim() ? v.trim() : undefined;
    }
  } catch {
    // ignore
  }
  try {
    const deno = (globalThis as { Deno?: { env?: { get?: (k: string) => string | undefined } } }).Deno;
    const v = deno?.env?.get?.(name);
    return v && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** SUBQ_API_KEY, then SUBQUADRATIC_API_KEY. */
export function readApiKeyFromEnv(): string | undefined {
  return readEnv("SUBQ_API_KEY") ?? readEnv("SUBQUADRATIC_API_KEY");
}

export const DEFAULT_BASE_URL = "https://api.subq.ai/v1";

/** Hosts that may be reached over plain http (a local proxy or mock server). */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * The base URL from the option, then SUBQ_BASE_URL, then the default, without a trailing
 * slash. The Bearer key goes to it, so it must be https; plain http is allowed only for
 * localhost. Throws SubqValidationError otherwise.
 */
export function normalizeBaseURL(url?: string): string {
  const fromEnv = url === undefined ? readEnv("SUBQ_BASE_URL") : undefined;
  const raw = (url ?? fromEnv ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const source = url !== undefined ? "baseURL" : fromEnv !== undefined ? "SUBQ_BASE_URL" : "the default base URL";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SubqValidationError(`${source} "${raw.slice(0, 200)}" is not a valid URL.`, { endpoint: "local", code: "invalid_base_url", param: "baseURL" });
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new SubqValidationError(
      `${source} must use https (plain http is allowed only for localhost), because your API key is sent to it; got ${parsed.protocol}//${parsed.host}.`,
      { endpoint: "local", code: "insecure_base_url", param: "baseURL" },
    );
  }
  return raw;
}
