import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createWatchedChildRunner } from "@/lib/watchedChildRunner.mjs";

class FakeChild extends EventEmitter {
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
}

describe("createWatchedChildRunner", () => {
  it("resolves { ran: true } on exit 0, skips overlaps, and releases slot on close", async () => {
    const child = new FakeChild();
    const active = new Map<string, FakeChild>();
    const runner = createWatchedChildRunner({
      name: "sector-thrust",
      spawnFn: () => child,
      command: "python3",
      cwd: "/tmp",
      env: {},
      activeChildren: active,
      defaultTimeoutMs: 500,
    });

    const p1 = runner.run({ key: "IN", args: ["scan.py"] });
    expect(active.has("IN")).toBe(true);
    await expect(runner.run({ key: "IN", args: ["scan.py"] })).resolves.toEqual({ ran: false });

    child.emit("close", 0, null);
    await expect(p1).resolves.toEqual({ ran: true });
    expect(active.has("IN")).toBe(false);
  });

  it("escalates SIGTERM -> SIGKILL and logs CRITICAL alert after 3 consecutive kills, then resets on success", async () => {
    vi.useFakeTimers();
    try {
      const errors: string[] = [];
      const active = new Map<string, FakeChild>();
      let currentChild: FakeChild;
      const runner = createWatchedChildRunner({
        name: "sector-thrust",
        spawnFn: () => {
          currentChild = new FakeChild();
          return currentChild;
        },
        command: "python3",
        cwd: "/tmp",
        env: {},
        activeChildren: active,
        defaultTimeoutMs: 1000,
        sigkillGraceMs: 200,
        alertAfterKills: 3,
        onLogError: (msg) => errors.push(msg),
      });

      for (let i = 1; i <= 3; i += 1) {
        const p = runner.run({ key: "IN", args: ["scan.py"], label: "IN LIVE" });
        const rej = expect(p).rejects.toThrow("timed out after 1s");
        await vi.advanceTimersByTimeAsync(1000);
        await rej;
        expect(currentChild!.signals).toEqual(["SIGTERM"]);
        expect(active.has("IN")).toBe(true);
        await vi.advanceTimersByTimeAsync(200);
        expect(currentChild!.signals).toEqual(["SIGTERM", "SIGKILL"]);
        currentChild!.emit("close", null, "SIGKILL");
        expect(active.has("IN")).toBe(false);
        expect(runner.getConsecutiveKills("IN")).toBe(i);
      }

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("[CRITICAL][sector-thrust] IN LIVE killed 3 times in a row");

      // Next clean run resets consecutive kill streak
      const okRun = runner.run({ key: "IN", args: ["scan.py"], label: "IN LIVE" });
      currentChild!.emit("close", 0, null);
      await expect(okRun).resolves.toEqual({ ran: true });
      expect(runner.getConsecutiveKills("IN")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
