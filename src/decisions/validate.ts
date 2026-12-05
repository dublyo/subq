// Local validation for the Snap client (SPEC §5.4), keyed by model id.
// MUST NOT import "openai".
//
// The point is to fail fast, before paying for a request the API would reject with 422.
// `validate: false` on the client skips everything here except rejecting models that can
// never work on Decisions (Savant ids and shut-down ids).

import { SubqPayloadTooLargeError, SubqValidationError } from "../errors";
import { MODELS, SNAP_LIMITS_1_3, modelInfo, type SnapLimits } from "../models";
import type { WarnFn } from "../types";
import type { PreparedImage } from "./images";

const MiB = 1024 * 1024;

const invalid = (param: string, message: string, code = "validation_error") =>
  new SubqValidationError(`${param}: ${message}`, { endpoint: "local", code, param });

const tooLarge = (param: string, message: string) =>
  new SubqPayloadTooLargeError(`${param}: ${message}`, { endpoint: "local", code: "payload_too_large", param });

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const fmtMiB = (bytes: number) => `${(bytes / MiB).toFixed(bytes % MiB === 0 ? 0 : 2)} MiB`;

/** The Snap limits for a model id: 1.3/latest/unknown get the new limits, 1.2/1.1/preview the old ones. */
export function snapLimitsFor(model: string): SnapLimits {
  return modelInfo(model).snapLimits ?? SNAP_LIMITS_1_3;
}

/**
 * Check that the model can serve Decisions.
 * - Shut-down ids and Savant ids are always rejected (the API would return an error or 422).
 * - Unknown ids that don't look like Snap are rejected only when validating.
 * - Retired Snap ids work (routed to 1.3) but get a one-time warning.
 */
export function checkModel(model: unknown, opts: { validate: boolean; warn: WarnFn }): asserts model is string {
  if (typeof model !== "string" || !model.trim()) throw invalid("model", "a Snap model id is required, such as subq-snap-1.3.");
  const known = MODELS[model];
  if (known?.status === "shutdown") {
    throw invalid(
      "model",
      `${model} was shut down on ${known.retiredOn}. Decisions needs a Snap model such as subq-snap-1.3.`,
      "model_shut_down",
    );
  }
  const info = modelInfo(model);
  const savantId = model.startsWith("subq-savant-") || known?.kind === "savant";
  if (savantId || (opts.validate && info.kind !== "snap")) {
    throw invalid(
      "model",
      `${model} is not a Snap model. Decisions (POST /systemone) needs a Snap model such as subq-snap-1.3; ` +
        "for text generation use Savant through chat.completions, responses or ask().",
      "model_not_snap",
    );
  }
  if (info.status === "retired") {
    opts.warn({
      code: "retired_model",
      message:
        `${model} was retired on ${info.retiredOn} and is routed to ${info.replacement}. It keeps lower limits ` +
        `(${describeLimits(info.snapLimits ?? SNAP_LIMITS_1_3)}), and answers may differ; switch to subq-snap-1.3 for the higher limits.`,
      param: "model",
      from: model,
      to: info.replacement,
    });
  }
}

/** "16 images, 256 questions, 255 options per choice" for the retired-model warning. */
function describeLimits(l: SnapLimits): string {
  return `${l.maxImages} images, ${l.maxQuestions} questions, ${l.maxChoiceOptions} options per choice`;
}

/** `state` must be text, an object or an array. */
export function validateState(state: unknown): void {
  if (state === undefined || state === null) throw invalid("state", "state is required (text, an object or an array).");
  if (typeof state !== "string" && typeof state !== "object") {
    throw invalid("state", `state must be text, an object or an array, not ${typeof state}.`);
  }
}

/** Check question count, names, types, instructions and criteria against the limits. */
export function validateQuestions(questions: unknown, limits: SnapLimits): void {
  if (!isPlainObject(questions)) throw invalid("questions", "questions must be an object of named questions.");
  const names = Object.keys(questions);
  if (names.length < 1) throw invalid("questions", "ask at least one question.");
  if (names.length > limits.maxQuestions) {
    throw invalid("questions", `${names.length} questions; this model takes at most ${limits.maxQuestions} per request.`);
  }

  for (const name of names) {
    const param = `questions/${name}`;
    if (name.length < 1 || name.length > limits.maxQuestionNameLength) {
      throw invalid(param, `question names must be 1 to ${limits.maxQuestionNameLength} characters (this one is ${name.length}).`);
    }
    const question = questions[name];
    if (!isPlainObject(question)) throw invalid(param, "each question must be an object; build it with q.yesNo, q.choice or q.score.");
    if (typeof question.instructions !== "string" || !question.instructions.trim()) {
      throw invalid(param, "instructions must be a non-empty string.");
    }
    const criteria = question.criteria;

    switch (question.type) {
      case "noul": {
        if (criteria === undefined || criteria === null) break;
        if (!isPlainObject(criteria)) throw invalid(param, 'yes/no criteria must be an object with the keys "true" and "false".');
        for (const [key, value] of Object.entries(criteria)) {
          if (key !== "true" && key !== "false") {
            throw invalid(param, `yes/no criteria take only the keys "true" and "false", not "${key}".`);
          }
          if (value !== undefined && value !== null && typeof value !== "string") {
            throw invalid(param, `criteria.${key} must be a string.`);
          }
        }
        break;
      }
      case "choice": {
        if (!isPlainObject(criteria)) {
          throw invalid(param, "a choice question needs a criteria object of option name → description (or null).");
        }
        const count = Object.keys(criteria).length;
        if (count < limits.minChoiceOptions || count > limits.maxChoiceOptions) {
          throw invalid(
            param,
            `${count} options; a choice question takes ${limits.minChoiceOptions} to ${limits.maxChoiceOptions} on this model.`,
          );
        }
        break;
      }
      case "score": {
        if (!Array.isArray(criteria)) throw invalid(param, "a score question needs a criteria array of levels, lowest first.");
        if (criteria.length < limits.minScoreLevels || criteria.length > limits.maxScoreLevels) {
          throw invalid(
            param,
            `${criteria.length} levels; a score question takes ${limits.minScoreLevels} to ${limits.maxScoreLevels}.`,
          );
        }
        break;
      }
      default:
        throw invalid(param, `unknown question type ${JSON.stringify(question.type)}; use "noul", "choice" or "score".`);
    }
  }
}

/** Checked before any image is read or downloaded. */
export function validateImageCount(count: number, limits: SnapLimits): void {
  if (count > limits.maxImages) {
    throw invalid("images", `${count} images; this model takes at most ${limits.maxImages} per request.`);
  }
}

/** Decoded size of each image and of all images together. */
export function validateImageSizes(images: readonly PreparedImage[], limits: SnapLimits): void {
  let total = 0;
  images.forEach((img, i) => {
    if (img.bytes > limits.maxImageBytes) {
      throw tooLarge(`images/${i}`, `image is ${fmtMiB(img.bytes)}; each image can be at most ${fmtMiB(limits.maxImageBytes)} decoded.`);
    }
    total += img.bytes;
  });
  if (total > limits.maxTotalImageBytes) {
    throw tooLarge("images", `images total ${fmtMiB(total)}; all images together can be at most ${fmtMiB(limits.maxTotalImageBytes)} decoded.`);
  }
}

/** The whole JSON body, in UTF-8 bytes. */
export function validateBodySize(body: string, limits: SnapLimits): void {
  const bytes = new TextEncoder().encode(body).length;
  if (bytes > limits.maxBodyBytes) {
    throw tooLarge("body", `the request body is ${fmtMiB(bytes)}; the limit is ${fmtMiB(limits.maxBodyBytes)}.`);
  }
}
