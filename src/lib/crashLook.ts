import type { StarColor, StarLook, StarPrefs } from '@/lib/mascot';

// What the crash screen (components/CrashScreen.tsx) needs to draw Star
// without loading lib/mascot or the rest of the app, which may be what failed.

/** Where Star sits from the card's right edge, px. The crack starts beside its left hand. */
export const STAR_RIGHT = 40;

export interface CrashLook {
  color: StarColor;
  eyes: StarLook['eyes'];
  mouth: boolean;
}

/**
 * Star's look from the preferences the app keeps (Settings → Star), or null
 * when Star is turned off there. Read straight from storage, with defaults
 * for anything missing or unreadable. The keys are lib/mascot's.
 */
export function readCrashLook(): CrashLook | null {
  const read = (key: string): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const prefs = read('litedb.star.prefs') as Partial<StarPrefs>;
  if (prefs.visible === false) return null;
  const look = read('litedb.star.look') as Partial<StarLook>;
  // Auto: white on a dark window, graphite on a light one, as in starColor().
  const light = document.documentElement.classList.contains('light');
  const color = look.color === 'white' || look.color === 'graphite' ? look.color : light ? 'graphite' : 'white';
  const eyes = look.eyes === 'bubble' || look.eyes === 'lines' || look.eyes === 'none' ? look.eyes : 'cutout';
  return { color, eyes, mouth: look.mouth === true };
}
