import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TEAM_NUDGE_CUSTOM_TYPE, TeamRuntimeController } from "../src/hooks.ts";
import { ENV_HUB_TOKEN, ENV_HUB_URL, ENV_WORKER_AGENT, ENV_WORKER_SESSION_ID } from "../src/workers.ts";

const tempDirs: string[] = [];
const controllers: { ctrl: TeamRuntimeController; ctx: ExtensionContext }[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-hooks-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = 0;
  while (controllers.length > 0) {
    const item = controllers.pop();
    if (item) await item.ctrl.onSessionShutdown(item.ctx);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TeamRuntimeController (Hub Mode vs Worker Mode)", () => {
  test("factory/constructor is completely inert until session_start, and Hub Mode starts loopback hub without mutating mcp.json", async () => {
    const cwd = makeDir();
    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    const unregisteredMcp: string[] = [];
    const statuses: { key: string; text: string | undefined }[] = [];
    const sentMessages: { msg: Record<string, unknown>; opts: Record<string, unknown> }[] = [];
    const notices: { message: string; type?: string }[] = [];
    let isIdle = true;

    const fakePi = {
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer(name: string) {
        unregisteredMcp.push(name);
      },
      sendMessage(msg: Record<string, unknown>, opts: Record<string, unknown>) {
        sentMessages.push({ msg, opts });
      },
    } as unknown as ExtensionAPI;

    const fakeCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isIdle: () => isIdle,
      isProjectTrusted: () => true,
      sessionManager: {
        getSessionFile: () => join(cwd, "main.jsonl"),
        getSessionDir: () => cwd,
      },
      ui: {
        setStatus(key: string, text: string | undefined) {
          statuses.push({ key, text });
        },
        notify(message: string, type?: string) {
          notices.push({ message, type });
        },
      },
    } as unknown as ExtensionContext;

    // Constructor starts nothing (non-session Pi invocations stay inert)
    const reconciled: { cwd: string; trusted: boolean }[] = [];
    const ctrl = new TeamRuntimeController(fakePi, {
      env: {},
      maxAutonomousWakeups: 2,
      reconcileSkillsFn: (options) => {
        reconciled.push({ cwd: options.cwd, trusted: options.trusted });
        return {
          projectRoot: options.cwd,
          skillsRoot: join(options.cwd, ".agents", "skills"),
          results: [{ skill: "team-coordination", outcome: "created" }],
        };
      },
    });
    expect(ctrl.hub).toBeUndefined();
    expect(registeredMcp).toHaveLength(0);

    await ctrl.onSessionStart(fakeCtx);
    controllers.push({ ctrl, ctx: fakeCtx });

    expect(reconciled).toEqual([{ cwd, trusted: true }]);

    expect(ctrl.hub).toBeDefined();
    expect(registeredMcp).toHaveLength(1);
    expect(registeredMcp[0]?.name).toBe("team");
    expect(String(registeredMcp[0]?.config.url)).toContain("http://127.0.0.1:");
    expect(registeredMcp[0]?.config.exposure).toBe("direct");
    expect(existsSync(join(cwd, "mcp.json"))).toBe(false);
    expect(existsSync(join(cwd, ".pi"))).toBe(false);

    // Hub Mode leaves prompt contextFiles untouched but exposes newly materialized skills to discovery
    const contextFiles = [{ path: join(cwd, "AGENTS.md"), content: "workspace" }];
    ctrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, fakeCtx);
    expect(contextFiles).toHaveLength(1);
    expect(ctrl.onResourcesDiscover(fakeCtx)).toEqual({
      skillPaths: [join(cwd, ".agents", "skills", "team-coordination")],
    });

    // Idle wakeup when message arrives for main
    const hub = ctrl.hub;
    if (!hub) throw new Error("Expected hub");
    const msg1 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 1 done",
    });
    await ctrl.handleIncomingMessage({
      conversation: msg1.conversation,
      sender: "backend",
      messageId: msg1.message.id,
      participants: msg1.participants,
    });
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.msg.customType).toBe(TEAM_NUDGE_CUSTOM_TYPE);
    expect(sentMessages[0]?.opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });

    // Busy run shows arrival toast without interrupting turn, then coalesces at agent_before_settle
    isIdle = false;
    const msg2 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 2 done",
    });
    const msg3 = hub.conversations.sendMessage({
      sender: "frontend",
      to: ["main"],
      topic: "ui",
      body: "UI ready",
    });
    await ctrl.handleIncomingMessage({
      conversation: msg2.conversation,
      sender: "backend",
      messageId: msg2.message.id,
      participants: msg2.participants,
    });
    await ctrl.handleIncomingMessage({
      conversation: msg3.conversation,
      sender: "frontend",
      messageId: msg3.message.id,
      participants: msg3.participants,
    });
    expect(sentMessages).toHaveLength(1); // No mid-turn sendMessage
    expect(notices.some((n) => n.message.includes("#plan"))).toBe(true);

    const settle1 = await ctrl.onAgentBeforeSettle([], fakeCtx);
    expect(settle1?.continue).toBe(true);
    expect(settle1?.entries).toHaveLength(1);
    expect(JSON.stringify(settle1?.entries[0])).toContain("#plan");
    expect(JSON.stringify(settle1?.entries[0])).toContain("#ui");

    // Re-entering agent_before_settle with no newer messages returns undefined (watermark prevents loop)
    expect(await ctrl.onAgentBeforeSettle([], fakeCtx)).toBeUndefined();

    // Autonomous wakeup cap (2) reached -> suppresses 3rd wakeup and warns once
    const msg4 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "plan",
      body: "Step 3",
    });
    isIdle = true;
    await ctrl.handleIncomingMessage({
      conversation: msg4.conversation,
      sender: "backend",
      messageId: msg4.message.id,
      participants: msg4.participants,
    });
    expect(sentMessages).toHaveLength(1);
    expect(notices.some((n) => n.message.includes("wakeup cap (2) reached"))).toBe(true);

    // Human input resets cap; Escape abort pauses until newer message or human prompt
    ctrl.onHumanInput();
    expect(ctrl.stateSnapshot.autonomousCount).toBe(0);
    ctrl.onAgentSettled(true, fakeCtx);
    expect(ctrl.stateSnapshot.abortedPaused).toBe(true);
    expect(await ctrl.onAgentBeforeSettle([], fakeCtx)).toBeUndefined();

    // Shutdown unregisters MCP and clears footer
    await ctrl.onSessionShutdown(fakeCtx);
    controllers.pop();
    expect(unregisteredMcp).toEqual(["team"]);
    expect(statuses[statuses.length - 1]).toEqual({ key: "team", text: undefined });
  });

  test("Worker Mode connects to parent's hub, stacks stripped AGENTS.md, gates skills on trust, and skips nested hub & TUI", async () => {
    const cwd = makeDir();
    mkdirSync(join(cwd, ".agents", "backend", "skills", "db-migrate"), { recursive: true });
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      [
        "---",
        "name: backend",
        "description: Backend specialist.",
        "metadata:",
        "  model: anthropic/claude-sonnet-4-5",
        "  thinking: xhigh",
        "---",
        "",
        "# Backend Worker Prompt",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents", "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run migrations.\n---\n# Body\n",
      "utf8",
    );

    const registeredMcp: { name: string; config: Record<string, unknown> }[] = [];
    let trusted = true;
    let closedClient = false;
    const workerSent: unknown[] = [];
    let pendingItems: {
      conversation: string;
      latestMessageId: number;
      unreadCount: number;
      senders: string[];
    }[] = [];
    let ackCount = 0;
    let reconnectCallback: (() => void) | undefined;
    let failSend = false;

    const fakePi = {
      registerMcpServer(name: string, config: Record<string, unknown>) {
        registeredMcp.push({ name, config });
      },
      unregisterMcpServer() {},
      sendMessage(message: unknown) {
        if (failSend) throw new Error("send failed");
        workerSent.push(message);
      },
    } as unknown as ExtensionAPI;

    const rpcCtx = {
      cwd,
      mode: "rpc",
      hasUI: true, // RPC mode provides an extension UI bridge; worker MUST still skip TUI calls!
      isIdle: () => true,
      isProjectTrusted: () => trusted,
      sessionManager: {},
      ui: {
        setStatus() {
          throw new Error("Worker must never call ctx.ui.setStatus");
        },
        notify() {
          throw new Error("Worker must never call ctx.ui.notify");
        },
      },
    } as unknown as ExtensionContext;

    const workerCtrl = new TeamRuntimeController(fakePi, {
      env: {
        [ENV_HUB_URL]: "http://127.0.0.1:43210",
        [ENV_HUB_TOKEN]: "tok-abc",
        [ENV_WORKER_AGENT]: "backend",
        [ENV_WORKER_SESSION_ID]: "sess-99",
      },
      reconcileSkillsFn: () => {
        throw new Error("Worker must never reconcile project skills");
      },
      connectWorkerFn: async (options) => {
        reconnectCallback = options.onReconnect;
        return {
          getPendingNudges: async () => ({ items: pendingItems, unreadTotal: pendingItems.length }),
          ackNotified: async () => {
            ackCount += 1;
            pendingItems = [];
          },
          close: () => {
            closedClient = true;
          },
        } as never;
      },
    });

    await workerCtrl.onSessionStart(rpcCtx);
    controllers.push({ ctrl: workerCtrl, ctx: rpcCtx });

    expect(workerCtrl.hub).toBeUndefined();
    expect(registeredMcp).toEqual([
      {
        name: "team",
        config: {
          url: "http://127.0.0.1:43210/mcp",
          headers: {
            Authorization: "Bearer tok-abc",
            "X-Team-Session-Id": "sess-99",
          },
          exposure: "direct",
          description: "Unified team catalog and async peer messaging.",
        },
      },
    ]);

    // Trusted vs untrusted skill discovery
    expect(workerCtrl.onResourcesDiscover(rpcCtx)).toEqual({
      skillPaths: [join(cwd, ".agents", "backend", "skills")],
    });
    trusted = false;
    expect(workerCtrl.onResourcesDiscover(rpcCtx)).toBeUndefined();

    // Stacked frontmatter-stripped AGENTS.md without duplication across turns
    const contextFiles = [
      { path: "/global/AGENTS.md", content: "global" },
      { path: join(cwd, "AGENTS.md"), content: "workspace" },
    ];
    workerCtrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, rpcCtx);
    workerCtrl.onBeforeAgentStart({ systemPromptOptions: { contextFiles } as never }, rpcCtx);
    expect(contextFiles).toHaveLength(3);
    expect(contextFiles[2]).toEqual({
      path: join(cwd, ".agents", "backend", "AGENTS.md"),
      content: "# Backend Worker Prompt",
    });

    // A reconnect sweep delivers a nudge that arrived while the stream was down
    pendingItems = [{ conversation: "plan", latestMessageId: 7, unreadCount: 1, senders: ["main"] }];
    reconnectCallback?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(1);
    expect(ackCount).toBe(1);

    // The settle sweep recovers a message that arrived after the last boundary
    pendingItems = [{ conversation: "plan", latestMessageId: 8, unreadCount: 1, senders: ["main"] }];
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(2);
    expect(ackCount).toBe(2);

    // A failed send leaves the nudge unacknowledged so the next sweep retries it
    pendingItems = [{ conversation: "plan", latestMessageId: 9, unreadCount: 1, senders: ["main"] }];
    failSend = true;
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(2);
    expect(ackCount).toBe(2);
    failSend = false;
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(3);
    expect(ackCount).toBe(3);

    // Nothing pending: no duplicate nudge
    workerCtrl.onAgentSettled(false, rpcCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(workerSent).toHaveLength(3);

    await workerCtrl.onSessionShutdown(rpcCtx);
    controllers.pop();
    expect(closedClient).toBe(true);
  });

  test("Hub Mode runs safely in non-interactive headless print mode (hasUI: false) without touching TUI widgets", async () => {
    const cwd = makeDir();
    const sentMessages: unknown[] = [];

    const fakePi = {
      registerMcpServer() {},
      unregisterMcpServer() {},
      sendMessage(msg: unknown) {
        sentMessages.push(msg);
      },
    } as unknown as ExtensionAPI;

    let isIdle = false;
    const printCtx = {
      cwd,
      mode: "print",
      hasUI: false,
      isIdle: () => isIdle,
      isProjectTrusted: () => true,
      sessionManager: {},
      ui: {
        setStatus() {
          throw new Error("Headless print Hub Mode must never call ctx.ui.setStatus");
        },
        notify() {
          throw new Error("Headless print Hub Mode must never call ctx.ui.notify");
        },
      },
    } as unknown as ExtensionContext;

    const ctrl = new TeamRuntimeController(fakePi, { env: {}, maxAutonomousWakeups: 1 });
    await ctrl.onSessionStart(printCtx);
    controllers.push({ ctrl, ctx: printCtx });

    const hub = ctrl.hub;
    if (!hub) throw new Error("Expected hub in print mode");

    // Busy incoming message skips toast; settle injects nudge; hitting cap skips warning toast
    const m1 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "ci",
      body: "Build green",
    });
    await ctrl.handleIncomingMessage({
      conversation: m1.conversation,
      sender: "backend",
      messageId: m1.message.id,
      participants: m1.participants,
    });
    const settled = await ctrl.onAgentBeforeSettle([], printCtx);
    expect(settled?.continue).toBe(true);

    // Cap reached while idle in headless mode suppresses wakeup without calling ctx.ui.notify
    isIdle = true;
    const m2 = hub.conversations.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "ci",
      body: "Second update",
    });
    await ctrl.handleIncomingMessage({
      conversation: m2.conversation,
      sender: "backend",
      messageId: m2.message.id,
      participants: m2.participants,
    });
    expect(sentMessages).toHaveLength(0);

    await ctrl.onSessionShutdown(printCtx);
    controllers.pop();
  });
});
