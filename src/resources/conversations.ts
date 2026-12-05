// subq.conversations (SPEC §5.1). Storage operations only: no inference runs here.
// Under zero data retention every call returns 403 zero_data_retention (SubqPermissionError).

import type { ClientCore } from "../client";
import { SubqValidationError } from "../errors";
import type {
  SubqConversation,
  SubqConversationDeleted,
  SubqConversationItem,
  SubqCursorPage,
  SubqRequestOptions,
} from "../subq-types";

/** SubQ accepts up to 20 seeded user messages, text only. */
export const MAX_SEED_MESSAGES = 20;

/** A user text message, the only item shape SubQ accepts when seeding or adding items. */
export interface SubqUserTextItem {
  role: "user";
  content: string;
}

export interface ConversationCreateParams {
  /** String-to-string tags: up to 16 keys, keys ≤ 64 characters, values ≤ 512. */
  metadata?: Record<string, string> | null;
  /** Prior history: up to 20 user messages, text only. */
  items?: SubqUserTextItem[];
}

export interface ConversationItemListParams {
  /** 1–100, default 20. */
  limit?: number;
  order?: "asc" | "desc";
  after?: string;
}

const enc = encodeURIComponent;

function checkUserTextItems(items: unknown, what: string): SubqUserTextItem[] {
  const fail = (message: string) =>
    new SubqValidationError(`${what}: ${message}`, { endpoint: "conversations", code: "validation_error", param: "items" });
  if (!Array.isArray(items)) throw fail("expected an array of messages.");
  if (items.length === 0) throw fail("needs at least one message.");
  if (items.length > MAX_SEED_MESSAGES) throw fail(`SubQ accepts at most ${MAX_SEED_MESSAGES} messages at a time; got ${items.length}.`);
  return items.map((item, i) => {
    if (!item || typeof item !== "object" || (item as SubqUserTextItem).role !== "user" || typeof (item as SubqUserTextItem).content !== "string") {
      throw fail(`message ${i} must be { role: "user", content: string } (SubQ accepts user text only).`);
    }
    if (!(item as SubqUserTextItem).content.trim()) throw fail(`message ${i} is empty.`);
    return { role: "user", content: (item as SubqUserTextItem).content };
  });
}

export class SubqConversationItems {
  constructor(private readonly core: ClientCore) {}

  /** Add up to 20 user text messages. */
  async create(conversationId: string, items: SubqUserTextItem[], opts?: SubqRequestOptions): Promise<SubqCursorPage<SubqConversationItem>> {
    const { core } = this;
    const checked = checkUserTextItems(items, "conversations.items.create");
    return core.call("conversations", () =>
      core.openai.post<SubqCursorPage<SubqConversationItem>>(`/conversations/${enc(conversationId)}/items`, {
        ...core.requestOptions(opts),
        body: { items: checked },
      }),
    );
  }

  /** One page of items. Paginate with `last_id` as the next `after`. */
  async list(
    conversationId: string,
    params: ConversationItemListParams = {},
    opts?: SubqRequestOptions,
  ): Promise<SubqCursorPage<SubqConversationItem>> {
    const { core } = this;
    const query: Record<string, string | number> = {};
    if (params.limit !== undefined) query.limit = params.limit;
    if (params.order) query.order = params.order;
    if (params.after) query.after = params.after;
    return core.call("conversations", () =>
      core.openai.get<SubqCursorPage<SubqConversationItem>>(`/conversations/${enc(conversationId)}/items`, {
        ...core.requestOptions(opts),
        query,
      }),
    );
  }

  async retrieve(conversationId: string, itemId: string, opts?: SubqRequestOptions): Promise<SubqConversationItem> {
    const { core } = this;
    return core.call("conversations", () =>
      core.openai.get<SubqConversationItem>(`/conversations/${enc(conversationId)}/items/${enc(itemId)}`, core.requestOptions(opts)),
    );
  }

  /** Delete one item. Returns the parent conversation. */
  async delete(conversationId: string, itemId: string, opts?: SubqRequestOptions): Promise<SubqConversation> {
    const { core } = this;
    return core.call("conversations", () =>
      core.openai.delete<SubqConversation>(`/conversations/${enc(conversationId)}/items/${enc(itemId)}`, core.requestOptions(opts)),
    );
  }
}

export class SubqConversations {
  readonly items: SubqConversationItems;

  constructor(private readonly core: ClientCore) {
    this.items = new SubqConversationItems(core);
  }

  /** Create a conversation. All fields optional; seeded `items` are checked locally. */
  async create(params: ConversationCreateParams = {}, opts?: SubqRequestOptions): Promise<SubqConversation> {
    const { core } = this;
    const body: Record<string, unknown> = {};
    if (params.metadata !== undefined) body.metadata = params.metadata;
    if (params.items !== undefined) body.items = checkUserTextItems(params.items, "conversations.create");
    return core.call("conversations", () =>
      core.openai.post<SubqConversation>("/conversations", { ...core.requestOptions(opts), body }),
    );
  }

  /**
   * Create a conversation seeded with prior user messages (1–20, text only),
   * e.g. `seed(["Patient reports chest pain.", "Since this morning."])`.
   */
  async seed(messages: string[], opts: SubqRequestOptions & { metadata?: Record<string, string> } = {}): Promise<SubqConversation> {
    if (!Array.isArray(messages) || messages.some((m) => typeof m !== "string")) {
      throw new SubqValidationError("conversations.seed expects an array of strings.", {
        endpoint: "conversations",
        code: "validation_error",
        param: "items",
      });
    }
    const { metadata, ...reqOpts } = opts;
    return this.create(
      { items: messages.map((content) => ({ role: "user" as const, content })), ...(metadata ? { metadata } : {}) },
      reqOpts,
    );
  }

  async retrieve(conversationId: string, opts?: SubqRequestOptions): Promise<SubqConversation> {
    const { core } = this;
    return core.call("conversations", () => core.openai.get<SubqConversation>(`/conversations/${enc(conversationId)}`, core.requestOptions(opts)));
  }

  /** Replace the conversation's metadata. Resend every key you want to keep; `{}` clears them. */
  async update(conversationId: string, params: { metadata: Record<string, string> }, opts?: SubqRequestOptions): Promise<SubqConversation> {
    const { core } = this;
    if (!params || params.metadata === undefined || params.metadata === null || typeof params.metadata !== "object") {
      throw new SubqValidationError("conversations.update needs { metadata } (it replaces all tags; send {} to clear them).", {
        endpoint: "conversations",
        code: "validation_error",
        param: "metadata",
      });
    }
    return core.call("conversations", () =>
      core.openai.post<SubqConversation>(`/conversations/${enc(conversationId)}`, {
        ...core.requestOptions(opts),
        body: { metadata: params.metadata },
      }),
    );
  }

  /** Delete the conversation with every item and response in it. Irreversible. */
  async delete(conversationId: string, opts?: SubqRequestOptions): Promise<SubqConversationDeleted> {
    const { core } = this;
    return core.call("conversations", () =>
      core.openai.delete<SubqConversationDeleted>(`/conversations/${enc(conversationId)}`, core.requestOptions(opts)),
    );
  }
}
