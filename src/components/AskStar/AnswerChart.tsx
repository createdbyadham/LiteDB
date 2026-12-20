// The chart under an answer (src/lib/askStar/chart.ts decides when there is
// one): a line along time, or a bar for each of a few things. The numbers in
// full are never more than a click away, in the rows of the query above it.

import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { lineTicks, titleOf, type Chart } from '@/lib/askStar/chart';
import { cn } from '@/lib/utils';

const full = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
/** An axis is written one way: short once any of it is long. */
const tickText = (ticks: number[]) => (ticks.some((t) => Math.abs(t) >= 10_000) ? (n: number) => compact.format(n) : full);

const HEIGHT = 132;
const TOP = 10;
const BOTTOM = 20;

function useWidth() {
    const box = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(0);
    useLayoutEffect(() => {
        const el = box.current;
        if (!el) return;
        const measure = () => setWidth(el.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);
    return { box, width };
}

function Line({ chart, measure, fresh }: { chart: Chart; measure: number; fresh?: boolean }) {
    const { box, width } = useWidth();
    const [at, setAt] = useState<number | null>(null);
    const { points } = chart;
    const values = points.map((p) => p.values[measure]);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const ticks = lineTicks(values);
    const [bottom, top] = [ticks[0], ticks[ticks.length - 1]];
    const text = tickText(ticks);

    // Digits are about 6px wide at this size: room for the longest tick, and for the end dot.
    const left = Math.max(...ticks.map((t) => text(t).length)) * 6 + 10;
    const right = Math.max(left + 1, width - 8);
    const first = points[0].at;
    const span = points[points.length - 1].at - first || 1;
    const x = (i: number) => left + ((points[i].at - first) / span) * (right - left);
    const y = (v: number) => TOP + (1 - (v - bottom) / (top - bottom || 1)) * (HEIGHT - TOP - BOTTOM);
    const path = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
    const last = points.length - 1;

    const nearest = (event: PointerEvent<SVGSVGElement>) => {
        const px = event.clientX - event.currentTarget.getBoundingClientRect().left;
        let best = 0;
        for (let i = 1; i <= last; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
        setAt(best);
    };
    const onKeyDown = (event: KeyboardEvent) => {
        const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (event.key === 'Escape') setAt(null);
        if (!move) return;
        event.preventDefault();
        setAt((i) => Math.min(last, Math.max(0, (i ?? (move > 0 ? -1 : last + 1)) + move)));
    };

    const shown = at ?? last;
    return (
        // Its height from the start: the panel scrolls to the end of an answer before the width is known.
        <div ref={box} className="relative" style={{ minHeight: HEIGHT }}>
            {width > 0 && (
                <svg
                    width={width}
                    height={HEIGHT}
                    role="img"
                    tabIndex={0}
                    aria-label={`${titleOf(chart.measures[measure])} by ${titleOf(chart.by).toLowerCase()}, from ${points[0].label} to ${points[last].label}. Lowest ${full(low)}, highest ${full(high)}, last ${full(values[last])}.`}
                    className="block touch-none rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onPointerMove={nearest}
                    onPointerDown={nearest}
                    onPointerLeave={() => setAt(null)}
                    onBlur={() => setAt(null)}
                    onKeyDown={onKeyDown}
                >
                    {ticks.map((t) => (
                        <g key={t}>
                            <line x1={left} x2={right} y1={y(t)} y2={y(t)} className={t === 0 ? 'stroke-foreground/25' : 'stroke-border'} shapeRendering="crispEdges" />
                            <text x={left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
                                {text(t)}
                            </text>
                        </g>
                    ))}
                    <text x={left} y={HEIGHT - 5} className="fill-muted-foreground text-[10px]">{points[0].label}</text>
                    <text x={right} y={HEIGHT - 5} textAnchor="end" className="fill-muted-foreground text-[10px]">{points[last].label}</text>
                    <g className={cn(fresh && 'animate-draw motion-reduce:animate-none')} style={{ transformBox: 'view-box' }}>
                        {bottom === 0 && <path d={`${path} L${x(last).toFixed(1)} ${y(0).toFixed(1)} L${x(0).toFixed(1)} ${y(0).toFixed(1)} Z`} className="fill-chart/10" />}
                        <path d={path} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className="stroke-chart" />
                    </g>
                    {at !== null && <line x1={x(at)} x2={x(at)} y1={TOP} y2={HEIGHT - BOTTOM} className="stroke-foreground/30" shapeRendering="crispEdges" />}
                    <circle cx={x(shown)} cy={y(values[shown])} r={4} strokeWidth={2} className={cn('fill-chart stroke-background', fresh && at === null && 'delay-700 duration-300 animate-in fade-in fill-mode-both')} />
                </svg>
            )}
            {at !== null && (
                <div
                    className="pointer-events-none absolute top-0 whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-[11px] leading-4 shadow-sm"
                    style={x(at) > width / 2 ? { right: width - x(at) + 10 } : { left: x(at) + 10 }}
                >
                    <span className="font-medium tabular-nums text-foreground">{full(values[at])}</span>
                    <span className="ml-1.5 text-muted-foreground">{points[at].label}</span>
                </div>
            )}
        </div>
    );
}

/** A name, its bar and its number on each line: a table with a picture in it, read either way. */
function Bars({ chart, measure, fresh }: { chart: Chart; measure: number; fresh?: boolean }) {
    const values = chart.points.map((p) => p.values[measure]);
    const low = Math.min(0, ...values);
    const span = Math.max(0, ...values) - low || 1;
    const percent = (n: number) => `${((n / span) * 100).toFixed(2)}%`;
    return (
        <table className="w-full table-fixed border-collapse text-xs leading-5">
            <caption className="sr-only">
                {titleOf(chart.measures[measure])} by {titleOf(chart.by).toLowerCase()}
            </caption>
            <colgroup>
                {/* As wide as the longest name, up to about a third: the bars have the rest. */}
                <col style={{ width: Math.min(120, Math.max(...chart.points.map((p) => p.label.length)) * 7 + 12) }} />
                <col />
                <col style={{ width: `${Math.max(...values.map((v) => full(v).length)) * 7 + 10}px` }} />
            </colgroup>
            <tbody>
                {chart.points.map((p, i) => (
                    <tr key={p.label} className="group">
                        <th scope="row" className="truncate py-[3px] pr-2 text-left font-normal text-muted-foreground group-hover:text-foreground" title={p.label}>
                            {p.label}
                        </th>
                        <td className="relative p-0">
                            <div
                                className={cn(
                                    'absolute inset-y-[6px] min-w-[2px] bg-chart transition-opacity group-hover:opacity-80',
                                    values[i] < 0 ? 'rounded-l-[4px]' : 'rounded-r-[4px]',
                                    fresh && 'animate-draw motion-reduce:animate-none',
                                )}
                                style={{ left: percent(Math.min(values[i], 0) - low), width: percent(Math.abs(values[i])), animationDelay: `${i * 35}ms` }}
                            />
                            {low < 0 && <div className="absolute inset-y-0 w-px bg-foreground/25" style={{ left: percent(-low) }} />}
                        </td>
                        <td className="p-0 text-right tabular-nums">{full(values[i])}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

export function AnswerChart({ chart, fresh, className, style }: { chart: Chart; fresh?: boolean; className?: string; style?: CSSProperties }) {
    const [measure, setMeasure] = useState(chart.first);
    return (
        <figure className={cn('rounded-md border px-3 pb-2 pt-2.5', className)} style={style}>
            <figcaption className="mb-2 flex items-baseline gap-x-3 text-xs leading-4">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                    {chart.measures.length === 1 ? (
                        <span className="font-medium text-foreground">{titleOf(chart.measures[0])}</span>
                    ) : (
                        chart.measures.map((m, i) => (
                            <button
                                key={i}
                                type="button"
                                aria-pressed={i === measure}
                                className={cn(
                                    'border-b pb-px transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                                    i === measure ? 'border-foreground font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
                                )}
                                onClick={() => setMeasure(i)}
                            >
                                {titleOf(m)}
                            </button>
                        ))
                    )}
                </span>
                <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">by {titleOf(chart.by).toLowerCase()}</span>
            </figcaption>
            {chart.kind === 'line' ? <Line chart={chart} measure={measure} fresh={fresh} /> : <Bars chart={chart} measure={measure} fresh={fresh} />}
        </figure>
    );
}
