// History and the audit log read like a ledger: rows grouped under their
// day, each row with just its time.

export function timeLabel(iso: string): string {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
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
