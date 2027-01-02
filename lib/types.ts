// Shared types for Typio Chrome Form Recovery NG.
// Stage 0 placeholder — the real shapes will be filled in during Stage 1
// (vertical slice). Kept here so the file structure compiles.

export interface FieldIdentity {
  /** Site origin, e.g. "https://example.com" */
  origin: string;
  /** Normalised pathname (query stripped) */
  pathname: string;
  /** Stable, score-derived identifier for the input across DOM re-renders */
  fieldKey: string;
  /** Weak hint for human readability — never used as primary key */
  domPathHint?: string;
}

export interface Entry {
  id?: number;
  host: string;
  /**
   * Site origin including scheme, e.g. "https://example.com". Optional for
   * rows written before 2026-07 — for those the origin is recoverable from the
   * fieldKey prefix ("o=<origin>|…"); see entryOrigin() in lib/db.ts.
   */
  origin?: string | undefined;
  pathname: string;
  fieldKey: string;
  value: string;
  type: 'text' | 'email' | 'url' | 'search' | 'tel' | 'number' | 'textarea';
  valueLen: number;
  /** Hex SHA-256 of value, used for dedupe */
  textHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface FieldMeta {
  fieldKey: string;
  host: string;
  lastSeen: number;
  /** A card number or IBAN was typed here: nothing from this field is saved. */
  closed?: true;
  hints: {
    name?: string;
    id?: string;
    autocomplete?: string;
    ariaLabel?: string;
    placeholder?: string;
    label?: string;
  };
}

export interface Settings {
  retentionDays: number;
  blocklistHostnames: string[];
  maxEntriesPerField: number;
  maxEntriesPerHost: number;
  saveInIncognito: false; // intentionally a literal — see docs/THREAT_MODEL.md
  schemaVersion: 1;
}

export const DEFAULT_SETTINGS: Settings = {
  retentionDays: 30,
  blocklistHostnames: [],
  maxEntriesPerField: 50,
  maxEntriesPerHost: 1000,
  saveInIncognito: false,
  schemaVersion: 1,
};

// Typed runtime messaging between content / popup / options / service worker.
// See docs/THREAT_MODEL.md — only typed messages cross trust boundaries.

export interface SaveEntryPayload {
  host: string;
  origin?: string | undefined;
  pathname: string;
  fieldKey: string;
  value: string;
  type: Entry['type'];
}

export interface RestoreEntryPayload {
  entryId: number;
  fieldKey: string;
  value: string;
}

export type Message =
  | { type: 'SAVE_ENTRY'; payload: SaveEntryPayload }
  | {
      type: 'QUERY_ENTRIES';
      host: string;
      origin?: string | undefined;
      fieldKey?: string;
      limit?: number;
    }
  | { type: 'DELETE_ENTRY'; id: number }
  /** Sent by a page about its own field: delete its drafts and save no more. */
  | { type: 'CLOSE_FIELD'; host: string; fieldKey: string }
  | { type: 'OPEN_RECOVERY_DIALOG' }
  | { type: 'CONTEXT_MENU_RECOVER' }
  | { type: 'RESTORE_ENTRY'; payload: RestoreEntryPayload }
  | { type: 'RESTORE_INTO_LAST_FOCUSED'; value: string }
  | { type: 'EXPORT_DATA' }
  | { type: 'IMPORT_DATA'; bundle: ImportBundle; dryRun: boolean; byteSize?: number }
  | { type: 'GET_SETTINGS' }
  | { type: 'UPDATE_SETTINGS'; settings: Partial<Settings> }
  | { type: 'CLEAR_DATA_FOR_HOST'; host: string }
  | { type: 'PING' };

export interface ExportBundle {
  schemaVersion: 1;
  exportedAt: number;
  appVersion: string;
  settings: Settings;
  entries: Entry[];
}

export type ImportBundle = unknown;

export interface ImportSummary {
  ok: boolean;
  reason?: string;
  entries: { willInsert: number; willSkipDuplicate: number; invalid: number };
  settings: { willOverwrite: boolean };
}

export type MessageResponse<T = unknown> = { ok: true; data?: T } | { ok: false; error: string };
