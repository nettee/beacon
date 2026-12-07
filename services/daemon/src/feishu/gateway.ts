import * as Lark from "@larksuiteoapi/node-sdk";

import type { FeishuCredentials } from "../config/secrets.js";
import type { DeliveryContent } from "../domain/types.js";
import type { DeliveryAdapter } from "../run/orchestrator.js";
import { buildFeishuFinalOutcomeCard } from "./final-outcome-card.js";
import type { FeishuMessageEvent } from "./intake.js";
import type { FeishuMessageGateway } from "./message-gateway.js";
import { type FetchedMessage, MAX_THREAD_MESSAGES } from "./trigger-input.js";

type ApiResult = {
  code?: number | undefined;
  msg?: string | undefined;
  request_id?: string | undefined;
};

type ReactionCreateResult = ApiResult & {
  data?: { reaction_id?: string | undefined } | undefined;
};

type TenantAccessTokenResult = ApiResult & {
  tenant_access_token?: string | undefined;
};

type MessageSendResult = ApiResult & {
  data?: { message_id?: string | undefined } | undefined;
};

type BotInfoResult = ApiResult & {
  bot?:
    | {
        open_id?: string | undefined;
        app_name?: string | undefined;
      }
    | undefined;
};

/** Prefer Feishu's outbound `message_id` so quote-replies can resume that Run's Pi session. */
export function providerRequestIdFromMessageSend(result: MessageSendResult): {
  providerRequestId?: string | undefined;
} {
  const messageId = result.data?.message_id?.trim();
  return messageId ? { providerRequestId: messageId } : {};
}

type ShutdownSignalSource = {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
};

export function waitForShutdown(
  signals: ShutdownSignalSource = process,
): Promise<void> {
  return new Promise((resolve) => {
    const shutdown = (): void => {
      signals.off("SIGINT", shutdown);
      signals.off("SIGTERM", shutdown);
      resolve();
    };
    signals.once("SIGINT", shutdown);
    signals.once("SIGTERM", shutdown);
  });
}

export function shouldAcceptFeishuMessage(
  chatType: string,
  senderType: string,
  messageId: string,
  processedMessageIds: ReadonlySet<string>,
): boolean {
  return (
    (chatType === "p2p" || chatType === "group") &&
    senderType === "user" &&
    !processedMessageIds.has(messageId)
  );
}

function assertSucceeded(operation: string, result: ApiResult): void {
  if (result.code !== undefined && result.code !== 0) {
    throw new Error(
      `${operation} failed: code=${result.code} msg=${result.msg ?? "unknown"}`,
    );
  }
}

export function encodeFeishuFinalOutcome(outcome: DeliveryContent): {
  msgType: "text" | "interactive";
  content: string;
} {
  if (outcome.kind === "text") {
    return {
      msgType: "text",
      content: JSON.stringify({ text: outcome.text }),
    };
  }
  return {
    msgType: "interactive",
    content: JSON.stringify(buildFeishuFinalOutcomeCard(outcome)),
  };
}

export class FeishuGateway implements FeishuMessageGateway {
  private readonly client: Lark.Client;
  private cachedBotOpenId: string | undefined;

  constructor(private readonly credentials: FeishuCredentials) {
    this.client = new Lark.Client(credentials);
  }

  async checkReady(): Promise<void> {
    const result = (await this.client.auth.v3.tenantAccessToken.internal({
      data: {
        app_id: this.credentials.appId,
        app_secret: this.credentials.appSecret,
      },
    })) as TenantAccessTokenResult;
    assertSucceeded("obtain tenant access token", result);
    if (!result.tenant_access_token) {
      throw new Error("Feishu readiness returned no tenant_access_token");
    }
    // Warm the bot open_id cache so group @self gating is ready before WS traffic.
    await this.resolveBotOpenId();
  }

  /**
   * Resolve and cache this app's bot open_id via Feishu `bot/v3/info`.
   * Mentions of other bots must not match this value.
   */
  async resolveBotOpenId(): Promise<string> {
    if (this.cachedBotOpenId) return this.cachedBotOpenId;
    const result = (await this.client.request({
      url: "/open-apis/bot/v3/info",
      method: "GET",
    })) as BotInfoResult;
    assertSucceeded("resolve bot open_id", result);
    const openId = result.bot?.open_id?.trim();
    if (!openId) {
      throw new Error("Feishu bot/v3/info returned no bot.open_id");
    }
    this.cachedBotOpenId = openId;
    return openId;
  }

  async run(
    handleEvent: (event: FeishuMessageEvent) => Promise<unknown>,
    shutdown: Promise<void> = waitForShutdown(),
  ): Promise<void> {
    const dispatcher = new Lark.EventDispatcher({
      loggerLevel: Lark.LoggerLevel.info,
    }).register({
      "im.message.receive_v1": async (event) => {
        await handleEvent(event);
      },
    });

    let rejectTerminalFailure: (error: Error) => void = () => undefined;
    const terminalFailure = new Promise<never>((_resolve, reject) => {
      rejectTerminalFailure = reject;
    });
    const ws = new Lark.WSClient({
      ...this.credentials,
      loggerLevel: Lark.LoggerLevel.info,
      onError: (error) => rejectTerminalFailure(error),
    });
    console.log("[beacon] Feishu Gateway ready");
    try {
      await ws.start({ eventDispatcher: dispatcher });
      await Promise.race([shutdown, terminalFailure]);
    } finally {
      ws.close({ force: true });
    }
  }

  async acknowledge(messageId: string) {
    const result: ReactionCreateResult =
      await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: "OnIt" } },
      });
    assertSucceeded("add OnIt reaction", result);
    const reactionId = result.data?.reaction_id;
    if (!reactionId) {
      throw new Error("add OnIt reaction returned no reaction_id");
    }
    return {
      clear: async (): Promise<void> => {
        const deleteResult = await this.client.im.v1.messageReaction.delete({
          path: { message_id: messageId, reaction_id: reactionId },
        });
        assertSucceeded("remove OnIt reaction", deleteResult);
      },
    };
  }

  async fetchMessage(messageId: string): Promise<FetchedMessage> {
    const result = await this.client.im.v1.message.get({
      path: { message_id: messageId },
      params: { with_sender_name: true },
    });
    assertSucceeded("fetch quoted message", result);
    const message = result.data?.items?.[0];
    if (
      !message?.message_id ||
      !message.msg_type ||
      !message.sender?.sender_type ||
      message.body?.content === undefined
    ) {
      throw new Error(
        `Feishu returned no readable quoted message for message_id=${messageId}`,
      );
    }
    const senderName = message.sender.sender_name?.trim();
    return {
      messageId: message.message_id,
      messageType: message.msg_type,
      senderType: message.sender.sender_type,
      senderId: message.sender.id,
      ...(senderName ? { senderName } : {}),
      content: message.body.content,
      parentMessageId: message.parent_id,
      rootMessageId: message.root_id,
      threadId: message.thread_id,
    };
  }

  async listThreadMessages(threadId: string): Promise<FetchedMessage[]> {
    const collected: FetchedMessage[] = [];
    let pageToken: string | undefined;
    do {
      const result = await this.client.im.v1.message.list({
        params: {
          container_id_type: "thread",
          container_id: threadId,
          sort_type: "ByCreateTimeAsc",
          page_size: 50,
          with_sender_name: true,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      assertSucceeded("list thread messages", result);
      for (const message of result.data?.items ?? []) {
        if (
          !message.message_id ||
          !message.msg_type ||
          !message.sender?.sender_type ||
          message.body?.content === undefined
        ) {
          throw new Error(
            `Feishu returned an unreadable thread message in thread_id=${threadId}`,
          );
        }
        const senderName = message.sender.sender_name?.trim();
        collected.push({
          messageId: message.message_id,
          messageType: message.msg_type,
          senderType: message.sender.sender_type,
          senderId: message.sender.id,
          ...(senderName ? { senderName } : {}),
          content: message.body.content,
          parentMessageId: message.parent_id,
          rootMessageId: message.root_id,
          threadId: message.thread_id ?? threadId,
        });
        if (collected.length >= MAX_THREAD_MESSAGES) {
          return collected;
        }
      }
      pageToken = result.data?.has_more ? result.data.page_token : undefined;
    } while (pageToken);
    return collected;
  }

  async deliver(
    target: Parameters<DeliveryAdapter["deliver"]>[0],
    outcome: Parameters<DeliveryAdapter["deliver"]>[1],
  ) {
    const message = encodeFeishuFinalOutcome(outcome);
    if (target.kind === "reply") {
      const result = (await this.client.im.v1.message.reply({
        path: { message_id: target.messageId },
        data: {
          msg_type: message.msgType,
          content: message.content,
          reply_in_thread: false,
        },
      })) as MessageSendResult;
      assertSucceeded("deliver quoted reply", result);
      const provider = providerRequestIdFromMessageSend(result);
      if (!provider.providerRequestId) {
        console.error(
          `[beacon] Feishu quoted reply succeeded without message_id; quote-reply session resume will be unavailable for this Delivery`,
        );
      }
      return provider;
    }
    if (target.kind === "chat") {
      const result = (await this.client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: target.chatId,
          msg_type: message.msgType,
          content: message.content,
        },
      })) as MessageSendResult;
      assertSucceeded("deliver chat message", result);
      const provider = providerRequestIdFromMessageSend(result);
      if (!provider.providerRequestId) {
        console.error(
          `[beacon] Feishu chat message succeeded without message_id; quote-reply session resume will be unavailable for this Delivery`,
        );
      }
      return provider;
    }
    throw new Error("Feishu Gateway cannot deliver to local stdout");
  }
}

export function createFeishuGateway(
  credentials: FeishuCredentials,
): FeishuGateway {
  return new FeishuGateway(credentials);
}
