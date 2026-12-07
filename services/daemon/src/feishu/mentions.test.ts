import assert from "node:assert/strict";
import test from "node:test";

import {
  contentIndicatesFeishuAtAll,
  hasDirectFeishuMention,
  isFeishuAtAllMention,
  mentionMatchesSelfBot,
  shouldProcessFeishuInbound,
} from "./mentions.js";

const SELF_OPEN_ID = "ou_alert_manager";
const OTHER_BOT_OPEN_ID = "ou_ape";

test("detects @_all mention keys and 所有人 names", () => {
  assert.equal(isFeishuAtAllMention({ key: "@_all", name: "所有人" }), true);
  assert.equal(isFeishuAtAllMention({ key: "@all", name: "All" }), true);
  assert.equal(
    isFeishuAtAllMention({
      key: "@_user_1",
      id: { user_id: "all" },
      name: "所有人",
    }),
    true,
  );
  assert.equal(
    isFeishuAtAllMention({
      key: "@_user_1",
      id: { open_id: SELF_OPEN_ID },
      mentioned_type: "bot",
      name: "Alert Manager",
    }),
    false,
  );
});

test("contentIndicatesFeishuAtAll covers text and post payloads", () => {
  assert.equal(
    contentIndicatesFeishuAtAll(JSON.stringify({ text: "@_all hello" })),
    true,
  );
  assert.equal(
    contentIndicatesFeishuAtAll(
      JSON.stringify({
        zh_cn: {
          content: [[{ tag: "at", user_id: "@_all", user_name: "所有人" }]],
        },
      }),
    ),
    true,
  );
  assert.equal(
    contentIndicatesFeishuAtAll(JSON.stringify({ text: "@_user_1 hello" })),
    false,
  );
});

test("pure @All group events are ignored; DM and @self are accepted", () => {
  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "p2p",
      mentions: [{ key: "@_all", name: "所有人" }],
    }),
    true,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [{ key: "@_all", name: "所有人" }],
      content: JSON.stringify({ text: "@_all FYI" }),
    }),
    false,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [],
      content: JSON.stringify({ text: "@_all only" }),
    }),
    false,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [
        {
          key: "@_user_1",
          id: { open_id: SELF_OPEN_ID },
          mentioned_type: "bot",
          name: "Alert Manager",
        },
      ],
    }),
    true,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [
        { key: "@_all", name: "所有人" },
        {
          key: "@_user_1",
          id: { open_id: SELF_OPEN_ID },
          mentioned_type: "bot",
          name: "Alert Manager",
        },
      ],
    }),
    true,
  );
});

test("explicit user mentions are not treated as bot mentions", () => {
  assert.equal(
    hasDirectFeishuMention(
      [
        {
          key: "@_user_1",
          id: { open_id: "ou_person" },
          mentioned_type: "user",
          name: "Tom",
        },
      ],
      SELF_OPEN_ID,
    ),
    false,
  );
  assert.equal(
    mentionMatchesSelfBot(
      {
        key: "@_user_1",
        id: { open_id: SELF_OPEN_ID },
        mentioned_type: "user",
        name: "Tom",
      },
      SELF_OPEN_ID,
    ),
    false,
  );
});

test("omitted mentioned_type still counts when open_id matches self", () => {
  assert.equal(
    hasDirectFeishuMention(
      [
        {
          key: "@_user_1",
          id: { open_id: SELF_OPEN_ID },
          name: "Alert Manager",
        },
      ],
      SELF_OPEN_ID,
    ),
    true,
  );
});

test("@other bot (APE/Jarvis) does not count as a self mention", () => {
  assert.equal(
    hasDirectFeishuMention(
      [
        {
          key: "@_user_1",
          id: { open_id: OTHER_BOT_OPEN_ID },
          mentioned_type: "bot",
          name: "APE",
        },
      ],
      SELF_OPEN_ID,
    ),
    false,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [
        {
          key: "@_user_1",
          id: { open_id: OTHER_BOT_OPEN_ID },
          mentioned_type: "bot",
          name: "APE",
        },
      ],
    }),
    false,
  );

  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      selfBotOpenId: SELF_OPEN_ID,
      mentions: [
        {
          key: "@_user_1",
          id: { open_id: "ou_jarvis" },
          mentioned_type: "bot",
          name: "Jarvis",
        },
      ],
    }),
    false,
  );
});

test("without selfBotOpenId, group mentions cannot be verified as self", () => {
  assert.equal(
    hasDirectFeishuMention(
      [
        {
          key: "@_user_1",
          id: { open_id: SELF_OPEN_ID },
          mentioned_type: "bot",
          name: "Alert Manager",
        },
      ],
      undefined,
    ),
    false,
  );
  assert.equal(
    shouldProcessFeishuInbound({
      chatType: "group",
      mentions: [
        {
          key: "@_user_1",
          id: { open_id: SELF_OPEN_ID },
          mentioned_type: "bot",
          name: "Alert Manager",
        },
      ],
    }),
    false,
  );
});
