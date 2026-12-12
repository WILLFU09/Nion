#!/usr/bin/env bun
/**
 * 白境（Baijing）阶段 0 —— Codeg 无头引擎真机握手验收脚本
 *
 * 仅依赖 Bun / Node 内置 API，不依赖 package.json 第三方包。
 * 验证项：
 *   1. --version 探查与受控无黑窗启动（windowsHide: true, CODEG_PORT=0, 隔离 %TEMP% 数据目录）
 *   2. 启动输出解析随机空闲端口与临时生成 Bearer Token
 *   3. HTTP RPC：未鉴权拒绝（401） + 鉴权放行（health / acp_list_agents / terminal_list / debug/event_metrics）
 *   4. WebSocket /ws/events：未鉴权拒绝 + 双子协议握手 + __ready__ 首帧
 *   5. PTY 实时流与断线游标补帧（terminal_spawn -> terminal_write -> WS 实时帧 -> 断连写入 -> terminal_snapshot 游标补帧 -> WS2 续收 -> terminal_kill）
 *   6. WebEventStream（ws_attach）协议实测（ping -> pong, attach+since_seq -> detached/connection_gone, detach）
 *   7. 关闭子进程 stdin 后 2 秒内自动退出 + OS 级零孤儿进程核验 + 临时目录彻底清理
 */

import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENGINE_EXE = join("D:\\BaiJing", "engine", "codeg-server.exe");
const STARTUP_TIMEOUT_MS = 15_000;
const STEP_TIMEOUT_MS = 10_000;
const ORPHAN_EXIT_BUDGET_MS = 2_000;

interface WsFrame {
  raw: string;
  json: Record<string, unknown> | null;
  receivedAt: number;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function toBase64UrlNoPad(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url").replace(/=+$/g, "");
}

function stripAnsi(text: string): string {
  // Remove ANSI escape sequences so marker checks remain readable and deterministic.
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function isPidAliveWindows(pid: number): Promise<boolean> {
  // Primary check: signal 0 via POSIX-style kill supported by Bun on Windows.
  let killAlive = false;
  try {
    process.kill(pid, 0);
    killAlive = true;
  } catch {
    killAlive = false;
  }

  // Secondary check: OS tasklist with windowsHide: true.
  const checker = Bun.spawn(
    ["tasklist.exe", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
    {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  const out = await new Response(checker.stdout).text();
  await checker.exited;
  const tasklistAlive = out.includes(`"${pid}"`);

  return killAlive || tasklistAlive;
}

class ProbeWsClient {
  readonly ws: WebSocket;
  readonly frames: WsFrame[] = [];
  private waiters: Array<{
    predicate: (frame: WsFrame) => boolean;
    resolve: (frame: WsFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private opened: Promise<void>;
  private closed = false;

  constructor(url: string, protocols: string[]) {
    this.ws = new WebSocket(url, protocols);
    this.opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`WebSocket open timeout (${STEP_TIMEOUT_MS}ms): ${url}`));
      }, STEP_TIMEOUT_MS);

      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`WebSocket error during handshake: ${url}`));
      });
    });

    this.ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let json: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
      const frame: WsFrame = { raw, json, receivedAt: Date.now() };
      this.frames.push(frame);

      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const waiter = this.waiters[i];
        if (waiter && waiter.predicate(frame)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(i, 1);
          waiter.resolve(frame);
        }
      }
    });

    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("WebSocket closed before expected frame arrived"));
      }
    });
  }

  async waitOpen(): Promise<void> {
    await this.opened;
  }

  sendJson(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(
    predicate: (frame: WsFrame) => boolean,
    label: string,
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<WsFrame> {
    const existing = this.frames.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    if (this.closed) {
      return Promise.reject(new Error(`WebSocket already closed while waiting for: ${label}`));
    }
    return new Promise<WsFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS frame: ${label}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_500);
      this.ws.addEventListener(
        "close",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.ws.close(1000, "probe-done");
    });
  }
}

async function probeVersion(): Promise<string> {
  const proc = Bun.spawn([ENGINE_EXE, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const stdout = (await new Response(proc.stdout).text()).trim();
  const exitCode = await proc.exited;
  assert(exitCode === 0, `--version exited with code ${exitCode}`);
  assert(stdout.length > 0, "--version output is empty");
  return stdout;
}

async function testUnauthWsRejected(baseWsUrl: string): Promise<{ rejected: boolean; detail: string }> {
  return await new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(`${baseWsUrl}/ws/events`, ["codeg-events"]);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        resolve({ rejected: false, detail: "timeout" });
      }
    }, 3_000);

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        ws.close();
        resolve({ rejected: false, detail: "unexpectedly opened without token" });
      }
    });

    ws.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ rejected: true, detail: "handshake rejected (error event on missing token)" });
      }
    });

    ws.addEventListener("close", (ev) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ rejected: true, detail: `closed code=${ev.code}` });
      }
    });
  });
}

async function main(): Promise<void> {
  assert(existsSync(ENGINE_EXE), `Engine binary missing at ${ENGINE_EXE}`);

  const version = await probeVersion();
  console.log(`[1/7] Engine binary verified: ${ENGINE_EXE} (v${version})`);

  const tempRoot = mkdtempSync(join(tmpdir(), "baijing-codeg-probe-"));
  const dataDir = join(tempRoot, "data");
  const workDir = join(tempRoot, "work");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  let activeTerminalId: string | null = null;
  let baseUrl = "";
  let token = "";
  let ws1: ProbeWsClient | null = null;
  let ws2: ProbeWsClient | null = null;

  const logLines: string[] = [];

  try {
    // Prepare clean isolated environment (unset any inherited CODEG_* overrides).
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith("CODEG_")) {
        env[k] = v;
      }
    }
    env.CODEG_HOST = "127.0.0.1";
    env.CODEG_PORT = "0";
    env.CODEG_DATA_DIR = dataDir;
    env.CODEG_HOME = dataDir;
    env.CODEG_SUPERVISED = "1";
    env.CODEG_EXIT_ON_STDIN_EOF = "1";
    env.CODEG_REQUIRE_EXCLUSIVE_DATA_DIR = "1";

    const spawnStart = performance.now();
    proc = Bun.spawn([ENGINE_EXE], {
      cwd: tempRoot,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });

    let detectedToken: string | null = null;
    let detectedUrl: string | null = null;

    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const pumpStream = async (stream: ReadableStream<Uint8Array>, tag: "stdout" | "stderr") => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            logLines.push(`[${tag}] ${line}`);
            const tokenMatch = line.match(/\[SERVER\]\s+Token:\s+([A-Za-z0-9._-]+)/);
            if (tokenMatch?.[1]) {
              detectedToken = tokenMatch[1];
            }
            const urlMatch = line.match(/http:\/\/127\.0\.0\.1:(\d+)/);
            if (urlMatch?.[0]) {
              detectedUrl = urlMatch[0];
            }
            if (detectedToken && detectedUrl) {
              resolveReady();
            }
          }
        }
      } catch {
        // Stream closed on process exit.
      }
    };

    void pumpStream(proc.stdout, "stdout");
    void pumpStream(proc.stderr, "stderr");

    await withTimeout(
      Promise.race([
        readyPromise,
        proc.exited.then((code) => {
          throw new Error(
            `codeg-server exited prematurely (code=${code}) before ready.\nLogs:\n${logLines.join("\n")}`,
          );
        }),
      ]),
      STARTUP_TIMEOUT_MS,
      `Timed out waiting for codeg-server startup (${STARTUP_TIMEOUT_MS}ms).`,
    );

    const startupMs = Math.round(performance.now() - spawnStart);
    assert(detectedToken && detectedUrl, "Failed to parse token or listening URL");
    token = detectedToken;
    baseUrl = detectedUrl;
    const port = Number(new URL(baseUrl).port);
    assert(port > 0 && port !== 3080, `Expected random free port, got ${port}`);
    console.log(
      `[2/7] Headless engine spawned cleanly in ${startupMs}ms (pid=${proc.pid}, url=${baseUrl}, tokenLen=${token.length}, windowsHide=true)`,
    );

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/json",
    };

    // 3a. Unauthenticated request must be rejected (401/403).
    const unauthRes = await fetch(`${baseUrl}/api/health`, {
      method: "POST",
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
    const unauthBody = await unauthRes.text();
    const wwwAuth = unauthRes.headers.get("www-authenticate");
    assert(
      unauthRes.status === 401 || unauthRes.status === 403,
      `Expected 401/403 without token, got ${unauthRes.status}`,
    );

    // 3b. Authenticated HTTP RPCs.
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      method: "POST",
      headers: authHeaders,
    });
    assert(healthRes.ok, `POST /api/health failed: ${healthRes.status}`);
    const healthJson = (await healthRes.json()) as { status: string; version: string };
    assert(healthJson.status === "ok", `Unexpected health status: ${JSON.stringify(healthJson)}`);

    const agentsRes = await fetch(`${baseUrl}/api/acp_list_agents`, {
      method: "POST",
      headers: authHeaders,
    });
    assert(agentsRes.ok, `POST /api/acp_list_agents failed: ${agentsRes.status}`);
    const agentsJson = (await agentsRes.json()) as Array<Record<string, unknown>>;
    assert(Array.isArray(agentsJson), "acp_list_agents did not return an array");

    const termListRes = await fetch(`${baseUrl}/api/terminal_list`, {
      method: "POST",
      headers: authHeaders,
    });
    assert(termListRes.ok, `POST /api/terminal_list failed: ${termListRes.status}`);
    const termListJson = (await termListRes.json()) as Array<Record<string, unknown>>;
    assert(Array.isArray(termListJson), "terminal_list did not return an array");

    const metricsRes = await fetch(`${baseUrl}/api/debug/event_metrics`, {
      method: "GET",
      headers: authHeaders,
    });
    assert(metricsRes.ok, `GET /api/debug/event_metrics failed: ${metricsRes.status}`);
    const metricsJson = (await metricsRes.json()) as Record<string, unknown>;

    console.log(
      `[3/7] HTTP RPC verified: unauth=${unauthRes.status} (WWW-Authenticate=${wwwAuth}, body=${JSON.stringify(unauthBody)}), health=${JSON.stringify(healthJson)}, acp_list_agents.count=${agentsJson.length} (sampleKeys=${agentsJson[0] ? Object.keys(agentsJson[0]).join(",") : "none"}), terminal_list.count=${termListJson.length}, event_metrics.keys=${Object.keys(metricsJson).join(",")}`,
    );

    // 4. WebSocket /ws/events unauthenticated rejection + authenticated handshake.
    const baseWsUrl = baseUrl.replace(/^http:/, "ws:");
    const unauthWs = await testUnauthWsRejected(baseWsUrl);
    assert(unauthWs.rejected, `Unauthenticated WS was NOT rejected: ${unauthWs.detail}`);

    const wsProtocols = ["codeg-events", `codeg-token.${toBase64UrlNoPad(token)}`];
    ws1 = new ProbeWsClient(`${baseWsUrl}/ws/events`, wsProtocols);
    await ws1.waitOpen();
    assert(
      ws1.ws.protocol === "codeg-events",
      `Expected negotiated subprotocol "codeg-events", got "${ws1.ws.protocol}"`,
    );
    const readyFrame = await ws1.waitFor(
      (f) => f.json?.channel === "__ready__",
      "__ready__ handshake frame",
    );
    console.log(
      `[4/7] WS /ws/events handshake verified: unauthRejected=${unauthWs.detail}, negotiatedProtocol=${ws1.ws.protocol}, firstFrame=${readyFrame.raw}`,
    );

    // 5. Real-time PTY streaming + disconnect/reconnect snapshot cursor catch-up.
    const spawnRes = await fetch(`${baseUrl}/api/terminal_spawn`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ workingDir: workDir }),
    });
    if (!spawnRes.ok) {
      throw new Error(`POST /api/terminal_spawn failed: ${spawnRes.status} ${await spawnRes.text()}`);
    }
    const terminalId = (await spawnRes.json()) as string;
    assert(typeof terminalId === "string" && terminalId.length > 0, "Invalid terminalId");
    activeTerminalId = terminalId;

    const outputChannel = `terminal://output/${terminalId}`;

    // Wait briefly for shell prompt initialization, then send marker #1.
    await sleep(400);
    const marker1 = "BAIJING_PROBE_OK";
    const write1Res = await fetch(`${baseUrl}/api/terminal_write`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ terminalId, data: `echo ${marker1}\r\n` }),
    });
    assert(write1Res.ok, `POST /api/terminal_write (#1) failed: ${write1Res.status}`);

    let accum1 = "";
    let lastSeqBeforeDisconnect = 0;
    let generation = "";
    let samplePayloadKeys = "none";

    await ws1.waitFor((f) => {
      if (f.json?.channel !== outputChannel) return false;
      const payload = f.json.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload.data !== "string") return false;
      if (samplePayloadKeys === "none") {
        samplePayloadKeys = Object.keys(payload).join(",");
      }
      if (typeof payload.seq === "number" && payload.seq > lastSeqBeforeDisconnect) {
        lastSeqBeforeDisconnect = payload.seq;
      }
      if (typeof payload.generation === "string") {
        generation = payload.generation;
      }
      accum1 += stripAnsi(payload.data);
      return accum1.includes(marker1);
    }, `terminal output containing ${marker1}`);

    // Simulate WS disconnect while PTY continues producing output!
    await ws1.close();
    ws1 = null;

    const marker2 = "BAIJING_RESYNC_AFTER_DISCONNECT";
    const write2Res = await fetch(`${baseUrl}/api/terminal_write`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ terminalId, data: `echo ${marker2}\r\n` }),
    });
    assert(write2Res.ok, `POST /api/terminal_write (#2) failed: ${write2Res.status}`);

    // Reconnect with WS #2, wait for __ready__, then pull terminal_snapshot to catch up missed frames.
    ws2 = new ProbeWsClient(`${baseWsUrl}/ws/events`, wsProtocols);
    await ws2.waitOpen();
    await ws2.waitFor((f) => f.json?.channel === "__ready__", "WS #2 __ready__");

    // Poll terminal_snapshot briefly until PTY has echoed marker2 into scrollback.
    let snapshot: Record<string, unknown> | null = null;
    const snapDeadline = Date.now() + STEP_TIMEOUT_MS;
    while (Date.now() < snapDeadline) {
      const snapRes = await fetch(`${baseUrl}/api/terminal_snapshot`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ terminalId }),
      });
      assert(snapRes.ok, `POST /api/terminal_snapshot failed: ${snapRes.status}`);
      const candidate = (await snapRes.json()) as Record<string, unknown>;
      const text = typeof candidate.data === "string" ? stripAnsi(candidate.data) : "";
      if (text.includes(marker2)) {
        snapshot = candidate;
        break;
      }
      await sleep(150);
    }
    assert(snapshot !== null, `terminal_snapshot did not capture offline output ${marker2}`);
    assert(snapshot.exists === true && snapshot.alive === true, `Unexpected snapshot state: ${JSON.stringify(snapshot)}`);
    assert(snapshot.generation === generation, `Generation mismatch: ${snapshot.generation} vs ${generation}`);
    assert(
      typeof snapshot.seq === "number" && snapshot.seq > lastSeqBeforeDisconnect,
      `Expected snapshot.seq (${snapshot.seq}) > lastSeqBeforeDisconnect (${lastSeqBeforeDisconnect})`,
    );

    // Send marker #3 and confirm WS #2 continues streaming with seq > snapshot.seq.
    const marker3 = "BAIJING_LIVE_WS2_OK";
    const write3Res = await fetch(`${baseUrl}/api/terminal_write`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ terminalId, data: `echo ${marker3}\r\n` }),
    });
    assert(write3Res.ok, `POST /api/terminal_write (#3) failed: ${write3Res.status}`);

    const snapSeq = snapshot.seq as number;
    let accum3 = "";
    let maxSeqWs2 = snapSeq;
    await ws2.waitFor((f) => {
      if (f.json?.channel !== outputChannel) return false;
      const payload = f.json.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload.data !== "string") return false;
      if (typeof payload.seq === "number" && payload.seq > maxSeqWs2) {
        maxSeqWs2 = payload.seq;
      }
      accum3 += stripAnsi(payload.data);
      return accum3.includes(marker3) && maxSeqWs2 > snapSeq;
    }, `WS #2 live output containing ${marker3}`);

    // Cleanly kill terminal and confirm removal from terminal_list.
    const killRes = await fetch(`${baseUrl}/api/terminal_kill`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ terminalId }),
    });
    assert(killRes.ok, `POST /api/terminal_kill failed: ${killRes.status}`);
    activeTerminalId = null;

    const afterKillListRes = await fetch(`${baseUrl}/api/terminal_list`, {
      method: "POST",
      headers: authHeaders,
    });
    const afterKillList = (await afterKillListRes.json()) as Array<{ id: string }>;
    assert(
      !afterKillList.some((t) => t.id === terminalId),
      `Terminal ${terminalId} still listed after terminal_kill`,
    );

    console.log(
      `[5/7] PTY stream & disconnect catch-up verified: terminalId=${terminalId}, generation=${generation}, ws1LastSeq=${lastSeqBeforeDisconnect}, snapshotSeq=${snapSeq}, ws2LiveSeq=${maxSeqWs2}, samplePayloadKeys=${samplePayloadKeys}, snapshotKeys=${Object.keys(snapshot).join(",")}`,
    );

    // 6. WebEventStream (ws_attach) protocol verification: ping/pong + attach(since_seq) + detach.
    ws2.sendJson({ action: "ping" });
    const pongFrame = await ws2.waitFor((f) => f.json?.type === "pong", "ws_attach pong frame");

    const subId = "probe-sub-1";
    ws2.sendJson({
      action: "attach",
      subscription_id: subId,
      connection_id: "probe-nonexistent-acp-conn",
      since_seq: 0,
    });
    const detachedFrame = await ws2.waitFor(
      (f) => f.json?.type === "detached" && f.json?.subscription_id === subId,
      "ws_attach detached(connection_gone) frame",
    );
    assert(
      detachedFrame.json?.reason === "connection_gone",
      `Expected reason=connection_gone, got ${detachedFrame.raw}`,
    );

    // Also test detach command (should be cleanly accepted as no-op without closing socket).
    ws2.sendJson({ action: "detach", subscription_id: subId });
    ws2.sendJson({ action: "ping" });
    const pongFrame2 = await ws2.waitFor(
      (f) => f !== pongFrame && f.json?.type === "pong",
      "ws_attach second pong after detach",
    );
    assert(pongFrame2.json?.type === "pong", "Second pong failed");

    console.log(
      `[6/7] WebEventStream (ws_attach) verified: ping->${pongFrame.raw}, attach(since_seq=0)->${detachedFrame.raw}, detach+ping->${pongFrame2.raw}`,
    );

    await ws2.close();
    ws2 = null;

    // 7. Parent disconnect (stdin EOF) zero-orphan cleanup within 2 seconds.
    const childPid = proc.pid;
    const eofStart = performance.now();
    await proc.stdin.end();
    const exitCode = await withTimeout(
      proc.exited,
      ORPHAN_EXIT_BUDGET_MS + 1_000,
      `codeg-server did not exit after stdin EOF within ${ORPHAN_EXIT_BUDGET_MS + 1_000}ms`,
    );
    const exitElapsedMs = Math.round(performance.now() - eofStart);
    proc = null;

    assert(
      exitElapsedMs < ORPHAN_EXIT_BUDGET_MS,
      `stdin EOF exit took ${exitElapsedMs}ms, exceeding ${ORPHAN_EXIT_BUDGET_MS}ms budget`,
    );
    assert(exitCode === 0, `Expected exitCode 0 on stdin EOF, got ${exitCode}`);

    // Give OS a brief tick then confirm PID is completely gone.
    await sleep(100);
    const stillAlive = await isPidAliveWindows(childPid);
    assert(!stillAlive, `Orphan process detected! PID ${childPid} is still alive.`);

    console.log(
      `[7/7] Zero-orphan stdin EOF cleanup verified: pid=${childPid}, exitCode=${exitCode}, exitTimeMs=${exitElapsedMs}ms (<${ORPHAN_EXIT_BUDGET_MS}ms), osAlive=${stillAlive}`,
    );
    console.log("ALL PROBE CHECKS PASSED.");
  } finally {
    if (ws1) {
      await ws1.close().catch(() => {});
    }
    if (ws2) {
      await ws2.close().catch(() => {});
    }
    if (activeTerminalId && baseUrl && token) {
      await fetch(`${baseUrl}/api/terminal_kill`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Requested-With": "XMLHttpRequest",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ terminalId: activeTerminalId }),
      }).catch(() => {});
    }
    if (proc) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      const exitedQuickly = await withTimeout(
        proc.exited.then(() => true),
        1_500,
        "graceful-eof-timeout",
      ).catch(() => false);
      if (!exitedQuickly) {
        proc.kill();
        await proc.exited.catch(() => {});
      }
    }
    // Wait briefly for Windows file locks on SQLite/runtime.lock to release before deleting temp dir.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
        break;
      } catch {
        await sleep(150);
      }
    }
    if (existsSync(tempRoot)) {
      console.error(`WARNING: Failed to remove temp dir: ${tempRoot}`);
    }
  }
}

main().catch((err) => {
  console.error("PROBE FAILED:", err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
