import { describe, expect, it } from "vitest";
import { generateAgentName } from "./helpers.js";
import { buildSlackAgentIdentity } from "./slack-access.js";

describe("buildSlackAgentIdentity", () => {
  it("uses a generated agent's emoji as its Slack icon", () => {
    expect(buildSlackAgentIdentity("Ember Ebony Horse", "🐎")).toEqual({
      username: "Ember Ebony Horse",
      icon_emoji: ":racehorse:",
    });
  });

  it("has a Slack shortcode for every emoji Pinet generates", () => {
    const emojis = new Set(
      Array.from({ length: 2000 }, (_, i) => generateAgentName(`/tmp/pi/session-${i}.json`).emoji),
    );
    const unmapped = [...emojis].filter(
      (emoji) => buildSlackAgentIdentity("Agent", emoji).icon_emoji === undefined,
    );
    expect(emojis.size).toBeGreaterThan(40);
    expect(unmapped).toEqual([]);
  });

  it("keeps an unknown emoji in the name so it still shows", () => {
    expect(buildSlackAgentIdentity("Custom Agent", "🧪")).toEqual({
      username: "🧪 Custom Agent",
    });
    expect(buildSlackAgentIdentity("No Emoji")).toEqual({ username: "No Emoji" });
  });

  it("stays within Slack's 80-character username limit", () => {
    expect(buildSlackAgentIdentity("x".repeat(120), "🧪").username).toHaveLength(80);
  });
});
