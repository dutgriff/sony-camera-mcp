// Runs the native sony-bridge process and talks to it with newline-delimited JSON.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

type BridgeEvent = { event: string; [key: string]: unknown };

export function defaultBridgePath(): string {
  if (process.env.SONY_BRIDGE_PATH) return process.env.SONY_BRIDGE_PATH;
  return fileURLToPath(new URL("../native/build/sony-bridge", import.meta.url));
}

export class BridgeClient {
  private proc?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  connected = false;

  constructor(private readonly binPath = defaultBridgePath()) {}

  private log(msg: string) {
    process.stderr.write(`[sony-camera-mcp] ${msg}\n`);
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    if (!existsSync(this.binPath)) {
      return Promise.reject(
        new BridgeError("BRIDGE_MISSING", `Native bridge not found at ${this.binPath}. Run "npm run build" first.`),
      );
    }
    this.ready = new Promise<void>((resolve, reject) => {
      // The SDK finds its adapter libraries relative to the executable; run from its folder.
      const proc = spawn(this.binPath, [], { cwd: dirname(this.binPath), stdio: ["pipe", "pipe", "pipe"] });
      this.proc = proc;
      const startTimer = setTimeout(() => reject(new BridgeError("BRIDGE_START", "Native bridge did not start.")), 10000);

      createInterface({ input: proc.stdout }).on("line", (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          this.log(`bridge sent non-JSON output: ${line}`);
          return;
        }
        if (typeof msg.event === "string") {
          if (msg.event === "ready") {
            clearTimeout(startTimer);
            resolve();
          }
          this.onEvent(msg as BridgeEvent);
          return;
        }
        const id = msg.id as number;
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        if (msg.error) {
          const e = msg.error as { code: string; message: string; data?: unknown };
          p.reject(new BridgeError(e.code, e.message, e.data));
        } else {
          p.resolve(msg.result);
        }
      });
      createInterface({ input: proc.stderr }).on("line", (line) => this.log(line));

      proc.on("error", (err) => {
        clearTimeout(startTimer);
        reject(err);
      });
      proc.on("exit", (code, signal) => {
        this.log(`native bridge exited (code ${code}, signal ${signal})`);
        clearTimeout(startTimer);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new BridgeError("BRIDGE_EXITED", "The native bridge stopped unexpectedly."));
        }
        this.pending.clear();
        this.proc = undefined;
        this.ready = undefined;
        this.connected = false;
      });
    });
    return this.ready;
  }

  private onEvent(ev: BridgeEvent) {
    switch (ev.event) {
      case "connected":
        this.connected = true;
        break;
      case "disconnected":
        this.connected = false;
        this.log(`camera disconnected${ev.message ? `: ${ev.message}` : ""}`);
        break;
      case "error":
      case "warning":
        this.log(`camera ${ev.event}: ${ev.message} (${ev.code})`);
        break;
    }
  }

  /** Send one request. Requests are serialized: the bridge handles one at a time. */
  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<T> {
    const run = async () => {
      await this.start();
      const proc = this.proc;
      if (!proc) throw new BridgeError("BRIDGE_EXITED", "The native bridge is not running.");
      const id = this.nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new BridgeError("TIMEOUT", `Camera did not answer "${method}" within ${timeoutMs / 1000}s.`));
        }, timeoutMs);
        this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        proc.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    proc.stdin.end(); // the bridge disconnects the camera cleanly when stdin closes
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        proc.kill("SIGTERM");
        resolve();
      }, 6000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
