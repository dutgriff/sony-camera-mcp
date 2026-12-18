// Reports which process holds the camera's USB device when a connect fails, e.g. macOS's
// ptpcamerad on behalf of Preview (Dustin, 2026-12-17). Reporting only: it changes nothing.
// Runs only after a failed connect. Uses ioreg (exclusive owner of the device) and, when the
// owner is ptpcamerad, the unified log to find the apps connected to it. No admin rights needed.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const SONY_VENDOR_ID = 1356; // 0x054C

/** From `ioreg -p IOService -l -w0 -r -c IOUSBHostDevice` output: exclusive owners ("pid N, name") of the Sony device. */
export function parseOwners(ioreg: string): { pid: number; name: string }[] {
  const owners = new Map<number, string>();
  for (const block of ioreg.split(/^(?=\+-o )/m)) {
    if (!new RegExp(`"idVendor" = ${SONY_VENDOR_ID}\\b`).test(block)) continue;
    for (const m of block.matchAll(/"UsbExclusiveOwner" = "pid (\d+), ([^"]+)"/g)) owners.set(Number(m[1]), m[2]);
  }
  return [...owners].map(([pid, name]) => ({ pid, name }));
}

/** From ptpcamerad's log lines: client PIDs ("remoteManager | New Connection: 16317"), newest last, unique. */
export function parseClientPids(log: string): number[] {
  const pids = [...log.matchAll(/New Connection: (\d+)/g)].map((m) => Number(m[1]));
  return [...new Set(pids.reverse())].reverse();
}

async function processName(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await run("/bin/ps", ["-o", "comm=", "-p", String(pid)], { timeout: 5000 });
    const path = stdout.trim();
    return path ? path.split("/").pop() : undefined;
  } catch {
    return undefined; // not running
  }
}

/** The process that started a sony-bridge (another sony-camera-mcp server), with its start time. */
async function parentOf(pid: number): Promise<string[]> {
  try {
    const { stdout } = await run("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { timeout: 5000 });
    const ppid = Number(stdout.trim());
    if (!ppid) return [];
    const r = await run("/bin/ps", ["-o", "lstart=,command=", "-p", String(ppid)], { timeout: 5000 });
    const line = r.stdout.trim();
    return line ? [`pid ${ppid}, started ${line.slice(0, 24).trim()}: ${line.slice(24).trim().slice(0, 120)}`] : [];
  } catch {
    return [];
  }
}

/** A sentence naming the camera's USB holder, or undefined if none is found. */
export async function describeUsbHolder(): Promise<string | undefined> {
  let owners: { pid: number; name: string }[];
  try {
    const { stdout } = await run("/usr/sbin/ioreg", ["-p", "IOService", "-l", "-w0", "-r", "-c", "IOUSBHostDevice"], {
      timeout: 10000,
      maxBuffer: 64 * 1024 * 1024,
    });
    owners = parseOwners(stdout);
  } catch {
    return undefined;
  }
  if (!owners.length) return undefined;
  const parts: string[] = [];
  for (const o of owners) {
    let clients: string[] = [];
    if (o.name === "ptpcamerad") {
      try {
        const { stdout } = await run(
          "/usr/bin/log",
          ["show", "--last", "2h", "--style", "compact", "--predicate", `processID == ${o.pid} AND eventMessage CONTAINS "New Connection"`],
          { timeout: 20000, maxBuffer: 16 * 1024 * 1024 },
        );
        for (const pid of parseClientPids(stdout)) {
          const name = await processName(pid);
          if (name) clients.push(`${name} (pid ${pid})`);
        }
      } catch {
        clients = [];
      }
    }
    if (o.name === "sony-bridge") clients = await parentOf(o.pid);
    parts.push(`${o.name} (pid ${o.pid})${clients.length ? `, for ${clients.join(", ")}` : ""}`);
  }
  return `The camera's USB device is held by another process: ${parts.join("; ")}.`;
}
