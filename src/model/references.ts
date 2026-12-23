import { invoke } from "@tauri-apps/api/core";

export const MAX_ACTIVE_REFERENCES = 3;
export const MAX_LIBRARY_REFERENCES = 50;
export const REFERENCE_NAME_MAX = 80;
export const REFERENCE_NOTE_MAX = 120;

export interface ReferenceSummary {
  id: string;
  name: string;
  note: string;
  seconds: number;
  added_at: number;
  lufs?: number | null;
  low_peak_hz?: number | null;
  low_peak_note?: string | null;
  sub_share?: number | null;
  side_to_mid_db?: number | null;
  below_150_hz_correlation?: number | null;
  dynamic_contrast_lu?: number | null;
}

export interface ReferenceLibraryView {
  tracks: ReferenceSummary[];
  active_ids: string[];
}

export function listReferences(): Promise<ReferenceLibraryView> {
  return invoke<ReferenceLibraryView>("list_references");
}

export function pickReference(): Promise<ReferenceSummary | null> {
  return invoke<ReferenceSummary | null>("pick_reference");
}

export function updateReference(id: string, name: string, note: string): Promise<ReferenceSummary> {
  return invoke<ReferenceSummary>("update_reference", { id, name, note });
}

export function deleteReference(id: string): Promise<string[]> {
  return invoke<string[]>("delete_reference", { id });
}

export function setActiveReferences(ids: string[]): Promise<string[]> {
  return invoke<string[]>("set_active_references", { ids });
}
