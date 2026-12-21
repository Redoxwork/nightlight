import { spawn } from "node:child_process";

const MAX_OUTPUT_CHARS = 4000;
const DEFAULT_KILL_GRACE_MS = 10_000;

// Every live Tirion process group, so signal handlers can stop the whole tree.
const activeChildren = new Set();

function signalProcessGroup(child, signal) {
  if (!child) return;
  const pid = child.pid;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
  }
  try {
    child.kill?.(signal);
  } catch {
    // The process is already gone.
  }
}

export function killActiveTirionProcesses(signal = "SIGKILL") {
  for (const child of [...activeChildren]) {
    signalProcessGroup(child, signal);
  }
}

export function runTirion({
  bin = "tirion",
  targetDir,
  prompt,
  timeoutMs = 600_000,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  spawnImpl = spawn
}) {
  return new Promise((resolve) => {
    const args = [
      "--cd",
      targetDir,
      "--mode",
      "build",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "allow-and-record",
      "--prompt",
      prompt
    ];
    let child;
    try {
      child = spawnImpl(bin, args, {
        cwd: targetDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
        detached: true
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, reason: `could not start Tirion: ${err.message}`, stdout: "", stderr: "" });
      return;
    }
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timeoutTimer = null;
    let killTimer = null;
    const append = (current, chunk) => `${current}${String(chunk)}`.slice(-MAX_OUTPUT_CHARS);
    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      activeChildren.delete(child);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const timeoutResult = (exitCode = null) => ({
      ok: false,
      exitCode,
      reason: `Tirion timed out after ${timeoutMs}ms`,
      stdout,
      stderr
    });
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        signalProcessGroup(child, "SIGKILL");
        if (!settled) finish(timeoutResult());
      }, killGraceMs);
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (err) => {
      const reason = err.code === "ENOENT" ? `Tirion CLI not found: ${bin}` : `Tirion failed to start: ${err.message}`;
      finish({ ok: false, exitCode: null, reason, stdout, stderr });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      if (timedOut) {
        const result = timeoutResult(code ?? null);
        finish(result);
        // Make sure any grandchildren that ignored SIGTERM do not outlive the timeout.
        signalProcessGroup(child, "SIGKILL");
        return;
      }
      if (code === 0) {
        finish({ ok: true, exitCode: 0, reason: null, stdout, stderr });
        return;
      }
      const signalNote = signal ? ` (${signal})` : "";
      finish({
        ok: false,
        exitCode: code ?? null,
        reason: `Tirion exited with code ${code ?? "null"}${signalNote}`,
        stdout,
        stderr
      });
    });
  });
}
