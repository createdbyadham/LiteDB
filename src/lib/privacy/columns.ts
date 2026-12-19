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
