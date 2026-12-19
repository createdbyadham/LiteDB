// What looks personal or secret in a piece of text, found without a model:
// validator.js for emails, card numbers (Luhn), IBANs (check digits), IP
// addresses and JWTs, libphonenumber-js for phone numbers, and the prefixes of
// the API keys people paste most (taken from gitleaks's rules).
//
// Measured on 49 made-up cases before it was written: these checks alone
// caught every email, card, IBAN, IP address, key and password written as
// "password is ...", and no product, city or order number. They catch no
// names; that is the job of names.ts, which runs a model.
//
// Kept free of browser, Tauri and network imports: the self-test, the eval
// harness and the MCP server can all use it.

import isCreditCard from 'validator/es/lib/isCreditCard';
import isEmail from 'validator/es/lib/isEmail';
import isIBAN from 'validator/es/lib/isIBAN';
import isIP from 'validator/es/lib/isIP';
import isJWT from 'validator/es/lib/isJWT';
import { findPhoneNumbersInText, type CountryCode } from 'libphonenumber-js/min';

export type { CountryCode };

/** What a masked value was, as its stand-in says: `<email_1>`. */
export type SensitiveKind =
    | 'email'
    | 'phone'
    | 'card'
    | 'iban'
    | 'ip'
    | 'token'
    | 'password'
    | 'id'
    | 'name'
    | 'address'
    | 'username'
    | 'birthdate'
    | 'value';

export interface Detection {
    start: number;
    end: number;
    kind: SensitiveKind;
    /** The value as the database writes it, where the text spells it another way: "amina farouk" for Amina Farouk. */
    as?: string;
    /** Only some words of the value in the database: "Grace" for Grace Okoro. */
    part?: boolean;
    /** The columns it was found in, as table.column. */
    places?: string[];
}

const KEY = new RegExp(
    [
        String.raw`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`,
        String.raw`\bgh[pousr]_[A-Za-z0-9]{36}\b`,
        String.raw`\bgithub_pat_\w{22,}`,
        String.raw`\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}`,
        String.raw`\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}`,
        String.raw`\bxox[abprs]-[A-Za-z0-9-]{10,}`,
        String.raw`\bAIza[0-9A-Za-z_-]{35}\b`,
        String.raw`\bglpat-[A-Za-z0-9_-]{20}\b`,
        String.raw`\bhf_[A-Za-z0-9]{30,}\b`,
        String.raw`\bnpm_[A-Za-z0-9]{36}\b`,
        String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`,
    ].join('|'),
    'g',
);
const PASSWORD_IN_TEXT = /\b(?:password|passcode|passwd|pwd|pin)\s*(?:is|:|=)\s*(\S+)/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CARD = /\b(?:\d[ -]?){12,18}\d\b/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const US_SSN = /\b\d{3}-\d{2}-\d{4}\b/g;
/** Emirates ID: 784-YYYY-NNNNNNN-N. */
const EMIRATES_ID = /\b784-?\d{4}-?\d{7}-?\d\b/g;

/** A full stop or comma after a value belongs to the sentence. */
function trimEnd(text: string, start: number, end: number): number {
    while (end > start && /[.,;:!?)]/.test(text[end - 1])) end--;
    return end;
}

export interface PatternOptions {
    /** Where a phone number written without +country is read from: the OS region. */
    defaultCountry?: CountryCode;
}

/** Everything in `text` the checks above recognise, in order, without overlaps. */
export function findPatterns(text: string, options: PatternOptions = {}): Detection[] {
    if (!text) return [];
    const found: Detection[] = [];
    const each = (re: RegExp, check: (value: string) => boolean, kind: SensitiveKind, group = 0) => {
        for (const m of text.matchAll(re)) {
            const value = m[group];
            if (!value || !check(value)) continue;
            const start = (m.index ?? 0) + m[0].indexOf(value);
            const end = trimEnd(text, start, start + value.length);
            if (end > start) found.push({ start, end, kind });
        }
    };
    each(KEY, () => true, 'token');
    each(JWT, (v) => isJWT(v), 'token');
    each(PASSWORD_IN_TEXT, () => true, 'password', 1);
    each(EMAIL, (v) => isEmail(trimTrailing(v)), 'email');
    each(CARD, (v) => isCreditCard(v.replace(/[ -]/g, '')), 'card');
    each(IBAN, (v) => isIBAN(v.replace(/ /g, '')), 'iban');
    each(IPV4, (v) => isIP(v, 4), 'ip');
    each(US_SSN, () => true, 'id');
    each(EMIRATES_ID, () => true, 'id');
    try {
        for (const p of findPhoneNumbersInText(text, { defaultCountry: options.defaultCountry })) {
            found.push({ start: p.startsAt, end: p.endsAt, kind: 'phone' });
        }
    } catch {
        // A malformed region code reads no phone numbers rather than failing the request.
    }
    return mergeDetections(found);
}

function trimTrailing(value: string): string {
    return value.replace(/[.,;:!?)]+$/, '');
}

/**
 * Sort and join overlapping spans. Where two overlap, the one that starts
 * first names the kind: a key that contains digits is a key, not a phone.
 */
// Most specific first: where a checked pattern (an email) and the model's
// label (a username) cover the same text, the stand-in says what it is.
const SPECIFICITY: SensitiveKind[] = ['token', 'card', 'iban', 'email', 'phone', 'ip', 'id', 'password', 'birthdate', 'username', 'address', 'name', 'value'];

export function mergeDetections(spans: Detection[]): Detection[] {
    const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
    const out: Detection[] = [];
    for (const span of sorted) {
        const last = out[out.length - 1];
        if (last && span.start < last.end) {
            if (span.end > last.end) {
                last.end = span.end;
                // The joined span is no longer the value the database knows.
                delete last.as;
                delete last.part;
                delete last.places;
            }
            if (SPECIFICITY.indexOf(span.kind) < SPECIFICITY.indexOf(last.kind)) last.kind = span.kind;
        } else out.push({ ...span });
    }
    return out;
}

/**
 * Widen a span to the whole word it touches: a model that flags `sara` in
 * `sara_ali92`, or `Kate O` in `Kate O'Brien`, would otherwise leave the rest
 * in the clear. Measured: it turned three partial catches into full ones.
 */
export function widenToWords(text: string, span: Detection): Detection {
    let { start, end } = span;
    while (start > 0 && inWord(text, start - 1)) start--;
    while (end < text.length && inWord(text, end)) end++;
    return { start, end: trimEnd(text, start, end), kind: span.kind };
}

const ALNUM = /[\p{L}\p{N}]/u;

/**
 * Not past a space, a LIKE wildcard ('%Sara Ali%' keeps its pattern) or a
 * quote: an apostrophe is part of a word only between letters, as in
 * O'Brien, so 'sara@zahra.ae' in a query plan loses its quotes, not its kind.
 */
function inWord(text: string, i: number): boolean {
    const c = text[i];
    if (/[\s,;()"%]/.test(c)) return false;
    if (c === "'" || c === '\u2019') return ALNUM.test(text[i - 1] ?? '') && ALNUM.test(text[i + 1] ?? '');
    return true;
}

/**
 * Whether a short value is worth asking the name model about. Numbers, dates,
 * codes and single lower-case words (status values like `shipped`) are not:
 * the model costs tens of milliseconds a call, and they are not names.
 */
export function mayHoldNames(value: string): boolean {
    if (value.length < 2 || value.length > 4000) return false;
    if (!/\p{L}/u.test(value)) return false;
    if (/^[\p{Ll}\d_-]+$/u.test(value)) return false;
    if (/^[0-9a-f-]{16,}$/i.test(value)) return false;
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return false;
    return true;
}

/** The region a phone number without +country belongs to, from a locale such as en-GB or ar-AE. */
export function regionOf(locale: string | undefined): CountryCode | undefined {
    const region = locale?.match(/[-_]([A-Z]{2})\b/)?.[1];
    return region ? (region as CountryCode) : undefined;
}
