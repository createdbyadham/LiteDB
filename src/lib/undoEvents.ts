// How a button anywhere asks for an Undo, and hears that it was done.

import type { AuditEntry } from './auditLog';

/** detail: the audit entry. */
export const UNDO_REQUESTED = 'litedb:undo-requested';
/** detail: the undo link. */
export const UNDO_DONE = 'litedb:undo-done';

export const requestUndo = (entry: AuditEntry): void => {
    window.dispatchEvent(new CustomEvent(UNDO_REQUESTED, { detail: entry }));
};
