// SQL to read, coloured like the editor: keywords, functions, strings and
// numbers in the editor's own theme colours, wrapped rather than scrolled
// sideways, which a panel this narrow cannot afford.

import { Fragment, useMemo, type ReactNode } from 'react';
import type { SqlDialect } from '@/lib/schemaTypes';
import { tokenize } from '@/lib/sqlTokenizer';
import { cn } from '@/lib/utils';

const KEYWORDS = new Set(
    (
        'SELECT FROM WHERE AND OR NOT IN IS NULL AS ON USING JOIN LEFT RIGHT INNER OUTER FULL CROSS NATURAL GROUP BY ORDER HAVING ' +
        'LIMIT OFFSET FETCH FIRST NEXT ROWS ONLY TOP DISTINCT ALL UNION INTERSECT EXCEPT WITH RECURSIVE CASE WHEN THEN ELSE END ' +
        'INSERT INTO VALUES UPDATE SET DELETE RETURNING CREATE TABLE VIEW INDEX ALTER DROP ADD COLUMN PRIMARY KEY FOREIGN REFERENCES ' +
        'DEFAULT CONSTRAINT UNIQUE CHECK ASC DESC NULLS BETWEEN LIKE ILIKE GLOB EXISTS TRUE FALSE OVER PARTITION FILTER WITHIN ' +
        'INTERVAL CAST COLLATE ESCAPE BEGIN COMMIT ROLLBACK TRUNCATE REPLACE IF'
    ).split(' '),
);

function colourOf(kind: string, value: string, next: string | undefined): string | undefined {
    if (kind === 'string') return 'hsl(var(--sql-string))';
    if (kind === 'number') return 'hsl(var(--sql-number))';
    if (kind === 'punct') return 'hsl(var(--muted-foreground))';
    if (kind !== 'word') return undefined;
    if (next === '(' && !KEYWORDS.has(value.toUpperCase())) return 'hsl(var(--sql-function))';
    if (KEYWORDS.has(value.toUpperCase())) return 'hsl(var(--sql-keyword))';
    return undefined;
}

function highlighted(sql: string, dialect?: SqlDialect): ReactNode[] {
    let tokens;
    try {
        tokens = tokenize(sql, dialect ?? {});
    } catch {
        return [sql];
    }
    const out: ReactNode[] = [];
    let at = 0;
    tokens.forEach((t, i) => {
        if (t.start > at) {
            const gap = sql.slice(at, t.start);
            out.push(
                /--|\/\*/.test(gap) ? (
                    <span key={`g${i}`} className="italic" style={{ color: 'hsl(var(--sql-comment))' }}>
                        {gap}
                    </span>
                ) : (
                    <Fragment key={`g${i}`}>{gap}</Fragment>
                ),
            );
        }
        const text = sql.slice(t.start, t.end);
        const colour = colourOf(t.kind, text, tokens[i + 1]?.value);
        out.push(
            colour ? (
                <span key={i} style={{ color: colour }}>
                    {text}
                </span>
            ) : (
                <Fragment key={i}>{text}</Fragment>
            ),
        );
        at = t.end;
    });
    if (at < sql.length) out.push(<Fragment key="end">{sql.slice(at)}</Fragment>);
    return out;
}

export function SqlCode({ sql, dialect, lines, className }: { sql: string; dialect?: SqlDialect; lines?: 1 | 3; className?: string }) {
    const text = sql.trim();
    const nodes = useMemo(() => highlighted(text, dialect), [text, dialect]);
    return (
        <pre
            className={cn(
                'whitespace-pre-wrap font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]',
                lines === 1 && 'truncate whitespace-nowrap',
                lines === 3 && 'line-clamp-3',
                className,
            )}
        >
            {nodes}
        </pre>
    );
}
