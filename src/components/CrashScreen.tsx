import { useId, useState } from 'react';
import { AlertCircle, Copy, Download, Minus, RefreshCw, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Button } from './ui/button';
import CrashStar from './CrashStar';
import { readCrashLook, STAR_RIGHT } from '@/lib/crashLook';
import { offerUpdate } from '@/lib/updates';

const inTauri = () => '__TAURI_INTERNALS__' in globalThis;

interface Props {
  error: unknown;
  /** The app failed while loading, before any of it was drawn. */
  starting?: boolean;
}

/**
 * What the window shows when the app cannot: while it loads (main.tsx) or
 * when it fails to draw (ErrorBoundary). The card cracks, and Star climbs up
 * to look (./CrashStar.tsx), unless Star is turned off in Settings.
 *
 * It brings its own title bar, because the window has no frame and the app's
 * TitleBar is part of what failed: without one the window could not be moved
 * or closed. It imports only what main.tsx already loads, so whatever broke
 * the app cannot break this too.
 */
export default function CrashScreen({ error, starting = false }: Props) {
  const [checking, setChecking] = useState(false);
  const [hopeful, setHopeful] = useState(false);
  const [look] = useState(readCrashLook);
  const text = error instanceof Error ? error.toString() : String(error);

  const windowAction = (action: 'minimize' | 'toggleMaximize' | 'close') => {
    if (!inTauri()) return;
    const win = getCurrentWindow();
    void (action === 'minimize' ? win.minimize() : action === 'toggleMaximize' ? win.toggleMaximize() : win.close());
  };

  const checkForUpdates = async () => {
    setChecking(true);
    try {
      await offerUpdate({ quiet: false });
    } finally {
      setChecking(false);
    }
  };

  const controlClass = 'h-9 w-11 rounded-none text-current opacity-70 hover:opacity-100';

  return (
    <div className="flex flex-col h-screen overflow-hidden bg-background text-foreground">
      <div className="h-9 flex items-center border-b border-border bg-sidebar select-none shrink-0">
        <span className="pl-3 text-xs text-muted-foreground">LiteDB</span>
        <div className="flex-1 app-drag-handle h-full" data-tauri-drag-region />
        <Button variant="ghost" size="sm" className={`${controlClass} hover:bg-foreground/10`} onClick={() => windowAction('minimize')} aria-label="Minimize">
          <Minus className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="sm" className={`${controlClass} hover:bg-foreground/10`} onClick={() => windowAction('toggleMaximize')} aria-label="Maximize">
          <Copy className="h-3 w-3" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={`${controlClass} hover:bg-destructive hover:text-destructive-foreground`}
          onClick={() => windowAction('close')}
          aria-label="Close"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="flex-1 overflow-auto">
        <div className="min-h-full flex items-center justify-center px-6 py-8">
          {/* Room above the card for Star to climb into. */}
          <div className={`relative w-full max-w-md animate-fade-in ${look ? 'mt-20' : ''}`}>
            {look && <CrashStar look={look} hopeful={hopeful} checking={checking} />}

            <div className={`crash-card relative rounded-xl border border-border bg-card px-6 pb-6 text-center ${look ? 'pt-16' : 'pt-8'}`}>
              {look ? <Crack /> : (
                <div className="mx-auto mb-6 w-14 h-14 rounded-full bg-destructive/10 flex items-center justify-center">
                  <AlertCircle className="w-7 h-7 text-destructive" />
                </div>
              )}

              <h1 className="text-2xl font-medium">{starting ? 'LiteDB could not start' : 'Something went wrong'}</h1>
              <p className="mt-2 text-muted-foreground">
                {starting
                  ? 'Part of the app failed while loading. A newer version may fix it, and installing one keeps your connections and settings.'
                  : 'The window hit an error it could not recover from. Reload to start it again.'}
              </p>

              <div className="mt-5 p-3.5 rounded-lg bg-muted/50 text-left overflow-auto max-h-[160px] text-xs font-mono border border-border select-text whitespace-pre-wrap break-words">
                {text}
              </div>

              <div className="mt-6 flex justify-center gap-3" onPointerEnter={() => setHopeful(true)} onPointerLeave={() => setHopeful(false)}>
                <Button onClick={() => window.location.reload()} className="gap-2">
                  <RefreshCw className="w-4 h-4" />
                  Reload
                </Button>
                {inTauri() && (
                  <Button variant="outline" onClick={() => void checkForUpdates()} disabled={checking} className="gap-2">
                    <Download className="w-4 h-4" />
                    {checking ? 'Checking…' : 'Check for updates'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

type Point = [number, number];

/** Where the card was struck, in the crack's own coordinates: on its top edge. */
const IMPACT: Point = [232, 0];
/** Each crack as a line from the impact outward, with its width there and at its tip. */
const CRACKS: { points: Point[]; from: number; to: number }[] = [
  { points: [IMPACT, [224, 9], [228, 15], [213, 25], [201, 23], [186, 33], [165, 31], [150, 40], [137, 38]], from: 2.4, to: 0.25 },
  { points: [[228, 15], [243, 22], [247, 33]], from: 1.1, to: 0.25 },
  { points: [[213, 25], [209, 37], [198, 45]], from: 1.1, to: 0.25 },
  { points: [[186, 33], [181, 43]], from: 0.9, to: 0.2 },
  { points: [IMPACT, [241, 7], [255, 10]], from: 1.4, to: 0.25 },
  { points: [IMPACT, [236, 11]], from: 1, to: 0.2 },
  { points: [IMPACT, [221, 3]], from: 0.9, to: 0.2 },
];

/** A line drawn as a sliver that thins from `from` to `to` wide, the way a crack in glass does. */
function taper(points: Point[], from: number, to: number): string {
  const lengths = points.reduce<number[]>((acc, p, i) => {
    acc.push(i === 0 ? 0 : acc[i - 1] + Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]));
    return acc;
  }, []);
  const total = lengths[lengths.length - 1] || 1;
  const left: Point[] = [];
  const right: Point[] = [];
  points.forEach((p, i) => {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dx = next[0] - prev[0], dy = next[1] - prev[1];
    const d = Math.hypot(dx, dy) || 1;
    const half = (from + (to - from) * (lengths[i] / total)) / 2;
    left.push([p[0] - (dy / d) * half, p[1] + (dx / d) * half]);
    right.push([p[0] + (dy / d) * half, p[1] - (dx / d) * half]);
  });
  return `M${[...left, ...right.reverse()].map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join(' L')} Z`;
}

/**
 * The crack across the top of the card, from a chip knocked out of its edge
 * just beside Star's left hand. Each crack is a light sliver over a dark
 * groove, like split glass. It spreads from the impact as the card jolts
 * (.crash-crack-spread).
 */
function Crack() {
  // useId's colons and guillemets are not safe inside url(#…).
  const id = `crack${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const slivers = CRACKS.map((c) => taper(c.points, c.from, c.to));
  const [ix, iy] = IMPACT;
  return (
    <svg
      aria-hidden
      viewBox="0 0 260 60"
      className="pointer-events-none absolute"
      // One pixel up, so the chip cuts through the card's border.
      style={{ top: -1, right: STAR_RIGHT + 110, width: 260, height: 60 }}
    >
      <defs>
        <mask id={`${id}-spread`} maskUnits="userSpaceOnUse" x="0" y="-10" width="260" height="80">
          <circle className="crash-crack-spread" cx={ix} cy={iy} r={150} fill="#fff" />
        </mask>
      </defs>
      <g mask={`url(#${id}-spread)`}>
        <g transform="translate(0.6 0.8)" style={{ fill: 'hsl(var(--background))' }}>
          {slivers.map((d) => <path key={d} d={d} />)}
        </g>
        <g style={{ fill: 'hsl(var(--foreground) / 0.42)' }}>
          {slivers.map((d) => <path key={d} d={d} />)}
        </g>
        {/* The chip: a notch out of the edge, its broken faces catching the light. */}
        <path d={`M${ix - 7} 0 L${ix - 1} 5.5 L${ix + 6} 0 Z`} style={{ fill: 'hsl(var(--background))' }} />
        <path d={`M${ix - 7} 0.5 L${ix - 1} 5.5 L${ix + 6} 0.5`} fill="none" strokeWidth={0.8} strokeLinejoin="round" style={{ stroke: 'hsl(var(--foreground) / 0.4)' }} />
      </g>
    </svg>
  );
}
