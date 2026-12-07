import type { TriggerInput } from "../domain/types.js";
import type { Acknowledgement } from "../message/gateway.js";
import type { TriggerStore } from "../state/trigger-store.js";
import { appendInboundSenderLedger } from "./inbound-sender-ledger.js";
import { type FeishuMention, shouldProcessFeishuInbound } from "./mentions.js";
import {
  buildFeishuTriggerInput,
  type FetchedMessage,
} from "./trigger-input.js";

export type FeishuMessageEvent = {
  event_id?: string | undefined;
  sender: {
    sender_type: string;
    sender_id?: { open_id?: string | undefined } | undefined;
  };
  message: {
    message_id: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
    parent_id?: string | undefined;
    root_id?: string | undefined;
    thread_id?: string | undefined;
    mentions?: FeishuMention[] | undefined;
  };
};

export type FeishuIntakeOptions = {
  store: TriggerStore;
  process(
    triggerKey: string,
    normalize: () => Promise<TriggerInput>,
  ): Promise<void>;
  fetchMessage(messageId: string): Promise<FetchedMessage>;
  listThreadMessages(threadId: string): Promise<FetchedMessage[]>;
  acknowledge(messageId: string): Promise<Acknowledgement>;
  /** This bot's open_id (Feishu bot/v3/info); required to accept group @. */
  resolveSelfBotOpenId(): Promise<string>;
  onFatal(error: Error): void;
};

export class FeishuIntake {
  private readonly active = new Set<Promise<void>>();

  constructor(private readonly options: FeishuIntakeOptions) {}

  async handle(
    event: FeishuMessageEvent,
  ): Promise<"accepted" | "duplicate" | "ignored"> {
    if (
      event.sender.sender_type !== "user" ||
      (event.message.chat_type !== "p2p" && event.message.chat_type !== "group")
    ) {
      return "ignored";
    }

    // Group: only @this-bot (open_id from bot/v3/info) claims + runs.
    // DM always processes; pure @All / @other-bot are ignored.
    let selfBotOpenId: string | undefined;
    if (event.message.chat_type === "group") {
      try {
        selfBotOpenId = await this.options.resolveSelfBotOpenId();
      } catch (error) {
        console.error(
          `[beacon] ignored group event; failed to resolve self bot open_id message_id=${event.message.message_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return "ignored";
      }
    }
    if (
      !shouldProcessFeishuInbound({
        chatType: event.message.chat_type,
        mentions: event.message.mentions,
        messageType: event.message.message_type,
        content: event.message.content,
        selfBotOpenId,
      })
    ) {
      console.log(
        `[beacon] ignored group event without self bot mention message_id=${event.message.message_id}`,
      );
      return "ignored";
    }

    if (!event.event_id) throw new Error("Feishu event_id is required");

    const senderId = event.sender.sender_id?.open_id;
    // im.message.receive_v1 has no display name; resolve via message.get
    // with_sender_name (im scope only — no contact API required).
    let senderName: string | undefined;
    try {
      const fetched = await this.options.fetchMessage(event.message.message_id);
      const name = fetched.senderName?.trim();
      if (name) senderName = name;
    } catch (error) {
      console.error(
        `[beacon] non-critical sender name resolve failure message_id=${event.message.message_id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const claim = await this.options.store.claim({
      sourceKey: ["feishu", event.event_id],
      target: { kind: "reply", messageId: event.message.message_id },
      ingress: {
        eventId: event.event_id,
        messageId: event.message.message_id,
        chatId: event.message.chat_id,
        chatType: event.message.chat_type,
        senderId,
        ...(senderName ? { senderName } : {}),
        senderType: event.sender.sender_type,
        messageType: event.message.message_type,
        content: event.message.content,
        ...(event.message.parent_id
          ? { parentMessageId: event.message.parent_id }
          : {}),
        ...(event.message.root_id
          ? { rootMessageId: event.message.root_id }
          : {}),
        ...(event.message.thread_id
          ? { threadId: event.message.thread_id }
          : {}),
      },
    });
    if (!claim.created) return "duplicate";

    try {
      await appendInboundSenderLedger(this.options.store.root, {
        at: claim.record.acceptedAt,
        profileId: claim.record.profileId,
        triggerKey: claim.record.triggerKey,
        openId: senderId,
        name: senderName,
        chatId: event.message.chat_id,
        chatType: event.message.chat_type,
        messageId: event.message.message_id,
        eventId: event.event_id,
      });
    } catch (error) {
      console.error(
        `[beacon] non-critical inbound sender ledger write failure trigger_key=${claim.record.triggerKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const acknowledgement = this.options
      .acknowledge(event.message.message_id)
      .catch((error: unknown) => {
        console.error(
          `[beacon] non-critical acknowledgement failure message_id=${event.message.message_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      });

    const task = this.options
      .process(claim.record.triggerKey, async () => {
        const normalized = await buildFeishuTriggerInput(
          {
            messageId: event.message.message_id,
            chatId: event.message.chat_id,
            chatType: event.message.chat_type,
            senderId,
            ...(senderName ? { senderName } : {}),
            senderType: event.sender.sender_type,
            messageType: event.message.message_type,
            content: event.message.content,
            parentMessageId: event.message.parent_id,
            rootMessageId: event.message.root_id,
            threadId: event.message.thread_id,
          },
          {
            fetchMessage: this.options.fetchMessage,
            listThreadMessages: this.options.listThreadMessages,
          },
        );
        return {
          kind: "feishu_message",
          eventId: event.event_id!,
          chatType: normalized.source.chatType as "p2p" | "group",
          quotedMessages: normalized.quotedMessages,
          threadMessages: normalized.threadMessages,
          currentMessage: normalized.message,
        };
      })
      .finally(async () => {
        const activeAcknowledgement = await acknowledgement;
        if (!activeAcknowledgement) return;
        try {
          await activeAcknowledgement.clear();
        } catch (error) {
          console.error(
            `[beacon] non-critical acknowledgement cleanup failure message_id=${event.message.message_id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    this.active.add(task);
    void task
      .catch((error: unknown) =>
        this.options.onFatal(
          error instanceof Error ? error : new Error(String(error)),
        ),
      )
      .finally(() => this.active.delete(task));
    return "accepted";
  }

  async drain(): Promise<void> {
    await Promise.all([...this.active]);
  }
}
