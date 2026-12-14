import { useEffect, useState } from 'react';

export function useRetrySeconds(deadline: number) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!deadline || !Number.isFinite(deadline)) return;
    let timer: number | undefined;
    function tick() {
      const current = performance.now();
      setNow(current);
      const remaining = deadline - current;
      if (remaining > 0) timer = window.setTimeout(tick, Math.min(1000, Math.ceil(remaining)));
    }
    tick();
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
