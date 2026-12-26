// SQL Server's types: how they are written, and their values as text.
//
// Converting by default loses things (a datetime becomes `Jan  2 2026
// 3:04AM`, a float six digits), so each type is converted with the style that
// keeps all of it. Undo reads and writes rows this way too (undoImage.ts).
//
// Free of browser and Tauri imports: the MCP server and the self-tests use it.

/** `varchar(50)`, `decimal(10,2)`, `datetime2(3)`, from sys.columns and sys.types. */
export function mssqlTypeName(name: string, maxLength: number, precision: number, scale: number): string {
    switch (name) {
        case 'varchar':
        case 'char':
        case 'varbinary':
        case 'binary':
            return `${name}(${maxLength === -1 ? 'max' : maxLength})`;
        case 'nvarchar':
        case 'nchar':
            // Two bytes to a character.
            return `${name}(${maxLength === -1 ? 'max' : maxLength / 2})`;
        case 'decimal':
        case 'numeric':
            return `${name}(${precision},${scale})`;
        case 'datetime2':
        case 'datetimeoffset':
        case 'time':
            return scale === 7 ? name : `${name}(${scale})`;
        case 'float':
            return precision === 53 ? name : `${name}(${precision})`;
        // The same type by its two names; this one does not read as a time.
        case 'timestamp':
            return 'rowversion';
        default:
            return name;
    }
}

const base = (type: string): string => type.toLowerCase().replace(/^.*\./, '').replace(/[[\]]/g, '').replace(/\s*\(.*$/, '').trim();

/** Types with methods instead of a conversion. */
export const isClrType = (type: string): boolean => ['geography', 'geometry', 'hierarchyid'].includes(base(type));
export const isBytesType = (type: string): boolean => ['binary', 'varbinary', 'image', 'rowversion', 'timestamp'].includes(base(type));
/** The two old types that read `2026-01-02` by the login's language, as day or month first. */
export const isOldDateType = (type: string): boolean => ['datetime', 'smalldatetime'].includes(base(type));
export const isDateType = (type: string): boolean => ['date', 'time', 'datetime', 'smalldatetime', 'datetime2', 'datetimeoffset'].includes(base(type));
export const isWideText = (type: string): boolean => ['nchar', 'nvarchar', 'ntext', 'xml', 'sysname', 'json'].includes(base(type));
export const isNarrowText = (type: string): boolean => ['char', 'varchar', 'text'].includes(base(type));
export const isNumberType = (type: string): boolean =>
    ['tinyint', 'smallint', 'int', 'bigint', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney'].includes(base(type));
/** Types no comparison or sort takes. */
export const isIncomparable = (type: string): boolean => ['xml', 'text', 'ntext', 'image', 'geography', 'geometry', 'json', 'vector'].includes(base(type));

/** A column's value as text, all of it, or null for a type that has no text. */
export function mssqlText(column: string, type: string): string | null {
    const t = base(type);
    if (isDateType(t)) return `CONVERT(nvarchar(40), ${column}, 121)`;
    if (isBytesType(t)) return null;
    if (t === 'float' || t === 'real') return `CONVERT(nvarchar(40), ${column}, 3)`;
    if (t === 'money' || t === 'smallmoney') return `CONVERT(nvarchar(40), ${column}, 2)`;
    if (isClrType(t)) return `${column}.ToString()`;
    return `CONVERT(nvarchar(max), ${column})`;
}

/** `2026-01-02 03:04:05` as the two old date types read the same in every language: `2026-01-02T03:04:05`. */
export function oldDateText(text: string): string {
    const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)\d*)?$/.exec(text.trim());
    if (!match) return text;
    const time = match[2] ?? '00:00:00';
    return `${match[1]}T${/^\d{2}:\d{2}$/.test(time) ? `${time}:00` : time}`;
}

/** An expression without the brackets SQL Server stores around it: `((0))` is `0`, `(getdate())` is `getdate()`. */
export function withoutOuterBrackets(text: string): string {
    let out = text.trim();
    while (out.startsWith('(') && out.endsWith(')')) {
        let depth = 0;
        let quoted = false;
        for (let i = 0; i < out.length; i++) {
            const ch = out[i];
            if (ch === "'") quoted = !quoted;
            if (quoted) continue;
            if (ch === '(') depth++;
            // The first bracket closes before the end: `(1)+(2)`.
            if (ch === ')' && --depth === 0 && i < out.length - 1) return out;
        }
        out = out.slice(1, -1).trim();
    }
    return out;
}
