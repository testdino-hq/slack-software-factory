// Quiet time counted in small capped steps, because plain timers count machine sleep as a stuck run.
export type QuietTimer = { reset: () => void; stop: () => void; tick: () => void; quietMs: () => number };

export function quietTimer(limitMs: number, onStuck: () => void, stepMs = Math.min(30_000, Math.max(50, limitMs / 10)), now: () => number = Date.now, every: (fn: () => void, ms: number) => { unref?: () => void } | undefined = setInterval): QuietTimer {
  let quiet = 0;
  let last = now();
  let fired = false;
  const tick = (): void => {
    const at = now();
    // Never more than two steps at once: anything longer was the machine asleep, not the run quiet.
    quiet += Math.max(0, Math.min(at - last, stepMs * 2));
    last = at;
    if (!fired && quiet >= limitMs) {
      fired = true;
      onStuck();
    }
  };
  const timer = every(tick, stepMs) as NodeJS.Timeout | undefined;
  timer?.unref?.();
  return {
    tick,
    reset: () => {
      quiet = 0;
      last = now();
    },
    stop: () => {
      if (timer) clearInterval(timer);
    },
    quietMs: () => quiet,
  };
}
