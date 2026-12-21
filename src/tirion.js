import { spawn } from "node:child_process";

const MAX_OUTPUT_CHARS = 4000;

export function runTirion({ bin = "tirion", targetDir, prompt, timeoutMs = 600_000, spawnImpl = spawn }) {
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
        env: process.env
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, reason: `could not start Tirion: ${err.message}`, stdout: "", stderr: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer = null;
    const append = (current, chunk) => `${current}${String(chunk)}`.slice(-MAX_OUTPUT_CHARS);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      timedOut = true;
      child.kill?.("SIGKILL");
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
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish({ ok: false, exitCode: code, reason: `Tirion timed out after ${timeoutMs}ms`, stdout, stderr });
        return;
      }
      if (code === 0) {
        finish({ ok: true, exitCode: 0, reason: null, stdout, stderr });
        return;
      }
      const signalNote = signal ? ` (${signal})` : "";
      finish({
        ok: false,
        exitCode: code,
        reason: `Tirion exited with code ${code ?? "null"}${signalNote}`,
        stdout,
        stderr
      });
    });
  });
}
