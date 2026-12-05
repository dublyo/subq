import { SubqError } from "../errors";

/** Same idea as openai's check: a real browser (window/document) or a browser worker, not Workers/Deno/Node/Bun. */
export function isBrowserLike(): boolean {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.process !== "undefined" && (g.process as { versions?: { node?: string } })?.versions?.node) return false;
  if (typeof g.Deno !== "undefined") return false;
  if (typeof g.Bun !== "undefined") return false;
  const nav = g.navigator as { userAgent?: string } | undefined;
  if (nav?.userAgent === "Cloudflare-Workers") return false;
  if (typeof g.EdgeRuntime !== "undefined") return false;
  if (typeof g.window !== "undefined" && typeof g.document !== "undefined") return true;
  const wgs = g.WorkerGlobalScope as (new () => unknown) | undefined;
  if (typeof wgs === "function" && typeof g.self !== "undefined" && g.self instanceof wgs) return true;
  return false;
}

export function assertNotBrowser(allow: boolean | undefined): void {
  if (!allow && isBrowserLike()) {
    throw new SubqError(
      "subq-toolkit refuses to run in a browser by default, because it would expose your SubQ API key to anyone who opens the page. " +
        "Call SubQ from a server instead, or pass dangerouslyAllowBrowser: true if you really mean it.",
      { endpoint: "local", code: "browser_not_allowed" },
    );
  }
}
