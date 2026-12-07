import type {
  DeliveryContent,
  DeliveryTarget,
  ReplyDeliveryTarget,
} from "../../services/daemon/src/domain/types.js";
import type { FeishuMessageEvent } from "../../services/daemon/src/feishu/intake.js";
import type { FeishuMessageGateway } from "../../services/daemon/src/feishu/message-gateway.js";
import type { FetchedMessage } from "../../services/daemon/src/feishu/trigger-input.js";

export type ObservedDelivery = {
  target: ReplyDeliveryTarget;
  outcome: DeliveryContent;
};

type IntakeResult = "accepted" | "duplicate" | "ignored";

export type InMemoryGatewayClient = {
  send(text: string): Promise<{ intake: IntakeResult; messageId: string }>;
  acknowledgedMessageIds(): string[];
  deliveries(): ObservedDelivery[];
};

export function createInMemoryFeishuGateway(): {
  gateway: FeishuMessageGateway;
  client: InMemoryGatewayClient;
} {
  let handleEvent:
    | ((event: FeishuMessageEvent) => Promise<unknown>)
    | undefined;
  const acknowledged: string[] = [];
  const observedDeliveries: ObservedDelivery[] = [];

  const gateway: FeishuMessageGateway = {
    async run(handle, shutdown) {
      if (handleEvent) throw new Error("In-memory Gateway is already running");
      handleEvent = handle;
      try {
        await shutdown;
      } finally {
        handleEvent = undefined;
      }
    },
    async acknowledge(messageId) {
      acknowledged.push(messageId);
      return { clear: async () => undefined };
    },
    async fetchMessage(messageId): Promise<FetchedMessage> {
      throw new Error(
        `Message E2E unexpectedly fetched quoted message ${messageId}`,
      );
    },
    async listThreadMessages(threadId): Promise<FetchedMessage[]> {
      throw new Error(
        `Message E2E unexpectedly listed thread messages for ${threadId}`,
      );
    },
    async resolveBotOpenId() {
      return "ou_message_e2e_bot";
    },
    async deliver(target: DeliveryTarget, outcome: DeliveryContent) {
      if (target.kind !== "reply") {
        throw new Error(
          `Message E2E requires a reply Delivery Target, received ${target.kind}`,
        );
      }
      observedDeliveries.push({ target: { ...target }, outcome });
      return { providerRequestId: "message-e2e-in-memory-gateway" };
    },
  };

  const client: InMemoryGatewayClient = {
    async send(text) {
      if (!handleEvent) throw new Error("In-memory Gateway is not running");
      const messageId = `om_${crypto.randomUUID()}`;
      const result = await handleEvent({
        event_id: `evt_${crypto.randomUUID()}`,
        sender: {
          sender_type: "user",
          sender_id: { open_id: "ou_message_e2e" },
        },
        message: {
          message_id: messageId,
          chat_id: "oc_message_e2e",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text }),
        },
      });
      if (
        result !== "accepted" &&
        result !== "duplicate" &&
        result !== "ignored"
      ) {
        throw new Error(`Unexpected Intake result: ${String(result)}`);
      }
      return { intake: result, messageId };
    },
    acknowledgedMessageIds: () => [...acknowledged],
    deliveries: () =>
      observedDeliveries.map((delivery) => ({
        target: { ...delivery.target },
        outcome: delivery.outcome,
      })),
  };

  return { gateway, client };
}
