import * as crypto from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { partitionSlackStopEntries, type SlackStopRequest } from "./slack-stop.js";
import {
  type InboxMessage,
  type PinetControlCommand,
  type PinetRemoteControlRequestResult,
  type PinetSkinStatusVocabulary,
  type SlackBridgeSettings,
  buildPinetOwnerToken,
  buildPinetSkinAssignment,
  DEFAULT_PINET_SKIN_THEME,
  formatPinetSteeringMessage,
  normalizePinetSkinTheme,
  resolvePinetMeshAuth,
  syncBrokerInboxEntries,
} from "./helpers.js";
import { startBroker, type Broker } from "./broker/index.js";
import { SlackAdapter } from "./broker/adapters/slack.js";
import type { BrokerDB } from "./broker/schema.js";
import { readMeshSecret } from "./broker/auth.js";
import { DEFAULT_HEARTBEAT_TIMEOUT_MS } from "./broker/socket-server.js";
import { MessageRouter } from "./broker/router.js";
import {
  DEFAULT_BROKER_MAINTENANCE_INTERVAL_MS,
  DEFAULT_BUSY_ASSIGNMENT_AGE_MS,
  runBrokerMaintenancePass,
  type BrokerMaintenanceResult,
} from "./broker/maintenance.js";
import { HEARTBEAT_INTERVAL_MS } from "./broker/client.js";
import {
  type BrokerDeliveryState,
  isBrokerInboxIdTracked,
  markBrokerInboxIdsHandled,
  queueBrokerInboxIds,
  resetBrokerDeliveryState,
} from "./broker-delivery.js";
import type { AgentInfo, InboundMessage, MessageAdapter } from "./broker/types.js";
import {
  type ActivityLogEntry,
  type ActivityLogTone,
  type LoggedActivityLogEntry,
  type SlackActivityLogger,
} from "./activity-log.js";
import type { BrokerControlPlaneDashboardSnapshot } from "./broker/control-plane-dashboard.js";
import {
  type RalphLoopDeps,
  type RalphSnoozeStatus,
  clearRalphLoopSnooze,
  createRalphLoopState,
  getRalphLoopSnoozeStatus,
  setRalphLoopSnooze,
  startRalphLoop,
  stopRalphLoop,
} from "./ralph-loop.js";
import { TtlCache } from "./ttl-cache.js";
import { createBrokerGhostReaper } from "./broker/ghost-reaper.js";
import {
  buildPinetRuntimeAdapterBindings,
  connectPinetRuntimeAdapters,
  type PinetRuntimeAdapterFactory,
} from "./pinet-runtime-composition.js";
import { reportDiagnostic } from "@pinet/transport-core/diagnostics";

export interface BrokerRuntimeConnectResult {
  botUserId: string | null;
  recoveredBrokerMessages: number;
  recoveredTargetedBacklogCount: number;
  releasedBrokerClaims: number;
}

export interface BrokerRuntimeDeps {
  getSettings: () => SlackBridgeSettings;
  getAllowedUsers: () => Set<string> | null;
  getBrokerStableId: () => string;
  setBrokerStableId: (stableId: string) => void;
  getActiveSkinTheme: () => string | null;
  setActiveSkinTheme: (theme: string) => void;
  setAgentOwnerToken: (ownerToken: string) => void;
  getAgentMetadata: (
    role: "broker" | "worker",
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;
  applyLocalAgentIdentity: (name: string, emoji: string, personality: string | null) => void;
  buildSkinMetadata: (
    metadata: Record<string, unknown> | undefined,
    personality: string,
    statusVocabulary?: PinetSkinStatusVocabulary,
  ) => Record<string, unknown>;
  getMeshRoleFromMetadata: (
    metadata: Record<string, unknown> | undefined,
    fallback?: "broker" | "worker",
  ) => "broker" | "worker";
  handleInboundMessage: (input: {
    message: InboundMessage;
    broker: Broker;
    router: MessageRouter;
    selfId: string;
    ctx: ExtensionContext;
  }) => Promise<void> | void;
  pushInboxMessages: (messages: InboxMessage[]) => void;
  updateBadge: () => void;
  maybeDrainInboxIfIdle: (ctx: ExtensionContext) => boolean;
  deliverSteeringMessage: (text: string, ctx: ExtensionContext) => boolean;
  /** Act on a Slack Stop for one thread the broker's own agent owns (#1102). */
  handleSlackStop: (stop: SlackStopRequest, ctx: ExtensionContext) => void;
  requestRemoteControl: (
    command: PinetControlCommand,
    ctx: ExtensionContext,
  ) => PinetRemoteControlRequestResult;
  deferControlAck: (command: PinetControlCommand, inboxId: number) => void;
  runRemoteControl: (command: PinetControlCommand, ctx: ExtensionContext) => void;
  formatError: (error: unknown) => string;
  deliveryState: BrokerDeliveryState;
  onMaintenanceResult: (
    ctx: ExtensionContext,
    input: {
      result: BrokerMaintenanceResult;
      previousSignature: string;
      signature: string;
    },
  ) => void;
  onMaintenanceError: (ctx: ExtensionContext, error: unknown) => void;
  onScheduledWakeupError: (ctx: ExtensionContext, error: unknown) => void;
  onAgentStatusChange: (
    ctx: ExtensionContext,
    changedAgentId: string,
    status: "working" | "idle",
  ) => void;
  createActivityLogger: (onError: (error: unknown) => void) => SlackActivityLogger;
  formatTrackedAgent: (agentId: string) => string;
  summarizeTrackedAssignmentStatus: (
    status: "assigned" | "branch_pushed" | "pr_open" | "pr_merged" | "pr_closed",
    prNumber: number | null,
    branch: string | null,
  ) => { summary: string; tone: ActivityLogTone };
  sendMaintenanceMessage: (targetAgentId: string, body: string) => void;
  trySendFollowUp: (body: string, onDelivered: () => void) => void;
  refreshHomeTabs: (
    ctx: ExtensionContext,
    snapshot: BrokerControlPlaneDashboardSnapshot,
    refreshedAt: string,
    userIds?: string[],
  ) => Promise<void>;
  buildControlPlaneDashboardSnapshot: (
    input: Record<string, unknown>,
  ) => BrokerControlPlaneDashboardSnapshot;
  buildCurrentDashboardSnapshot: (
    openedAt?: string,
  ) => Promise<BrokerControlPlaneDashboardSnapshot | null>;
  createAdapterBindings: readonly PinetRuntimeAdapterFactory[];
  /**
   * Invoked when an authenticated local client asks this broker to shut down
   * gracefully (`admin.shutdown`, used by `/pinet start replace`). The
   * implementation should stop the Pinet runtime in the owning session and
   * notify its operator; the session itself stays alive.
   */
  onAdminShutdownRequested: (ctx: ExtensionContext) => Promise<void>;
}

function normalizeOptionalSetting(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function buildBrokerInPlaceSettingsSignature(settings: SlackBridgeSettings): string {
  const meshAuth = resolvePinetMeshAuth(settings);
  const effectiveMeshSecret = meshAuth.meshSecret
    ? meshAuth.meshSecret
    : meshAuth.meshSecretPath
      ? readMeshSecret(meshAuth.meshSecretPath)
      : null;
  const meshSecretFingerprint = effectiveMeshSecret
    ? crypto.createHash("sha256").update(effectiveMeshSecret).digest("hex")
    : null;
  return JSON.stringify({
    meshSecretFingerprint,
    meshSecretPath: meshAuth.meshSecretPath ?? null,
    imessageEnabled: settings.imessage?.enabled ?? false,
  });
}

export function resolveConfiguredBrokerSkinTheme(settings: SlackBridgeSettings): string {
  return normalizePinetSkinTheme(settings.skinTheme) ?? DEFAULT_PINET_SKIN_THEME;
}

export interface BrokerRuntime {
  connect: (ctx: ExtensionContext, signal?: AbortSignal) => Promise<BrokerRuntimeConnectResult>;
  reloadAdapters: (ctx: ExtensionContext) => Promise<{ botUserId: string | null }>;
  canReloadInPlace: () => boolean;
  disconnect: (options?: { releaseIdentity?: boolean }) => Promise<void>;
  claimThread: (threadTs: string, channelId: string, source?: string) => void;
  runMaintenance: (ctx: ExtensionContext) => void;
  markDelivered: (inboxIds: number[]) => void;
  startObservability: (ctx: ExtensionContext) => void;
  clearFollowUpPending: () => void;
  logActivity: (entry: ActivityLogEntry) => void;
  getRecentActivityEntries: (limit?: number) => ReadonlyArray<LoggedActivityLogEntry>;
  getBroker: () => Broker | null;
  getSelfId: () => string | null;
  getLastMaintenance: () => BrokerMaintenanceResult | null;
  getRalphSnoozeStatus: () => RalphSnoozeStatus;
  snoozeRalphLoop: (input: { durationMs: number; reason?: string | null }) => RalphSnoozeStatus;
  clearRalphSnooze: () => RalphSnoozeStatus;
  heartbeatTimerActive: () => boolean;
  maintenanceTimerActive: () => boolean;
  isConnected: () => boolean;
  getHomeTabViewerIds: () => string[];
  getLastHomeTabSnapshot: () => BrokerControlPlaneDashboardSnapshot | null;
  setLastHomeTabSnapshot: (snapshot: BrokerControlPlaneDashboardSnapshot | null) => void;
  getLastHomeTabRefreshAt: () => string | null;
  setLastHomeTabRefreshAt: (value: string | null) => void;
  getLastHomeTabError: () => string | null;
  setLastHomeTabError: (value: string | null) => void;
  publishCurrentHomeTabSafely: (
    userId: string,
    ctx: ExtensionContext,
    openedAt?: string,
  ) => Promise<boolean>;
}

export function createBrokerRuntime(deps: BrokerRuntimeDeps): BrokerRuntime {
  let activeBroker: Broker | null = null;
  let activeRouter: MessageRouter | null = null;
  let activeSelfId: string | null = null;
  let activeRuntimeAdapters: MessageAdapter[] = [];
  let activeInPlaceSettingsSignature: string | null = null;
  let brokerHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let brokerMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let brokerScheduledWakeupTimer: ReturnType<typeof setInterval> | null = null;
  let brokerMaintenanceRunning = false;
  let brokerScheduledWakeupRunning = false;
  let lastBrokerMaintenance: BrokerMaintenanceResult | null = null;
  let lastBrokerMaintenanceSignature = "";
  let activityLogger: SlackActivityLogger | null = null;
  let activityLogContext: ExtensionContext | null = null;
  let lastActivityLogFailureAt = 0;
  const brokerControlPlaneHomeTabViewers = new TtlCache<string, { openedAt: string }>({
    maxSize: 100,
    ttlMs: 12 * 60 * 60 * 1000,
  });
  let lastBrokerControlPlaneHomeTabSnapshot: BrokerControlPlaneDashboardSnapshot | null = null;
  let lastBrokerControlPlaneHomeTabRefreshAt: string | null = null;
  let lastBrokerControlPlaneHomeTabError: string | null = null;
  const ghostReaper = createBrokerGhostReaper({
    brokerAgentId: () => activeSelfId,
    getAgentById: (agentId) => activeBroker?.db.getAgentById(agentId) ?? null,
  });
  const ralphLoopState = createRalphLoopState();

  function ensureActivityLogger(): SlackActivityLogger {
    if (activityLogger) {
      return activityLogger;
    }

    activityLogger = deps.createActivityLogger((error) => {
      const formatted = deps.formatError(error);
      if (!activityLogContext?.hasUI) {
        reportDiagnostic("error", `[slack-bridge] activity log failed: ${formatted}`);
        return;
      }
      const now = Date.now();
      if (now - lastActivityLogFailureAt < 60_000) return;
      lastActivityLogFailureAt = now;
      activityLogContext.ui.notify(`Pinet activity log failed: ${formatted}`, "warning");
    });
    return activityLogger;
  }

  function stopBrokerHeartbeat(): void {
    if (!brokerHeartbeatTimer) return;
    clearInterval(brokerHeartbeatTimer);
    brokerHeartbeatTimer = null;
  }

  function startBrokerHeartbeat(): void {
    stopBrokerHeartbeat();
    if (!activeBroker || !activeSelfId) return;
    const broker = activeBroker;
    const selfId = activeSelfId;
    brokerHeartbeatTimer = setInterval(() => {
      try {
        broker.db.heartbeatAgent(selfId);
      } catch {
        /* best effort */
      }
    }, HEARTBEAT_INTERVAL_MS);
    brokerHeartbeatTimer.unref?.();
  }

  function stopBrokerMaintenance(): void {
    if (!brokerMaintenanceTimer) return;
    clearInterval(brokerMaintenanceTimer);
    brokerMaintenanceTimer = null;
  }

  function syncBrokerDbInbox(agentId: string, db: BrokerDB, ctx: ExtensionContext): void {
    db.recoverPendingTargetedBacklog(agentId);

    const unseen = db
      .getInbox(agentId)
      .filter((item) => !isBrokerInboxIdTracked(deps.deliveryState, item.entry.id));
    if (unseen.length === 0) {
      return;
    }

    // Slack Stop is scoped to one thread and must never be replayed (#1102).
    const slackStops = partitionSlackStopEntries(
      unseen.map((item) => ({
        inboxId: item.entry.id,
        message: { threadId: item.message.threadId, metadata: item.message.metadata },
        item,
      })),
    );
    if (slackStops.stops.length > 0) {
      db.markDelivered(
        [...slackStops.stops, ...slackStops.cancelled].map((entry) => entry.inboxId),
        agentId,
      );
      for (const { stop } of slackStops.stops) deps.handleSlackStop(stop, ctx);
    }
    const pending = slackStops.remaining.map((entry) => entry.item);
    if (pending.length === 0) {
      return;
    }

    const synced = syncBrokerInboxEntries(
      pending.map((item) => ({
        inboxId: item.entry.id,
        message: {
          threadId: item.message.threadId,
          sender:
            typeof item.message.metadata?.senderAgent === "string"
              ? item.message.metadata.senderAgent
              : item.message.sender,
          body: item.message.body,
          createdAt: item.message.createdAt,
          metadata: item.message.metadata,
        },
      })),
    );

    // Worker-key agents collaborate but may not control the broker. Use the broker-recorded
    // sender ID, not metadata.senderAgent, which callers can set on some routes.
    const workerSentInboxIds = new Set(
      pending.flatMap((item) =>
        db.getAgentById(item.message.sender)?.metadata?.pinetWorker ? [item.entry.id] : [],
      ),
    );
    const handledInboxIds = new Set<number>();
    const commandsToStart: PinetControlCommand[] = [];
    for (const entry of synced.controlEntries) {
      if (workerSentInboxIds.has(entry.inboxId)) {
        handledInboxIds.add(entry.inboxId);
        ctx.ui.notify(`Ignored ${entry.command} from a worker-key agent.`, "warning");
        continue;
      }
      try {
        const queued = deps.requestRemoteControl(entry.command, ctx);
        if (queued.ackDisposition === "immediate") {
          handledInboxIds.add(entry.inboxId);
        } else {
          deps.deferControlAck(queued.scheduledCommand, entry.inboxId);
        }
        if (queued.shouldStartNow) {
          commandsToStart.push(entry.command);
        }
      } catch (error) {
        ctx.ui.notify(`Pinet remote control failed: ${deps.formatError(error)}`, "error");
      }
    }

    if (handledInboxIds.size > 0) {
      db.markDelivered([...handledInboxIds], agentId);
    }

    for (const command of commandsToStart) {
      deps.runRemoteControl(command, ctx);
    }

    const steeredInboxIds: number[] = [];
    for (const entry of synced.steeringEntries) {
      try {
        if (deps.deliverSteeringMessage(formatPinetSteeringMessage(entry), ctx)) {
          steeredInboxIds.push(entry.inboxId);
        }
      } catch (error) {
        ctx.ui.notify(`Pinet steering delivery failed: ${deps.formatError(error)}`, "error");
      }
    }

    if (steeredInboxIds.length > 0) {
      db.markDelivered(steeredInboxIds, agentId);
    }

    if (synced.inboxMessages.length === 0) {
      return;
    }

    queueBrokerInboxIds(
      deps.deliveryState,
      synced.inboxMessages.flatMap((message) =>
        message.brokerInboxId != null ? [message.brokerInboxId] : [],
      ),
    );

    deps.pushInboxMessages(synced.inboxMessages);
    deps.updateBadge();
    deps.maybeDrainInboxIfIdle(ctx);
  }

  /** End Slack sessions left "working" by an agent that went away mid-run (#1102). */
  function endSlackAgentSessions(threads: Array<{ channel: string; threadTs: string }>): void {
    if (threads.length === 0) return;
    for (const adapter of activeRuntimeAdapters) {
      if (adapter instanceof SlackAdapter) {
        void adapter.endAgentSessions(threads).catch(() => undefined);
      }
    }
  }

  function slackThreadsOwnedBy(db: BrokerDB, agentId: string) {
    return db
      .getThreads(agentId)
      .flatMap((thread) =>
        thread.source === "slack" && thread.channel
          ? [{ channel: thread.channel, threadTs: thread.threadId }]
          : [],
      );
  }

  function runMaintenance(ctx: ExtensionContext): void {
    if (!activeBroker || !activeSelfId || brokerMaintenanceRunning) return;

    brokerMaintenanceRunning = true;
    try {
      // The pass releases a reaped agent's threads, so note the threads of agents
      // that may be reaped first, to end their Slack sessions afterwards (#1102).
      const staleBefore = Date.now() - DEFAULT_HEARTBEAT_TIMEOUT_MS;
      const threadsOfAgentsAtRisk = new Map(
        activeBroker.db
          .getAllAgents()
          .filter(
            (agent) =>
              agent.id !== activeSelfId &&
              (agent.disconnectedAt != null || Date.parse(agent.lastHeartbeat) <= staleBefore),
          )
          .map((agent) => [agent.id, slackThreadsOwnedBy(activeBroker!.db as BrokerDB, agent.id)]),
      );
      const result = runBrokerMaintenancePass(activeBroker.db, {
        brokerAgentId: activeSelfId,
        staleAfterMs: DEFAULT_HEARTBEAT_TIMEOUT_MS,
        busyAssignmentAgeMs: DEFAULT_BUSY_ASSIGNMENT_AGE_MS,
      });
      const staleAgents = result.reapedAgentIds
        .map((agentId) => activeBroker?.db.getAgentById(agentId) ?? null)
        .filter((agent): agent is AgentInfo => agent !== null);
      const processReap = ghostReaper.reapGhosts(staleAgents);
      const orphanedSessions = result.reapedAgentIds.flatMap(
        (agentId) => threadsOfAgentsAtRisk.get(agentId) ?? [],
      );
      endSlackAgentSessions(orphanedSessions);
      if (processReap.signaledAgentIds.length > 0) {
        result.anomalies.push(
          `signaled ${processReap.signaledAgentIds.length} broker-managed ghost process${processReap.signaledAgentIds.length === 1 ? "" : "es"}`,
        );
      }
      syncBrokerDbInbox(activeSelfId, activeBroker.db as BrokerDB, ctx);
      lastBrokerMaintenance = result;

      const previousSignature = lastBrokerMaintenanceSignature;
      const signature = result.anomalies.join("|");
      deps.onMaintenanceResult(ctx, { result, previousSignature, signature });
      lastBrokerMaintenanceSignature = signature;
    } catch (error) {
      deps.onMaintenanceError(ctx, error);
    } finally {
      brokerMaintenanceRunning = false;
    }
  }

  function startBrokerMaintenance(ctx: ExtensionContext): void {
    stopBrokerMaintenance();
    brokerMaintenanceTimer = setInterval(() => {
      runMaintenance(ctx);
    }, DEFAULT_BROKER_MAINTENANCE_INTERVAL_MS);
    brokerMaintenanceTimer.unref?.();
    runMaintenance(ctx);
  }

  function runBrokerScheduledWakeups(ctx: ExtensionContext): void {
    if (!activeBroker || brokerScheduledWakeupRunning) return;

    brokerScheduledWakeupRunning = true;
    try {
      const deliveries = (activeBroker.db as BrokerDB).deliverDueScheduledWakeups();
      if (deliveries.length > 0 && activeSelfId) {
        syncBrokerDbInbox(activeSelfId, activeBroker.db as BrokerDB, ctx);
      }
    } catch (error) {
      deps.onScheduledWakeupError(ctx, error);
    } finally {
      brokerScheduledWakeupRunning = false;
    }
  }

  function stopBrokerScheduledWakeups(): void {
    brokerScheduledWakeupRunning = false;
    if (!brokerScheduledWakeupTimer) return;
    clearInterval(brokerScheduledWakeupTimer);
    brokerScheduledWakeupTimer = null;
  }

  function startBrokerScheduledWakeups(ctx: ExtensionContext): void {
    stopBrokerScheduledWakeups();
    brokerScheduledWakeupTimer = setInterval(() => {
      runBrokerScheduledWakeups(ctx);
    }, 1000);
    brokerScheduledWakeupTimer.unref?.();
    runBrokerScheduledWakeups(ctx);
  }

  function getRalphLoopDeps(): RalphLoopDeps {
    return {
      getBrokerDb: () => (activeBroker?.db as BrokerDB | undefined) ?? null,
      getBrokerAgentId: () => activeSelfId,
      heartbeatTimerActive: () => brokerHeartbeatTimer != null,
      maintenanceTimerActive: () => brokerMaintenanceTimer != null,
      runMaintenance: (ctx) => runMaintenance(ctx),
      sendMaintenanceMessage: (targetAgentId, body) =>
        deps.sendMaintenanceMessage(targetAgentId, body),
      trySendFollowUp: (body, onDelivered) => deps.trySendFollowUp(body, onDelivered),
      logActivity: (entry) => {
        if (!activeBroker) {
          return;
        }
        ensureActivityLogger().log(entry);
      },
      formatTrackedAgent: (agentId) => deps.formatTrackedAgent(agentId),
      summarizeTrackedAssignmentStatus: (status, prNumber, branch) =>
        deps.summarizeTrackedAssignmentStatus(
          status as Parameters<typeof deps.summarizeTrackedAssignmentStatus>[0],
          prNumber,
          branch,
        ),
      refreshHomeTabs: (ctx, snapshot, refreshedAt) =>
        deps.refreshHomeTabs(ctx, snapshot, refreshedAt),
      getLastMaintenance: () => lastBrokerMaintenance,
      getSettings: () => deps.getSettings(),
      buildControlPlaneDashboardSnapshot: (input) => deps.buildControlPlaneDashboardSnapshot(input),
      setLastHomeTabSnapshot: (snapshot) => {
        lastBrokerControlPlaneHomeTabSnapshot = snapshot;
      },
      getLastHomeTabError: () => lastBrokerControlPlaneHomeTabError,
      setLastHomeTabError: (error) => {
        lastBrokerControlPlaneHomeTabError = error;
      },
    };
  }

  function startObservability(ctx: ExtensionContext): void {
    if (!activeBroker) {
      return;
    }
    activityLogContext = ctx;
    startRalphLoop(ctx, ralphLoopState, getRalphLoopDeps());
  }

  function stopObservability(): void {
    stopRalphLoop(ralphLoopState);
    brokerControlPlaneHomeTabViewers.clear();
    lastBrokerControlPlaneHomeTabSnapshot = null;
    lastBrokerControlPlaneHomeTabRefreshAt = null;
    lastBrokerControlPlaneHomeTabError = null;
    activityLogger?.clearPending();
    activityLogContext = null;
  }

  async function publishCurrentHomeTabSafely(
    userId: string,
    ctx: ExtensionContext,
    openedAt: string = new Date().toISOString(),
  ): Promise<boolean> {
    if (!activeBroker) {
      return false;
    }

    activityLogContext = ctx;
    brokerControlPlaneHomeTabViewers.set(userId, { openedAt });

    try {
      const snapshot =
        (await deps.buildCurrentDashboardSnapshot(openedAt)) ??
        lastBrokerControlPlaneHomeTabSnapshot;
      if (!snapshot) {
        return false;
      }
      await deps.refreshHomeTabs(ctx, snapshot, openedAt, [userId]);
      return true;
    } catch (error) {
      const homeTabMessage = `Pinet Home tab publish failed: ${deps.formatError(error)}`;
      if (homeTabMessage !== lastBrokerControlPlaneHomeTabError) {
        ctx.ui.notify(homeTabMessage, "warning");
      }
      lastBrokerControlPlaneHomeTabError = homeTabMessage;
      return false;
    }
  }

  async function disconnect(options: { releaseIdentity?: boolean } = {}): Promise<void> {
    stopObservability();
    stopBrokerHeartbeat();
    stopBrokerMaintenance();
    stopBrokerScheduledWakeups();
    ghostReaper.dispose();
    brokerMaintenanceRunning = false;
    brokerScheduledWakeupRunning = false;

    if (activeBroker) {
      try {
        if (options.releaseIdentity && activeSelfId) {
          activeBroker.db.unregisterAgent(activeSelfId);
        }
        await activeBroker.stop();
      } catch {
        /* best effort */
      }
    }

    activeBroker = null;
    activeRouter = null;
    activeSelfId = null;
    activeRuntimeAdapters = [];
    activeInPlaceSettingsSignature = null;
    lastBrokerMaintenance = null;
    lastBrokerMaintenanceSignature = "";
    resetBrokerDeliveryState(deps.deliveryState);
  }

  return {
    async connect(
      ctx: ExtensionContext,
      signal?: AbortSignal,
    ): Promise<BrokerRuntimeConnectResult> {
      signal?.throwIfAborted();
      const settings = deps.getSettings();
      const meshAuth = resolvePinetMeshAuth(settings);
      const allowedUsers = deps.getAllowedUsers();
      const broker = await startBroker({
        ...(meshAuth.meshSecret ? { meshSecret: meshAuth.meshSecret } : {}),
        ...(meshAuth.meshSecretPath ? { meshSecretPath: meshAuth.meshSecretPath } : {}),
      });
      let selfId: string | null = null;
      activityLogContext = ctx;

      try {
        signal?.throwIfAborted();
        broker.db.setAllowedUsers(allowedUsers);
        const router = new MessageRouter(broker.db);
        const persistedBrokerStableId =
          normalizeOptionalSetting(broker.db.getSetting<string>("pinet.brokerStableId")) ??
          broker.db
            .getAllAgents()
            .flatMap((agent) => {
              const stableId = normalizeOptionalSetting(agent.stableId);
              if (!stableId) {
                return [];
              }
              if (
                deps.getMeshRoleFromMetadata(agent.metadata ?? undefined, "worker") !== "broker"
              ) {
                return [];
              }
              const lastSeenMs = Date.parse(agent.lastSeen);
              const connectedAtMs = Date.parse(agent.connectedAt);
              const recencyMs = Number.isNaN(lastSeenMs)
                ? Number.isNaN(connectedAtMs)
                  ? 0
                  : connectedAtMs
                : lastSeenMs;
              return [{ stableId, recencyMs }];
            })
            .sort((left, right) => right.recencyMs - left.recencyMs)[0]?.stableId ??
          null;
        const brokerStableId = persistedBrokerStableId ?? deps.getBrokerStableId();
        deps.setBrokerStableId(brokerStableId);
        broker.db.setSetting("pinet.brokerStableId", brokerStableId);
        deps.setAgentOwnerToken(buildPinetOwnerToken(brokerStableId));

        const activeSkinTheme = resolveConfiguredBrokerSkinTheme(deps.getSettings());
        deps.setActiveSkinTheme(activeSkinTheme);
        broker.db.setSetting("pinet.skinTheme", activeSkinTheme);
        broker.server.setAgentRegistrationResolver((registration) => {
          const theme = deps.getActiveSkinTheme() ?? DEFAULT_PINET_SKIN_THEME;
          const assignment = buildPinetSkinAssignment({
            theme,
            role: deps.getMeshRoleFromMetadata(registration.metadata, "worker"),
            seed: registration.stableId ?? registration.agentId,
          });
          return {
            name: assignment.name,
            emoji: assignment.emoji,
            metadata: deps.buildSkinMetadata(
              registration.metadata,
              assignment.personality,
              assignment.statusVocabulary,
            ),
          };
        });

        const selfAssignment = buildPinetSkinAssignment({
          theme: activeSkinTheme,
          role: "broker",
          seed: brokerStableId,
        });
        const agentMetadata = await deps.getAgentMetadata("broker", signal);
        signal?.throwIfAborted();
        const selfAgent = broker.db.registerAgent(
          ctx.sessionManager.getLeafId() ?? `broker-${process.pid}`,
          selfAssignment.name,
          selfAssignment.emoji,
          process.pid,
          deps.buildSkinMetadata(
            agentMetadata,
            selfAssignment.personality,
            selfAssignment.statusVocabulary,
          ),
          brokerStableId,
        );
        selfId = selfAgent.id;
        deps.applyLocalAgentIdentity(selfAgent.name, selfAgent.emoji, selfAssignment.personality);

        const brokerSelfId = selfId;
        const adapterBindings = await buildPinetRuntimeAdapterBindings(deps.createAdapterBindings, {
          broker,
          router,
          selfId: brokerSelfId,
          ctx,
        });
        const adapterConnectResult = await connectPinetRuntimeAdapters({
          broker,
          bindings: adapterBindings,
          onInbound: (message) => {
            void deps.handleInboundMessage({ message, broker, router, selfId: brokerSelfId, ctx });
          },
          signal,
        });
        signal?.throwIfAborted();

        activeBroker = broker;
        activeRuntimeAdapters = adapterBindings.map((binding) => binding.adapter);
        activeInPlaceSettingsSignature = buildBrokerInPlaceSettingsSignature(settings);
        activeRouter = router;
        activeSelfId = brokerSelfId;
        resetBrokerDeliveryState(deps.deliveryState);

        const releasedBrokerClaims = broker.db.releaseThreadClaims(brokerSelfId);
        const recoveredTargetedBacklogCount = broker.db.recoverPendingTargetedBacklog(brokerSelfId);
        const recoveredBrokerMessages = broker.db.getPendingInboxCount(brokerSelfId);
        syncBrokerDbInbox(brokerSelfId, broker.db as BrokerDB, ctx);

        broker.server.onAgentMessage((targetAgentId) => {
          if (targetAgentId !== brokerSelfId) return;
          syncBrokerDbInbox(brokerSelfId, broker.db as BrokerDB, ctx);
        });
        // A worker that crashed and came straight back under the same identity is
        // never reaped, so end the sessions its old process left working (#1102).
        broker.server.onAgentProcessRestart?.((restartedAgentId) => {
          endSlackAgentSessions(slackThreadsOwnedBy(broker.db as BrokerDB, restartedAgentId));
        });
        broker.server.onAgentStatusChange((changedAgentId, status) => {
          if (status === "idle") {
            runMaintenance(ctx);
          }
          deps.onAgentStatusChange(ctx, changedAgentId, status);
        });
        broker.server.setAdminShutdownHandler(() => deps.onAdminShutdownRequested(ctx));

        startBrokerHeartbeat();
        startBrokerMaintenance(ctx);
        startBrokerScheduledWakeups(ctx);

        return {
          botUserId: adapterConnectResult.botUserId,
          recoveredBrokerMessages,
          recoveredTargetedBacklogCount,
          releasedBrokerClaims,
        };
      } catch (error) {
        try {
          if (selfId) {
            broker.db.unregisterAgent(selfId);
          }
        } catch {
          /* best effort */
        }
        try {
          await broker.stop();
        } catch {
          /* best effort */
        }
        activeBroker = null;
        activeRouter = null;
        activeSelfId = null;
        activeRuntimeAdapters = [];
        activeInPlaceSettingsSignature = null;
        lastBrokerMaintenance = null;
        lastBrokerMaintenanceSignature = "";
        resetBrokerDeliveryState(deps.deliveryState);
        stopObservability();
        throw error;
      }
    },

    async reloadAdapters(ctx: ExtensionContext): Promise<{ botUserId: string | null }> {
      if (!activeBroker || !activeRouter || !activeSelfId) {
        throw new Error("Pinet broker is not running.");
      }

      const broker = activeBroker;
      const router = activeRouter;
      const selfId = activeSelfId;
      const bindings = await buildPinetRuntimeAdapterBindings(deps.createAdapterBindings, {
        broker,
        router,
        selfId,
        ctx,
      });
      const nextAdapters = bindings.map((binding) => binding.adapter);
      const activeSkinTheme = resolveConfiguredBrokerSkinTheme(deps.getSettings());
      const selfAssignment = buildPinetSkinAssignment({
        theme: activeSkinTheme,
        role: "broker",
        seed: deps.getBrokerStableId(),
      });
      deps.setActiveSkinTheme(activeSkinTheme);
      const selfMetadata = deps.buildSkinMetadata(
        await deps.getAgentMetadata("broker"),
        selfAssignment.personality,
        selfAssignment.statusVocabulary,
      );

      const previousRuntimeAdapters = activeRuntimeAdapters;
      activeRuntimeAdapters = [];
      await broker.removeAdapters(previousRuntimeAdapters);
      broker.db.setAllowedUsers(deps.getAllowedUsers());
      broker.db.setSetting("pinet.skinTheme", activeSkinTheme);
      broker.db.updateAgentIdentity(selfId, {
        name: selfAssignment.name,
        emoji: selfAssignment.emoji,
        metadata: selfMetadata,
      });
      deps.applyLocalAgentIdentity(
        selfAssignment.name,
        selfAssignment.emoji,
        selfAssignment.personality,
      );

      try {
        const result = await connectPinetRuntimeAdapters({
          broker,
          bindings,
          onInbound: (message) => {
            void deps.handleInboundMessage({ message, broker, router, selfId, ctx });
          },
        });
        activeRuntimeAdapters = nextAdapters;
        return result;
      } catch (error) {
        try {
          await broker.removeAdapters(nextAdapters);
        } catch {
          /* preserve the adapter connection error */
        }
        throw error;
      }
    },

    canReloadInPlace(): boolean {
      try {
        return (
          activeInPlaceSettingsSignature !== null &&
          activeInPlaceSettingsSignature === buildBrokerInPlaceSettingsSignature(deps.getSettings())
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Cannot reload Pinet broker because the mesh secret could not be read: ${detail}. The existing broker remains running; restore the secret and retry /pinet start.`,
        );
      }
    },

    async disconnect(options = {}): Promise<void> {
      await disconnect(options);
    },

    claimThread(threadTs: string, channelId: string, source = "slack"): void {
      if (!activeRouter || !activeSelfId) {
        return;
      }
      activeRouter.claimThread(threadTs, activeSelfId, channelId, source);
    },

    runMaintenance(ctx: ExtensionContext): void {
      runMaintenance(ctx);
    },

    markDelivered(inboxIds: number[]): void {
      if (!activeBroker || !activeSelfId || inboxIds.length === 0) {
        return;
      }
      activeBroker.db.markDelivered(inboxIds, activeSelfId);
      markBrokerInboxIdsHandled(deps.deliveryState, inboxIds);
    },

    startObservability(ctx: ExtensionContext): void {
      startObservability(ctx);
    },

    clearFollowUpPending(): void {
      ralphLoopState.followUpPending = false;
    },

    logActivity(entry: ActivityLogEntry): void {
      if (!activeBroker) {
        return;
      }
      ensureActivityLogger().log(entry);
    },

    getRecentActivityEntries(limit = 20): ReadonlyArray<LoggedActivityLogEntry> {
      return activityLogger?.getRecentEntries(limit) ?? [];
    },

    getBroker(): Broker | null {
      return activeBroker;
    },

    getSelfId(): string | null {
      return activeSelfId;
    },

    getLastMaintenance(): BrokerMaintenanceResult | null {
      return lastBrokerMaintenance;
    },

    getRalphSnoozeStatus(): RalphSnoozeStatus {
      return getRalphLoopSnoozeStatus(ralphLoopState);
    },

    snoozeRalphLoop(input): RalphSnoozeStatus {
      return setRalphLoopSnooze(ralphLoopState, {
        durationMs: input.durationMs,
        reason: input.reason,
        source: "manual",
      });
    },

    clearRalphSnooze(): RalphSnoozeStatus {
      clearRalphLoopSnooze(ralphLoopState);
      return getRalphLoopSnoozeStatus(ralphLoopState);
    },

    heartbeatTimerActive(): boolean {
      return brokerHeartbeatTimer != null;
    },

    maintenanceTimerActive(): boolean {
      return brokerMaintenanceTimer != null;
    },

    isConnected(): boolean {
      return activeBroker != null;
    },

    getHomeTabViewerIds(): string[] {
      return [...brokerControlPlaneHomeTabViewers.entries()].map(([userId]) => userId);
    },

    getLastHomeTabSnapshot(): BrokerControlPlaneDashboardSnapshot | null {
      return lastBrokerControlPlaneHomeTabSnapshot;
    },

    setLastHomeTabSnapshot(snapshot: BrokerControlPlaneDashboardSnapshot | null): void {
      lastBrokerControlPlaneHomeTabSnapshot = snapshot;
    },

    getLastHomeTabRefreshAt(): string | null {
      return lastBrokerControlPlaneHomeTabRefreshAt;
    },

    setLastHomeTabRefreshAt(value: string | null): void {
      lastBrokerControlPlaneHomeTabRefreshAt = value;
    },

    getLastHomeTabError(): string | null {
      return lastBrokerControlPlaneHomeTabError;
    },

    setLastHomeTabError(value: string | null): void {
      lastBrokerControlPlaneHomeTabError = value;
    },

    async publishCurrentHomeTabSafely(
      userId: string,
      ctx: ExtensionContext,
      openedAt = new Date().toISOString(),
    ): Promise<boolean> {
      return publishCurrentHomeTabSafely(userId, ctx, openedAt);
    },
  };
}
