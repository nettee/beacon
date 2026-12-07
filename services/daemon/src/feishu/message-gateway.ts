import type { MessageGateway } from "../message/gateway.js";
import type { FeishuMessageEvent } from "./intake.js";
import type { FetchedMessage } from "./trigger-input.js";

export type FeishuMessageGateway = MessageGateway<
  FeishuMessageEvent,
  FetchedMessage
> & {
  /** List messages in a Feishu topic/thread (oldest first). */
  listThreadMessages(threadId: string): Promise<FetchedMessage[]>;
  /**
   * This bot's open_id from Feishu `GET /open-apis/bot/v3/info`.
   * Used to gate group inbound to @self only.
   */
  resolveBotOpenId(): Promise<string>;
};
