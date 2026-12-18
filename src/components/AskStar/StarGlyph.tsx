// Star as a glyph: the asterisk from LiteDB's logo, six round arms around a
// large center, drawn small enough to sit in a line of text. At work, a light
// runs round it clockwise, each arm reaching out a little as it lights and
// fading behind. The center stays solid, so it always reads as Star. With
// reduced motion it holds still.

import { cn } from '@/lib/utils';

const ARMS = [0, 60, 120, 180, 240, 300];

/** Arms and center thinner at work than at rest: lit one by one, each arm has to read on its own. */
export function StarGlyph({ size = 16, working = false, className }: { size?: number; working?: boolean; className?: string }) {
    const arm = working ? 3.3 : 4.2;
    const center = working ? 3.3 : 4.4;
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            className={cn('shrink-0 overflow-visible', className)}
            aria-hidden
        >
            {ARMS.map((angle, i) => (
                <g key={angle} transform={`rotate(${angle} 12 12)`}>
                    <line
                        x1="12"
                        y1="12"
                        x2="12"
                        y2={working ? 3 : 3.6}
                        stroke="currentColor"
                        strokeWidth={arm}
                        strokeLinecap="round"
                        className={cn(working && 'animate-star-arm motion-reduce:animate-none')}
                        // Clockwise, one arm after another; started mid-turn, so it is moving from the first frame.
                        style={working ? { transformOrigin: '12px 12px', animationDelay: `${(i - ARMS.length) * 0.2}s` } : undefined}
                    />
                </g>
            ))}
            <circle cx="12" cy="12" r={center} fill="currentColor" />
        </svg>
    );
}
