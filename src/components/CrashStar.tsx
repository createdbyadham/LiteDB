import { useEffect, useRef } from 'react';
import { STAR_RIGHT, type CrashLook } from '@/lib/crashLook';
import { cn } from '@/lib/utils';

// Star on the crash screen: it rises over the card's top edge, finds the
// crack, startles, worries, and looks at you. Its shapes and colours are
// copied from Mascot/art.ts and kept in step with it, not imported: the crash
// screen must not load the modules that may be what failed, and the spring
// rig that animates Star elsewhere is one of them. The motion is CSS
// (.crash-* in index.css).

/** Drawn size, px, of Star's 64×64 units. */
const SIZE = 112;
const UNIT = SIZE / 64;
/** How much of it shows above the edge, in units. */
const PEEK = 44;
const ARMS = [90, 30, -30, -90, -150, 150];
const ARM_LENGTH = 23;
const CORE = 14.6;
const EY = 31;
const XL = 27.6;
const XR = 36.4;
const MY = 38.2;
/** Where the lower side arms meet the edge: its fingertips hold on there. */
const HANDS = [12.1, 51.9];
const COLORS = {
  white: { body: '#ededed', line: 'rgba(16,16,18,0.3)', ink: '#161618' },
  graphite: { body: '#2b2b2f', line: 'rgba(237,237,237,0.4)', ink: '#ededed' },
};

const armEnd = (deg: number) => {
  const a = (deg * Math.PI) / 180;
  return [32 + ARM_LENGTH * Math.cos(a), 32 - ARM_LENGTH * Math.sin(a)];
};

interface Props {
  look: CrashLook;
  /** The pointer is on a button: the worry eases. */
  hopeful: boolean;
  /** Checking for updates: it looks up, waiting. */
  checking: boolean;
}

export default function CrashStar({ look, hopeful, checking }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const gazeRef = useRef<SVGGElement>(null);

  // Its eyes follow the pointer, once it has finished reacting to the crack.
  useEffect(() => {
    let awake = false;
    const wake = window.setTimeout(() => {
      awake = true;
    }, 2800);
    const onMove = (event: PointerEvent) => {
      const svg = svgRef.current, gaze = gazeRef.current;
      if (!awake || !svg || !gaze) return;
      const box = svg.getBoundingClientRect();
      const dx = event.clientX - (box.left + 32 * UNIT);
      const dy = event.clientY - (box.top + EY * UNIT);
      const distance = Math.hypot(dx, dy) || 1;
      const reach = Math.min(1, distance / 160);
      gaze.style.transform = `translate(${((dx / distance) * reach * 1.9).toFixed(2)}px, ${((dy / distance) * reach * 1.7).toFixed(2)}px)`;
    };
    window.addEventListener('pointermove', onMove);
    return () => {
      window.clearTimeout(wake);
      window.removeEventListener('pointermove', onMove);
    };
  }, []);

  const C = COLORS[look.color];
  const cut = look.eyes === 'cutout';
  // A cut-out face shows what is behind Star: here, always the page.
  const ink = cut ? 'hsl(var(--background))' : C.ink;
  const arms = (stroke: string, width: number) =>
    ARMS.map((deg) => {
      const [x, y] = armEnd(deg);
      return <line key={deg} x1={32} y1={32} x2={x} y2={y} stroke={stroke} strokeWidth={width} strokeLinecap="round" />;
    });

  const eyes =
    look.eyes === 'cutout'
      ? [XL, XR].map((x) => <ellipse key={x} cx={x} cy={EY} rx={2.3} ry={3.2} style={{ fill: ink }} />)
      : look.eyes === 'bubble'
        ? [XL, XR].map((x) => (
            <g key={x}>
              <ellipse cx={x} cy={EY} rx={2.6} ry={3.8} fill={C.ink} />
              <circle cx={x - 0.9} cy={EY - 1.6} r={0.95} fill="#fff" />
            </g>
          ))
        : [XL, XR].map((x) => <rect key={x} x={x - 0.95} y={EY - 2.8} width={1.9} height={5.6} rx={0.95} fill={C.ink} />);

  return (
    <div
      aria-hidden
      className={cn('crash-star pointer-events-none absolute bottom-full z-10', hopeful && 'is-hopeful', checking && 'is-checking')}
      style={{
        right: STAR_RIGHT,
        width: SIZE,
        height: PEEK * UNIT,
        ['--star-body' as string]: C.body,
        ['--star-line' as string]: C.line,
      }}
    >
      {/* Clipped at the card's edge, so it rises from behind it. */}
      <div className="absolute inset-0 overflow-hidden">
        <div className="crash-star-rise">
          <svg ref={svgRef} width={SIZE} height={SIZE} viewBox="0 0 64 64" className="block">
            <g className="crash-star-body">
              {arms(C.line, 10.8)}
              <circle cx={32} cy={32} r={CORE + 1.1} fill={C.line} />
              {arms(C.body, 8.6)}
              <circle cx={32} cy={32} r={CORE} fill={C.body} />
              {look.eyes !== 'none' && (
                <>
                  <g ref={gazeRef} className="crash-gaze">
                    <g className="crash-look">
                      <g className="crash-glance">
                        <g className="crash-widen">
                          <g className="crash-blink">{eyes}</g>
                        </g>
                      </g>
                    </g>
                  </g>
                  {/* Worried brows, raised at the middle. */}
                  <g className="crash-brows" fill="none" strokeWidth={1.45} strokeLinecap="round" style={{ stroke: ink }}>
                    <path d={`M${XL - 2.4} ${EY - 4.4} L${XL + 2.2} ${EY - 5.6}`} />
                    <path d={`M${XR + 2.4} ${EY - 4.4} L${XR - 2.2} ${EY - 5.6}`} />
                  </g>
                  {look.mouth && <ellipse cx={32} cy={MY} rx={1.4} ry={1.8} style={{ fill: ink }} />}
                </>
              )}
              {/* A bead of sweat on its right temple, as over an UPDATE with no WHERE. */}
              <g transform="translate(42.6 20.4) scale(1.3)">
                <g className="crash-sweat-in">
                  <g className="star-sweat">
                    <path
                      d="M0 -2.7 C1.3 -0.9 2 0.4 2 1.3 A2 2 0 0 1 -2 1.3 C-2 0.4 -1.3 -0.9 0 -2.7 Z"
                      fill="#8fd0ff"
                      stroke={look.color === 'graphite' ? 'none' : 'rgba(16,16,18,0.4)'}
                      strokeWidth={0.5}
                    />
                    <path d="M-0.9 0.4 Q-1 1.4 -0.2 1.9" fill="none" stroke="#fff" strokeOpacity={0.8} strokeWidth={0.55} strokeLinecap="round" />
                  </g>
                </g>
              </g>
            </g>
          </svg>
        </div>
      </div>

      {/* Fingertips in front of the edge, holding on, with a faint shadow where they touch. */}
      {HANDS.map((x) => (
        <span key={`shadow-${x}`} className="star-shadow crash-hand" style={{ top: PEEK * UNIT + 2, left: x * UNIT - 12, width: 24, height: 8 }} />
      ))}
      {HANDS.map((x) => (
        <span key={x} className="star-hand crash-hand" style={{ top: PEEK * UNIT - 7, left: x * UNIT - 8, width: 16, height: 10 }} />
      ))}
    </div>
  );
}
