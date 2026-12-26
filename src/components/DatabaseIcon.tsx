import type { SqlDialect } from '@/lib/schemaTypes';
import { DIALECT_NAMES } from '@/lib/sqlDialect';
import { cn } from '@/lib/utils';

/**
 * The databases' own marks in their own colours, redrawn as line icons so they
 * sit with the app's other icons and stay clear at 20 px. SQLite, Postgres and
 * MySQL are the ones on the landing page. Each mark belongs to its maker and is
 * shown only to name the database.
 */
const MARKS: Record<SqlDialect, { color: string; lines: string[]; eyes?: number[][]; width?: number }> = {
    sqlite: {
        color: 'text-[#0F80CC] dark:text-[#3FA9E8]',
        lines: [
            'M10.8 20.9H4.6A2.6 2.6 0 0 1 2 18.3V5.3A2.6 2.6 0 0 1 4.6 2.7H14.4',
            'M13.7 16.4C11.6 11.2 15.4 2.6 19.9 1.3C22.4 .7 23.2 3.4 22.3 6.5C21.5 9.4 20.1 11.6 18.4 13.7C17.1 15.2 15.3 15.4 13.7 16.4',
            'M12.9 22.9C12.8 17.4 14.6 11 18.6 6',
        ],
    },
    postgres: {
        color: 'text-[#4169E1] dark:text-[#7D9BF2]',
        lines: [
            'M8.8 1.7C5 .3 1.1 .9 1 5.6C1 9.2 3.1 16.9 5 16.9C6.2 16.9 7 15.2 8.2 14',
            'M8.8 1.7C7.2 3.6 7.4 6 7.4 8.2C7.4 10 6.9 11.2 7.6 12.8C8.2 14 9.6 14.5 10.9 14.6C12.2 14.9 11.9 16.4 11.9 18C11.9 20.8 12 23.2 14.5 23.2C17.2 23.2 17.6 21 17.9 18.8L18.3 15.8C18.4 14.9 18.8 14.4 19.5 14',
            'M8.8 1.7C10.8 .4 13.6 .5 15.4 1.3C17.8 2.4 19.7 5 19.6 7.2C19.5 9.4 20.2 11.4 19.5 14C21.4 11.4 23.2 7 22.9 4C22.4 .8 18.2 .2 15.4 1.3',
            'M18.3 16.3C20.2 16.6 21.9 16.2 22.9 15',
            'M11.8 16.6C10.6 17.6 9 17.7 7.9 16.9',
        ],
        eyes: [[10.4, 7.6], [16.8, 7.4]],
    },
    mysql: {
        color: 'text-[#4479A1] dark:text-[#6BA6CF]',
        lines: [
            'M10.9 18.38C9.58 17.28 8.26 15.52 7.38 13.54C6.72 14.42 6.94 16.4 6.06 16.51C4.52 16.4 4.3 12 5.29 9.58C4.3 8.26 3.64 5.84 2.98 4.74C2.32 3.64 1.44 2.98 1.77 2.1C2.54 1.22 4.3 2.1 5.4 3.09C9.8 2.76 13.54 6.72 14.86 9.58C15.74 11.56 16.18 13.32 16.84 14.53C18.6 15.08 20.58 16.18 21.9 17.83C20.8 18.16 19.26 18.16 18.27 18.49C19.04 20.14 21.24 20.8 22.56 22.34',
        ],
        eyes: [[6.3, 5.6]],
    },
    mssql: {
        color: 'text-[#CC2927] dark:text-[#F0605D]',
        lines: [
            'M11.4 4.2C10.6 3 10.2 1.9 9.9 .9L4.9 2.7C7 4.8 8.5 6.2 8.5 8.8C8.5 12 6.4 14 3 17C1.6 18.3 .9 19.5 1.4 20.6C2.5 22.7 7.4 23.3 11.8 23.3C13.7 19.8 14.6 16 14.2 12.1',
            'M4.9 2.7C9 4.4 17.6 3 22.6 9.7C15 11.1 9.2 13.2 5.4 15',
            'M8.4 7.1C11.6 7 14.4 8.2 16.6 10.9',
            'M11.2 4.6C12 7.6 11.2 10.2 9.6 13.2',
            'M5.2 15.4C5.2 18.4 7.6 21 12.4 22',
            'M11.2 12.9C10.4 16.6 8.8 19.6 6.4 22.6',
        ],
        width: 1.4,
    },
    oracle: {
        color: 'text-[#F80000] dark:text-[#FF3B30]',
        lines: ['M7.6 5.75H16.4A6.25 6.25 0 0 1 16.4 18.25H7.6A6.25 6.25 0 0 1 7.6 5.75Z'],
        width: 2.8,
    },
};

/** `titled`: where nothing beside it names the database. */
export function DatabaseIcon({ dialect, className, titled = false }: { dialect: SqlDialect; className?: string; titled?: boolean }) {
    const { color, lines, eyes = [], width = 1.7 } = MARKS[dialect];
    return (
        <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={width}
            strokeLinecap="round"
            strokeLinejoin="round"
            className={cn('shrink-0', color, className)}
            {...(titled ? { role: 'img', 'aria-label': DIALECT_NAMES[dialect] } : { 'aria-hidden': true })}
        >
            {lines.map((d) => (
                <path key={d} d={d} />
            ))}
            {eyes.map(([x, y]) => (
                <circle key={x} cx={x} cy={y} r={1} fill="currentColor" stroke="none" />
            ))}
        </svg>
    );
}
