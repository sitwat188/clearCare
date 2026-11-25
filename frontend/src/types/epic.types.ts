/**
 * Epic for providers (Hyperspace sign-in): connection, patient link, sending care instructions as notes, read-back.
 */

export interface EpicConnectionStatus {
  connected: boolean;
  configured: boolean;
  expiresAt?: string;
}

/** Where an instruction stands in the patient's Epic chart. */
export type EpicInstructionState =
  | 'not_sent'
  | 'in_progress'
  | 'unknown'
  | 'current'
  | 'out_of_date'
  | 'deleted_in_epic'
  | 'failed';

export interface EpicPushHistoryItem {
  id: string;
  status: 'pending' | 'done' | 'failed';
  instructionVersion: number;
  failureReason: string | null;
  byMe: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface EpicSummaryInstruction {
  instructionId: string;
  title: string;
  type: string;
  status: string;
  version: number;
  deleted: boolean;
  epicState: EpicInstructionState;
  lastEncounterId: string | null;
  history: EpicPushHistoryItem[];
}

export interface EpicSummary {
  connection: EpicConnectionStatus;
  capabilities: { update: boolean; retract: boolean };
  link: { epicPatientId: string; linkedAt: string } | null;
  instructions: EpicSummaryInstruction[];
}

export interface EpicPatientCandidate {
  epicPatientId: string;
  name: string;
  birthDate: string | null;
  gender: string | null;
  identifiers: Array<{ label: string; value: string }>;
  viaMyChart: boolean;
}

export interface EpicEncounter {
  id: string;
  date: string | null;
  type: string | null;
  status: string | null;
}

export interface EpicNoteSummary {
  id: string;
  date: string | null;
  type: string;
  status: string | null;
  docStatus: string | null;
  author: string | null;
  fromClearCare: boolean;
  instructionId: string | null;
}

export interface EpicNoteText {
  text: string | null;
  reason?: string;
}
