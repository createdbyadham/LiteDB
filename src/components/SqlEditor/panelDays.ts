// History and the audit log read like a ledger: rows grouped under their
// day, each row with just its time.

export function timeLabel(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 minutes ago", "3 hours ago", "yesterday", "4 days ago", then a date. */
export function relativeTime(iso: string, now: Date = new Date()): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    const elapsed = now.getTime() - parsed.getTime();
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (elapsed < MINUTE) return 'just now';
    if (elapsed < HOUR) return rtf.format(-Math.floor(elapsed / MINUTE), 'minute');
    if (parsed.toDateString() === now.toDateString()) return rtf.format(-Math.floor(elapsed / HOUR), 'hour');
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfDay = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
    const days = Math.round((startOfToday.getTime() - startOfDay.getTime()) / DAY);
    if (days <= 6) return rtf.format(-days, 'day');
    return parsed.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        ...(parsed.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    });
}

export function fullTimestamp(iso: string): string {
    const parsed = new Date(iso);
    return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

function dayLabel(date: Date): string {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) return 'Today';
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return date.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    });
}

/** Entries in the order given, cut into runs that share a day. */
export function groupByDay<T extends { at: string }>(entries: T[]): { label: string; entries: T[] }[] {
    const groups: { key: string; label: string; entries: T[] }[] = [];
    for (const entry of entries) {
        const date = new Date(entry.at);
        const key = Number.isNaN(date.getTime()) ? 'unknown' : date.toDateString();
        const last = groups[groups.length - 1];
        if (last?.key === key) last.entries.push(entry);
        else groups.push({ key, label: key === 'unknown' ? 'Undated' : dayLabel(date), entries: [entry] });
    }
    return groups;
}
