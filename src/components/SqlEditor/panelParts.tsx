// Pieces the side panel's tabs share: the SQL as each row's main line, and
// the heading over each day's rows.

import { Children, Fragment, isValidElement } from 'react';
import { cn } from '@/lib/utils';

/** The SQL as a row's main line: wraps between words, and inside one only when it has to. */
export function SqlPreview({ sql, lines, muted, className }: { sql: string; lines?: 2 | 3; muted?: boolean; className?: string }) {
    return (
        <pre
            className={cn(
                'whitespace-pre-wrap font-mono text-xs leading-5 [overflow-wrap:anywhere]',
                lines === 2 && 'line-clamp-2',
                lines === 3 && 'line-clamp-3',
                muted ? 'text-muted-foreground' : 'text-foreground',
                className,
            )}
        >
            {sql.trim()}
        </pre>
    );
}

/**
 * A row's details in one quiet line, an even dot between each. The last one
 * (often a connection's name) gives way first when the panel is narrow.
 */
export function MetaLine({ children, className }: { children: React.ReactNode; className?: string }) {
    const items = Children.toArray(children).filter(isValidElement);
    return (
        <p className={cn('flex min-w-0 items-center gap-1.5 text-[11px] leading-4 tabular-nums text-muted-foreground', className)}>
            {items.map((item, i) => (
                <Fragment key={i}>
                    {i > 0 && <span aria-hidden>·</span>}
                    <span className={cn('whitespace-nowrap', i === items.length - 1 && i > 0 ? 'min-w-0 truncate' : 'shrink-0')}>{item}</span>
                </Fragment>
            ))}
        </p>
    );
}

/** A day's heading in a list, like "Today". */
export function DayHeading({ children }: { children: React.ReactNode }) {
    return <h4 className="px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground">{children}</h4>;
}
