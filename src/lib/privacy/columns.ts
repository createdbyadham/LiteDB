// Which columns hold personal data, read from their names.
//
// Databases label their data, so this is the first and surest layer: a value
// compared with `email` or inserted into `last_name` is masked whatever it
// looks like, in any script. Detection (detect.ts, names.ts) only has to cover
// what the names do not reveal.
//
// Pure: shared with the self-test and the eval harness.

import type { SensitiveKind } from './detect';

/** What the user chose for a column: masked always, or never. No entry means the rules decide. */
export type ColumnChoice = 'mask' | 'show';

/** What masking does with a column's values once rules and choices are applied. */
export type ColumnLevel = 'mask' | 'show' | 'auto';

const RULES: [RegExp, SensitiveKind][] = [
    [/pass(word)?|passwd|pwd|secret|token|api_?key|access_?key|private_?key|hash|salt|otp|cvv|cvc|pin_?code/, 'password'],
    [/e_?mail/, 'email'],
    [/phone|mobile|^cell|fax|msisdn|whatsapp/, 'phone'],
    [/iban/, 'iban'],
    [/credit_?card|card_?(no|num|number)|^pan$/, 'card'],
    [/ssn|social_?security|national_?id|passport|licen[cs]e_?(no|num|number)|tax_?id|emirates_?id|id_?number|^nid$/, 'id'],
    [/account_?(no|num|number)/, 'id'],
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
    const name = column.toLowerCase();
    for (const [rule, kind] of RULES) if (rule.test(name)) return kind;
    if (name === 'name' && table && PEOPLE_TABLE.test(table.toLowerCase())) return 'name';
    return null;
}

/** The user's choice wins; otherwise a column the rules recognise is masked. */
export function columnLevel(column: string, table: string | undefined, choice: ColumnChoice | undefined): ColumnLevel {
    if (choice) return choice;
    return columnKind(column, table) ? 'mask' : 'auto';
}
