import { useEffect, useState } from 'react';

/**
 * 浮层退场保活 Hook：打开立即挂载，关闭延迟卸载以完整播放退场动效，中途重开无缝接续。
 */
export function usePresence(open: boolean, exitMs = 170): {
  mounted: boolean;
  leaving: boolean;
} {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitMs]);

  return {
    mounted,
    leaving: mounted && !open,
  };
}
