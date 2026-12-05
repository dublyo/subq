// subq.models (SPEC §5.1, §5.6).

import type { ClientCore } from "../client";
import { compareModels, type ModelCheck } from "../models";
import type { SubqModelList, SubqRequestOptions } from "../subq-types";

export class SubqModels {
  constructor(private readonly core: ClientCore) {}

  /** `GET /models`: the model IDs your key can use. */
  async list(opts?: SubqRequestOptions): Promise<SubqModelList> {
    const { core } = this;
    return core.call("models", () => core.openai.get<SubqModelList>("/models", core.requestOptions(opts)));
  }

  /**
   * Compare the live list with the bundled `MODELS` table:
   * `{ live, unknown, retiredStillListed, missing }`. Advice only; nothing changes.
   */
  async check(opts?: SubqRequestOptions): Promise<ModelCheck> {
    const list = await this.list(opts);
    const ids = (list.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
    return compareModels(ids);
  }
}
