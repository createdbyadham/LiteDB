// When masking applies, and how its result reads. Pure, for the self-test.

import type { SensitiveKind } from './detect';

/** With hosted providers only (the default), with every provider, or never. */
export type MaskingMode = 'hosted' | 'always' | 'off';

export const MASKING_MODES: readonly MaskingMode[] = ['hosted', 'always', 'off'];

/** An endpoint on this machine: Ollama, LM Studio or a proxy on localhost sends nothing away. */
export function isLocalEndpoint(endpoint: string | undefined): boolean {
    if (!endpoint) return false;
    try {
        const host = new URL(endpoint.trim()).hostname.replace(/^\[|\]$/g, '');
        return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
    } catch {
        return false;
    }
}

export function maskingApplies(mode: MaskingMode, provider: string, endpoint: string | undefined): boolean {
    if (mode === 'off') return false;
    if (mode === 'always') return true;
    return provider !== 'ollama' && !isLocalEndpoint(endpoint);
}

const KIND_NAMES: Record<SensitiveKind, [string, string]> = {
    email: ['an email address', 'email addresses'],
    phone: ['a phone number', 'phone numbers'],
    card: ['a card number', 'card numbers'],
    iban: ['an IBAN', 'IBANs'],
    ip: ['an IP address', 'IP addresses'],
    token: ['a key or token', 'keys or tokens'],
    password: ['a password', 'passwords'],
    id: ['an ID number', 'ID numbers'],
    name: ['a name', 'names'],
    address: ['an address', 'addresses'],
    username: ['a username', 'usernames'],
    birthdate: ['a birth date', 'birth dates'],
    value: ['a value from a private column', 'values from private columns'],
};

/** What a request masked, for the line under its answer. */
export interface MaskReport {
    masked: number;
    counts: Partial<Record<SensitiveKind, number>>;
    /** False when the name model was wanted and could not load. */
    namesChecked: boolean;
    nameError?: string;
    /** False when the question could not be compared with every private column in time. Absent: nothing to compare. */
    valuesChecked?: boolean;
}

/** Whether something that should have been looked for was not. */
export function checkedInFull(report: MaskReport): boolean {
    return report.namesChecked && report.valuesChecked !== false;
}

/** What a request masked, as one sentence; null when there is nothing to say. */
export function maskedLine(report: MaskReport | null | undefined): string | null {
    if (!report) return null;
    const masked = report.masked > 0 ? `Masked before sending: ${describeMasked(report.counts)}.` : '';
    const names = report.namesChecked ? '' : 'Names were not checked: the name finder did not load.';
    const values = report.valuesChecked === false ? 'Your question was not compared with every private column: the database took too long or refused.' : '';
    return [masked, names, values].filter(Boolean).join(' ') || null;
}

/** "2 names and an email address", for the line under an answer. */
export function describeMasked(counts: Partial<Record<SensitiveKind, number>>): string {
    const parts = (Object.entries(counts) as [SensitiveKind, number][])
        .sort((a, b) => b[1] - a[1])
        .map(([kind, n]) => (n === 1 ? KIND_NAMES[kind][0] : `${n} ${KIND_NAMES[kind][1]}`));
    if (parts.length <= 1) return parts[0] ?? '';
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
