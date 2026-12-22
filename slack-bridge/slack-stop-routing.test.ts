import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { startBroker, type Broker } from "./broker/index.js";
import { MessageRouter } from "./broker/router.js";
import type { InboundMessage } from "./broker/types.js";
import type { SlackAdapter } from "./broker/adapters/slack.js";
import { SlackSocketModeClient } from "./slack-access.js";
import { createSlackPinetRuntimeAdapterFactory } from "./slack-pinet-runtime-adapter.js";
import { extractSlackStopRequest } from "./slack-stop.js";

// Slack Stop (#1102) entered at the real Slack event: a Socket Mode frame
// through SlackSocketModeClient, into the SlackAdapter the broker builds from
// its real DB, then the broker's real router.

const ALLOWED = "U_ALLOWED";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

interface SetStatusCall {
  channel_id?: string;
  thread_ts?: string;
  status?: string;
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pinet-stop-routing-"));
  const broker: Broker = await startBroker({
    dbPath: path.join(root, "broker.db"),
    socketPath: path.join(root, "broker.sock"),
    lockPath: path.join(root, "broker.lock"),
  });
  cleanups.push(async () => {
    await broker.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  broker.db.setAllowedUsers(new Set([ALLOWED]));
  const self = broker.db.registerAgent("broker-self", "The Broker", "🐒", process.pid, {
    role: "broker",
  });
  const worker = broker.db.registerAgent("worker-1", "Goose", "🪿", 4242, { role: "worker" });

  const statusCalls: SetStatusCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = String(url).split("/").pop();
      if (method === "agents.sessions.setStatus") {
        statusCalls.push(JSON.parse(String(init?.body ?? "{}")) as SetStatusCall);
      }
      const body = method === "users.info" ? { user: { real_name: "Thomas" } } : {};
      return new Response(JSON.stringify({ ok: true, ...body }), { status: 200 });
    }),
  );

  const ctx = { ui: { notify: vi.fn() } } as never as ExtensionContext;
  const factory = createSlackPinetRuntimeAdapterFactory({
    getSettings: () => ({}),
    getBotToken: () => "xoxb-test",
    getAppToken: () => "xapp-test",
    getAllowedUsers: () => new Set([ALLOWED]),
    shouldAllowAllWorkspaceUsers: () => false,
    setExtStatus: vi.fn(),
    onAppHomeOpened: vi.fn(),
  });
  const router = new MessageRouter(broker.db);
  const binding = await factory({ broker, router, selfId: self.id, ctx });
  const adapter = (Array.isArray(binding) ? binding[0]! : binding).adapter as SlackAdapter;
  const inbound: InboundMessage[] = [];
  adapter.onInbound((message) => inbound.push(message));

  const socketClient = new SlackSocketModeClient({
    slack: vi.fn(async () => ({})),
    botToken: "xoxb-test",
    appToken: "xapp-test",
    onAgentSessionStopped: (event) =>
      Reflect.apply(Reflect.get(adapter, "onAgentSessionStopped"), adapter, [event]),
  });
  const socket: WebSocket = Object.create(null);
  Object.defineProperty(socket, "readyState", { value: WebSocket.OPEN });
  socket.send = vi.fn();
  let eventN = 0;
  const pressStop = async (channel: string, threadTs: string, user = ALLOWED) => {
    eventN += 1;
    await Reflect.apply(Reflect.get(socketClient, "handleFrame"), socketClient, [
      socket,
      JSON.stringify({
        envelope_id: `env-${eventN}`,
        type: "events_api",
        payload: {
          event_id: `Ev-stop-${eventN}`,
          event: {
            type: "agent_session_stopped",
            channel,
            thread_ts: threadTs,
            user,
            event_ts: `1797946554.${String(eventN).padStart(6, "0")}`,
          },
        },
      }),
    ]);
  };
  const beginSession = (channel: string, threadTs: string) =>
    Reflect.get(adapter, "threadStatuses").begin(channel, threadTs);
  return { broker, router, self, worker, inbound, statusCalls, pressStop, beginSession };
}

describe("Slack Stop routing from the real agent_session_stopped event (#1102)", () => {
  it("routes Stop on a broker thread nobody has claimed to the broker's own agent", async () => {
    const { broker, router, inbound, statusCalls, pressStop } = await setup();
    // The broker routes a DM to itself without claiming the thread.
    broker.db.createThread("100.1", "slack", "D1", null);

    await pressStop("D1", "100.1");

    expect(inbound).toHaveLength(1);
    expect(extractSlackStopRequest(inbound[0]!)).toEqual({ threadTs: "100.1", channel: "D1" });
    expect(router.route(inbound[0]!)).toEqual({ action: "unrouted" }); // → the broker's own inbox
    expect(statusCalls).toContainEqual({ channel_id: "D1", thread_ts: "100.1", status: "active" });
  });

  it("routes Stop on a broker thread whose claim a broker reload released", async () => {
    const { broker, router, self, inbound, pressStop } = await setup();
    broker.db.createThread("101.1", "slack", "D1", self.id);
    broker.db.releaseThreadClaims(self.id);

    await pressStop("D1", "101.1");

    expect(inbound).toHaveLength(1);
    expect(router.route(inbound[0]!)).toEqual({ action: "unrouted" });
  });

  it("routes Stop to the worker for its DM thread and for a channel mention", async () => {
    const { broker, router, worker, inbound, pressStop } = await setup();
    broker.db.createThread("102.1", "slack", "D1", worker.id);
    broker.db.createThread("103.1", "slack", "C1", worker.id);

    await pressStop("D1", "102.1");
    await pressStop("C1", "103.1");

    expect(inbound.map((message) => router.route(message))).toEqual([
      { action: "deliver", agentId: worker.id },
      { action: "deliver", agentId: worker.id },
    ]);
  });

  it("answers a rejected Stop so Slack never stays on Stopping…", async () => {
    const { broker, self, worker, inbound, statusCalls, pressStop, beginSession } = await setup();
    broker.db.createThread("104.1", "slack", "D1", worker.id);
    broker.db.updateAgentStatus(worker.id, "working");
    broker.db.updateAgentStatus(self.id, "idle");
    await beginSession("D1", "104.1"); // the worker's run is under way
    statusCalls.length = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // Not allowed to use Pinet: the run goes on, so the session goes back to working.
    await pressStop("D1", "104.1", "U_STRANGER");
    // Unknown thread in a known channel: nothing of Pinet's runs there, so it ends.
    await pressStop("D1", "999.1");
    // A thread Pinet knows, but in another channel: rejected too.
    await pressStop("C9", "104.1");

    expect(inbound).toEqual([]);
    expect(statusCalls).toEqual([
      { channel_id: "D1", thread_ts: "104.1", status: "processing" },
      { channel_id: "D1", thread_ts: "999.1", status: "active" },
      { channel_id: "C9", thread_ts: "104.1", status: "active" },
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]![0]).toContain("may not use Pinet");
  });

  it("accepts Stop on a new thread before the broker has recorded it", async () => {
    const { inbound, pressStop, beginSession } = await setup();
    // The adapter started the session on arrival; the thread row isn't written yet.
    await beginSession("D1", "105.1");

    await pressStop("D1", "105.1");

    expect(inbound.map((message) => message.threadId)).toEqual(["105.1"]);
  });

  it("ends, not restores, a rejected Stop's session when no run on that thread is tracked", async () => {
    const { broker, self, statusCalls, pressStop } = await setup();
    broker.db.createThread("106.1", "slack", "D1", null);
    broker.db.updateAgentStatus(self.id, "working"); // busy, but on another thread
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await pressStop("D1", "106.1", "U_STRANGER");

    expect(statusCalls).toEqual([{ channel_id: "D1", thread_ts: "106.1", status: "active" }]);
  });
});
