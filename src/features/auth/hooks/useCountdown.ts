import { useEffect, useState } from "react";

/**
 * Countdown timer for OTP resend. Returns remaining seconds and a
 * `reset()` fn — parent screens call `reset()` after a successful
 * resend to restart the cooldown.
 */
export function useCountdown(seconds: number) {
  const [remaining, setRemaining] = useState(seconds);

  // The server's resend window can arrive after mount (the OTP challenge is
  // requested asynchronously). The old hook froze the first value — usually the
  // 30s placeholder — so Resend enabled before the 60s server window elapsed and
  // failed. Adopt a later, larger window; never cut a running countdown short.
  useEffect(() => {
    setRemaining((current) => (seconds > current ? seconds : current));
  }, [seconds]);

  useEffect(() => {
    if (remaining <= 0) return;
    const t = setTimeout(() => setRemaining((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [remaining]);

  const reset = (next: number = seconds) => setRemaining(next);

  return { remaining, isDone: remaining <= 0, reset };
}
