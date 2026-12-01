import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createTradeRecoveryRunner } from "@/lib/tradeRecoveryRunner.mjs";

class FakeChild extends EventEmitter {
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
}

describe("createTradeRecoveryRunner", () => {
  it("resolves { ran: true } on exit 0 and releases the market slot", async () => {
    const child = new FakeChild();
    const active = new Map<string, FakeChild>();
    const run = createTradeRecoveryRunner({
      spawnFn: () => child,
      python: "python3",
      scriptPath: "pipelines/trade_recovery_monitor.py",
      cwd: "/tmp",
      env: {},
      activeChildren: active,
      timeoutMs: 100,
      sigkillGraceMs: 20,
    });

    const promise = run("IN", "EOD", "post-close");
    expect(active.has("IN")).toBe(true);
    child.emit("close", 0, null);
    await expect(promise).resolves.toEqual({ ran: true });
    expect(active.has("IN")).toBe(false);
  });

  it("skips overlapping runs for the same market while allowing another market concurrently", async () => {
    const inChild = new FakeChild();
    const usChild = new FakeChild();
    const active = new Map<string, FakeChild>();
    const spawnFn = vi.fn((_py: string, args: string[]) => (args.includes("IN") ? inChild : usChild));
    const run = createTradeRecoveryRunner({
      spawnFn,
      python: "python3",
      scriptPath: "pipelines/trade_recovery_monitor.py",
      cwd: "/tmp",
      env: {},
      activeChildren: active,
      timeoutMs: 500,
      sigkillGraceMs: 50,
    });

    const firstIn = run("IN", "LIVE", "recurring");
    const dupIn = await run("IN", "EOD", "post-close");
    expect(dupIn).toEqual({ ran: false });
    expect(spawnFn).toHaveBeenCalledTimes(1);

    const firstUs = run("US", "LIVE", "recurring");
    expect(spawnFn).toHaveBeenCalledTimes(2);

    inChild.emit("close", 0, null);
    usChild.emit("close", 0, null);
    await expect(firstIn).resolves.toEqual({ ran: true });
    await expect(firstUs).resolves.toEqual({ ran: true });
  });

  it("escalates SIGTERM to SIGKILL after grace period and holds slot until actual close", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const active = new Map<string, FakeChild>();
      const run = createTradeRecoveryRunner({
        spawnFn: () => child,
        python: "python3",
        scriptPath: "pipelines/trade_recovery_monitor.py",
        cwd: "/tmp",
        env: {},
        activeChildren: active,
        timeoutMs: 1000,
        sigkillGraceMs: 200,
      });

      const promise = run("IN", "EOD", "post-close");
      const rejection = expect(promise).rejects.toThrow("timed out after 1s");

      await vi.advanceTimersByTimeAsync(1000);
      await rejection;
      expect(child.signals).toEqual(["SIGTERM"]);
      // Slot MUST remain locked while the hung child has not closed yet
      expect(active.has("IN")).toBe(true);
      await expect(run("IN", "EOD", "retry")).resolves.toEqual({ ran: false });

      await vi.advanceTimersByTimeAsync(200);
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);

      child.emit("close", null, "SIGKILL");
      expect(active.has("IN")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels SIGKILL timer if child exits promptly after SIGTERM", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      const active = new Map<string, FakeChild>();
      const run = createTradeRecoveryRunner({
        spawnFn: () => child,
        python: "python3",
        scriptPath: "pipelines/trade_recovery_monitor.py",
        cwd: "/tmp",
        env: {},
        activeChildren: active,
        timeoutMs: 1000,
        sigkillGraceMs: 200,
      });

      const promise = run("IN", "LIVE", "recurring");
      const rejection = expect(promise).rejects.toThrow("timed out after 1s");

      await vi.advanceTimersByTimeAsync(1000);
      await rejection;
      expect(child.signals).toEqual(["SIGTERM"]);

      // Child exits 50ms after SIGTERM -> SIGKILL must never fire
      await vi.advanceTimersByTimeAsync(50);
      child.emit("close", null, "SIGTERM");
      expect(active.has("IN")).toBe(false);

      await vi.advanceTimersByTimeAsync(300);
      expect(child.signals).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a per-mode timeout so EOD gets a longer budget than LIVE", async () => {
    vi.useFakeTimers();
    try {
      const liveChild = new FakeChild();
      const eodChild = new FakeChild();
      const spawnFn = vi.fn((_py: string, args: string[]) => (args.includes("LIVE") ? liveChild : eodChild));
      const run = createTradeRecoveryRunner({
        spawnFn,
        python: "python3",
        scriptPath: "pipelines/trade_recovery_monitor.py",
        cwd: "/tmp",
        env: {},
        activeChildren: new Map(),
        timeoutMs: 100,
        modeTimeoutMs: { EOD: 1000 },
        sigkillGraceMs: 10,
      });

      const live = run("IN", "LIVE", "recurring");
      const liveAssertion = expect(live).rejects.toThrow(/timed out after 0.1s/);
      await vi.advanceTimersByTimeAsync(150);
      await liveAssertion;
      liveChild.emit("close", null, "SIGTERM");

      const eod = run("IN", "EOD", "post-close");
      await vi.advanceTimersByTimeAsync(500); // past the LIVE budget, inside the EOD budget
      expect(eodChild.signals).toEqual([]);
      eodChild.emit("close", 0, null);
      await expect(eod).resolves.toEqual({ ran: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
