// Which columns hold personal data, read from their names.
//
// Databases label their data, so this is the first and surest layer: a value
// compared with `email` or inserted into `last_name` is masked whatever it
// looks like, in any script. Detection (detect.ts, names.ts) only has to cover
// what the names do not reveal.
//
// Pure: shared with the self-test and the eval harness.

import type { SensitiveKind } from './detect';

/**
 * What the user chose for a column: masked always, hidden (never sent, not
 * even as a stand-in), or never masked. No entry means the rules decide.
 */
export type ColumnChoice = 'mask' | 'hide' | 'show';

/** What masking does with a column's values once rules and choices are applied. */
export type ColumnLevel = 'hide' | 'mask' | 'show' | 'auto';

export const COLUMN_CHOICES: readonly ColumnChoice[] = ['mask', 'hide', 'show'];

const RANK: Record<ColumnLevel, number> = { show: 0, auto: 1, mask: 2, hide: 3 };

/** The stricter of two levels: a value built from a hidden and a shown column is hidden. */
export function stricter(a: ColumnLevel, b: ColumnLevel): ColumnLevel {
    return RANK[b] > RANK[a] ? b : a;
}

/** Whether values at this level leave as stand-ins at least: masked or hidden. */
export function concealed(level: ColumnLevel): boolean {
    return level === 'mask' || level === 'hide';
}

const RULES: [RegExp, SensitiveKind][] = [
    [/pass(word)?|passwd|pwd|secret|token|api_?key|access_?key|private_?key|hash|salt|otp|cvv|cvc|pin_?code/, 'password'],
    [/e_?mail/, 'email'],
    [/phone|mobile|^cell|fax|msisdn|whatsapp/, 'phone'],
    [/iban/, 'iban'],
    [/credit_?card|card_?(no|num|number)|^pan$/, 'card'],
    [/ssn|social_?security|national_?id|passport|licen[cs]e_?(no|num|number)|tax_?id|emirates_?id|id_?number|^nid$/, 'id'],
    [/account_?(no|num|number)/, 'id'],
    [/^mrn$|medical_?record|nhs_?(no|num|number)/, 'id'],
    [/^dob$|birth/, 'birthdate'],
    [/^ip$|ip_?addr|remote_?addr|last_?ip/, 'ip'],
    [/address|street|^addr|post_?code|zip_?code|^zip$/, 'address'],
    [/user_?name|^login$|^handle$/, 'username'],
    [/^(first|last|middle|full|given|family|maiden|display|contact|customer|client|user|employee|patient|person|owner|guest|driver)_?name$|^surname$|^[fl]name$/, 'name'],
];

/** Tables whose plain `name` column names a person. */
const PEOPLE_TABLE =
    /user|customer|client|employee|staff|person|people|member|patient|student|contact|author|owner|guest|driver|profile|subscriber|lead|applicant|candidate|teacher|doctor|account/;

/** The kind of personal data a column's name says it holds, or null. */
export function columnKind(column: string, table?: string): SensitiveKind | null {
    // "Full Name" and full-name, common in imported sheets, are full_name.
    const name = column.trim().toLowerCase().replace(/[\s-]+/g, '_');
    for (const [rule, kind] of RULES) if (rule.test(name)) return kind;
    // The table's own name: user_data.products holds products.
    if (name === 'name' && table && PEOPLE_TABLE.test(table.slice(table.lastIndexOf('.') + 1).toLowerCase())) return 'name';
    return null;
}

/**
 * A column's level when it may come from any of several tables: the strictest
 * of them. "Never mask" on one table's column does not uncover another's, and
 * counts where the other tables have nothing to say.
 */
export function levelAcross(column: string, tables: string[], choiceOf: (table: string, column: string) => ColumnChoice | undefined): ColumnLevel {
    if (!tables.length) return columnLevel(column, undefined, undefined);
    const levels = tables.map((t) => columnLevel(column, t, choiceOf(t, column)));
    const strictest = levels.reduce(stricter);
    return strictest === 'auto' && levels.includes('show') ? 'show' : strictest;
}

/** Which columns to mask on one connection, as plain data. */
export interface MaskRules {
    /** The rules for column names, and the look at each value. Off: only the columns the user chose. */
    auto: boolean;
    /** The user's choices, by `table.column` in lower case. */
    columns: Record<string, ColumnChoice>;
}

/** What to mask for agents on one connection: it travels to litedb-mcp in the handoff file. */
export interface Masking extends MaskRules {
    /** Look for names in free text too, where the name model can run. */
    names: boolean;
}

/** Whether there is anything to mask at all: the rules are on, or a column was chosen. */
export function masksAnything(masking: Masking): boolean {
    return masking.auto || Object.values(masking.columns).some((choice) => choice !== 'show');
}

/** The engines' own tables that keep samples of other tables' values, and the columns they keep them in. */
const STATISTICS_TABLE = /(^|\.)(pg_stats(_ext(_exprs)?)?|pg_statistic(_ext_data)?|sqlite_stat[34]|column_statistics|column_stats|(all|dba|user)_(tab|part|subpart)_(histograms|columns|cols|col_statistics)|(all|dba|user)_(part|subpart)_col_statistics)$/i;
const STATISTICS_VALUES = /^(most_common_(vals|base_freqs|elems)|histogram_bounds|range_bounds_histogram|stavalues\d|stxd(mcv|expr)|sample|histogram|min_value|max_value|low_value|high_value|endpoint_value|endpoint_actual_value(_raw)?)$/i;
/** SQL Server's, which come from a function or from DBCC SHOW_STATISTICS and not from a table. */
const SAMPLED_KEY = /^range_hi(gh)?_key$/i;

/** The strictest choice that conceals a column of this name in any table. */
function concealedAnywhere(rules: MaskRules, column: string): ColumnChoice | undefined {
    const end = `.${column.toLowerCase()}`;
    const chosen = Object.entries(rules.columns).filter(([key, choice]) => choice !== 'show' && key.endsWith(end));
    return chosen.length ? (chosen.some(([, choice]) => choice === 'hide') ? 'hide' : 'mask') : undefined;
}

/**
 * The level of a column under `rules`, when it may come from any of `tables`.
 * `isTable` says which of them are known to be tables. A view shows columns of
 * tables it does not name, so unless the user chose for the view itself, what
 * they chose for a column of that name in any table counts.
 */
export function levelBy(rules: MaskRules, column: string, tables: string[], isTable: (table: string) => boolean = () => true): ColumnLevel {
    if (SAMPLED_KEY.test(column) || (STATISTICS_VALUES.test(column) && tables.some((t) => STATISTICS_TABLE.test(t)))) return 'hide';
    const choiceOf = (table: string, name: string): ColumnChoice | undefined =>
        rules.columns[`${table}.${name}`.toLowerCase()] ?? (isTable(table) ? undefined : concealedAnywhere(rules, name));
    if (rules.auto) return levelAcross(column, tables, choiceOf);
    const chosen = tables.map((t) => choiceOf(t, column)).filter((c): c is ColumnChoice => c !== undefined);
    return chosen.length ? chosen.reduce<ColumnLevel>(stricter, 'show') : 'show';
}

/**
 * The user's choice wins; otherwise a column the rules recognise is masked,
 * and one that holds secrets (passwords, hashes, tokens, keys) is hidden: a
 * stand-in for a password hash tells the model nothing it needs.
 */
export function columnLevel(column: string, table: string | undefined, choice: ColumnChoice | undefined): ColumnLevel {
    if (choice) return choice;
    const kind = columnKind(column, table);
    return kind === 'password' ? 'hide' : kind ? 'mask' : 'auto';
}
