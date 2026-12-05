// Guards entry point (SPEC §6). Called by the transport for every JSON request body.
// MUST NOT import "openai"; edge-safe.

import { endpointFromPath } from "../errors";
import { DEFAULT_SNAP_MODEL, modelInfo } from "../models";
import type { GuardContext, GuardMeta, GuardResult } from "../types";
import { guardChat } from "./chat";
import { estimateInputTokens, Guard, isObject, type Json } from "./content";
import { guardMetadata } from "./metadata";
import { guardResponses } from "./responses";

export { toStrictSchema } from "./schema";

/** Strip origin and query so both "/v1/chat/completions" and full URLs match. */
function normalizePath(path: string): string {
  let p = path;
  const q = p.search(/[?#]/);
  if (q >= 0) p = p.slice(0, q);
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return p.replace(/\/+$/, "");
}

type Route = "chat" | "responses" | "decisions" | "conversation" | "other";

function route(path: string): Route {
  const p = normalizePath(path);
  if (/\/chat\/completions$/.test(p)) return "chat";
  if (/\/responses$/.test(p)) return "responses";
  if (/\/systemone$/.test(p)) return "decisions";
  // POST /conversations (create) and POST /conversations/{id} (update metadata); not /items.
  if (/\/conversations(\/[^/]+)?$/.test(p)) return "conversation";
  return "other";
}

function poolFor(model: unknown): GuardMeta["pool"] {
  return typeof model === "string" ? modelInfo(model).pool : "shared";
}

/**
 * Apply the SubQ guards to one request body. The body is deep-copied first; the caller's
 * object is never changed. Fix mode reports each fix through ctx.warn; strict mode throws
 * SubqGuardError. Rows that can never be fixed throw in both modes.
 */
export async function applyGuards(path: string, body: Record<string, unknown>, ctx: GuardContext): Promise<GuardResult> {
  const r = route(path);
  const meta: GuardMeta = { pool: null, estimatedInputTokens: 0, stream: false, imagesSent: false, uploadedFileIds: [] };
  if (!isObject(body)) return { body, meta };

  if (r === "decisions") {
    // Decisions validates its own requests (src/decisions); only the pool is decided here.
    const model = typeof body.model === "string" ? body.model : DEFAULT_SNAP_MODEL;
    meta.model = model;
    meta.pool = modelInfo(model).pool;
    meta.estimatedInputTokens = estimateInputTokens({ state: body.state, questions: body.questions });
    meta.imagesSent = Array.isArray(body.images) && body.images.length > 0;
    return { body, meta };
  }

  if (r === "other") return { body, meta };

  const copy = structuredClone(body) as Json;

  if (r === "conversation") {
    // Conversation metadata has the same limits as Chat/Responses metadata (doc L6382).
    guardMetadata(new Guard(ctx, endpointFromPath(path)), copy);
    return { body: copy, meta };
  }

  const guard = new Guard(ctx, r);
  const info = r === "chat" ? await guardChat(guard, copy) : await guardResponses(guard, copy);

  meta.model = typeof copy.model === "string" ? copy.model : undefined;
  meta.pool = poolFor(copy.model);
  meta.stream = copy.stream === true;
  meta.imagesSent = info.imagesSent;
  meta.uploadedFileIds = info.uploadedFileIds;
  if (r === "chat") {
    meta.estimatedInputTokens = estimateInputTokens({ messages: copy.messages, tools: copy.tools, response_format: copy.response_format });
    if (typeof copy.max_tokens === "number") meta.maxOutputTokens = copy.max_tokens;
  } else {
    meta.estimatedInputTokens = estimateInputTokens({ instructions: copy.instructions, input: copy.input, tools: copy.tools, text: copy.text });
    if (typeof copy.max_output_tokens === "number") meta.maxOutputTokens = copy.max_output_tokens;
  }
  return { body: copy, meta };
}
