// The query tabs scroll sideways once they cannot shrink any further. This
// keeps the active tab in view, fades the edges that have more tabs behind
// them, and lets a mouse wheel scroll the strip.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type WheelEvent } from 'react';

/** How wide the fade is, and how far from an edge the active tab is kept. */
const FADE = 24;

export function useTabStrip(activeId: string, visible: boolean, tabCount: number) {
    const ref = useRef<HTMLDivElement>(null);
    const active = useRef(activeId);
    active.current = activeId;
    const [edges, setEdges] = useState({ left: false, right: false });

    const measure = useCallback(() => {
        const strip = ref.current;
        if (!strip) return;
        const left = strip.scrollLeft > 1;
        const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
        setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    }, []);

    /** Scroll just enough that the active tab sits clear of the fades. */
    const reveal = useCallback(() => {
        const strip = ref.current;
        const tab = strip?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(active.current)}"]`);
        if (!strip || !tab || strip.clientWidth === 0) return;
        const s = strip.getBoundingClientRect();
        const t = tab.getBoundingClientRect();
        if (t.left < s.left + FADE) strip.scrollLeft -= s.left + FADE - t.left;
        else if (t.right > s.right - FADE) strip.scrollLeft += t.right - (s.right - FADE);
    }, []);

    // A narrower strip (the window, or the toolbar getting its labels back)
    // would otherwise push the active tab out of sight.
    useEffect(() => {
        const strip = ref.current;
        if (!strip) return;
        const observer = new ResizeObserver(() => {
            reveal();
            measure();
        });
        observer.observe(strip);
        // Each tab too: a title that changes its width changes what fits.
        Array.from(strip.children).forEach((tab) => observer.observe(tab));
        strip.addEventListener('scroll', measure, { passive: true });
        return () => {
            observer.disconnect();
            strip.removeEventListener('scroll', measure);
        };
    }, [measure, reveal, tabCount]);

    // A tab chosen, added or closed, or the editor shown again.
    useLayoutEffect(() => {
        if (!visible) return;
        reveal();
        measure();
    }, [activeId, visible, tabCount, reveal, measure]);

    // A wheel that only scrolls up and down moves the strip sideways.
    const onWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
        const strip = ref.current;
        if (strip && Math.abs(event.deltaY) > Math.abs(event.deltaX)) strip.scrollLeft += event.deltaY;
    }, []);

    let style: CSSProperties | undefined;
    if (edges.left || edges.right) {
        const mask = `linear-gradient(to right, ${edges.left ? 'transparent' : '#000'} 0, #000 ${FADE}px, #000 calc(100% - ${FADE}px), ${edges.right ? 'transparent' : '#000'} 100%)`;
        style = { maskImage: mask, WebkitMaskImage: mask };
    }

    return { ref, style, onWheel };
}

/** True while the element is narrower than `width` CSS pixels. */
export function useNarrowerThan<T extends HTMLElement>(width: number) {
    const ref = useRef<T>(null);
    const [narrow, setNarrow] = useState(false);

    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        const observer = new ResizeObserver(([entry]) => {
            // Hidden (zero wide) says nothing about the space it will have.
            if (entry.contentRect.width > 0) setNarrow(entry.contentRect.width < width);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [width]);

    return { ref, narrow };
}
