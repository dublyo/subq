// Question builders for the Snap client (SPEC §5.4). MUST NOT import "openai".
//
// Each builder returns the exact wire object for `POST /v1/systemone`, typed so that
// `decide()` can infer the answer shapes: choice option names and score level labels
// keep their string-literal types (thanks to `const` type parameters).

import { SubqValidationError } from "../errors";
import type {
  ChoiceOptionsInput,
  ChoiceQuestion,
  NoulQuestion,
  OptionNames,
  ScoreQuestion,
  YesNoCriteria,
} from "./types";

/** Turn a list of option names into `{ name: null }`, or copy a name→description map. */
export function choiceCriteria<const O extends ChoiceOptionsInput>(options: O): { readonly [K in OptionNames<O>]: string | null } {
  if (Array.isArray(options)) {
    const out: Record<string, null> = {};
    for (const name of options as readonly string[]) {
      if (Object.prototype.hasOwnProperty.call(out, name)) {
        throw new SubqValidationError(`Choice option "${name}" is listed twice; option names must be unique.`, {
          endpoint: "local",
          code: "validation_error",
          param: "criteria",
        });
      }
      out[name] = null;
    }
    return out as { readonly [K in OptionNames<O>]: string | null };
  }
  return { ...(options as Record<string, string | null>) } as { readonly [K in OptionNames<O>]: string | null };
}

export const q = {
  /**
   * A yes/no question (`type: "noul"`). The answer's `noul` is the probability of yes.
   * @param criteria optional descriptions of the two outcomes, keyed `true` and `false`.
   */
  yesNo(instructions: string, criteria?: YesNoCriteria): NoulQuestion {
    return criteria === undefined ? { type: "noul", instructions } : { type: "noul", instructions, criteria: { ...criteria } };
  },

  /**
   * Pick one option. `options` is a list of names or a map of name → description (or `null`).
   * The answer's `choice` is typed as the union of the option names.
   */
  choice<const O extends ChoiceOptionsInput>(instructions: string, options: O): ChoiceQuestion<OptionNames<O>> {
    return { type: "choice", instructions, criteria: choiceCriteria(options) };
  },

  /**
   * Rate on ordered levels, lowest first (2–10). The answer's `score` is a weighted
   * index and `label` is the nearest level.
   */
  score<const L extends readonly string[]>(instructions: string, levels: L): ScoreQuestion<L[number]> {
    return { type: "score", instructions, criteria: [...levels] };
  },
} as const;
