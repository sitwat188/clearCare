/**
 * Epic for providers. Errors are passed through unchanged (axios errors), so callers can read
 * response.status and response.data.code (e.g. 428 EPIC_SIGN_IN_REQUIRED).
 */
import { isAxiosError } from 'axios';
import { apiEndpoints } from './apiEndpoints';
import type {
  EpicConnectionStatus,
  EpicEncounter,
  EpicNoteSummary,
  EpicNoteText,
  EpicPatientCandidate,
  EpicSummary,
} from '../types/epic.types';

const e = apiEndpoints.epicClinician;

export const epicClinicianService = {
  getStatus: async (): Promise<EpicConnectionStatus> => (await e.getStatus()).data,
  getAuthorizeUrl: async (returnTo: string): Promise<string> => (await e.getAuthorizeUrl(returnTo)).data.url,
  completeConnect: async (code: string, state: string) => (await e.completeConnect(code, state)).data,
  disconnect: async () => (await e.disconnect()).data,
  getSummary: async (patientId: string): Promise<EpicSummary> => (await e.getSummary(patientId)).data,
  getCandidates: async (patientId: string): Promise<EpicPatientCandidate[]> => (await e.getCandidates(patientId)).data,
  link: async (patientId: string, epicPatientId: string) => (await e.link(patientId, epicPatientId)).data,
  unlink: async (patientId: string) => (await e.unlink(patientId)).data,
  getEncounters: async (patientId: string): Promise<EpicEncounter[]> => (await e.getEncounters(patientId)).data,
  getNotes: async (patientId: string): Promise<EpicNoteSummary[]> => (await e.getNotes(patientId)).data,
  getNoteText: async (patientId: string, id: string): Promise<EpicNoteText> => (await e.getNoteText(patientId, id)).data,
  previewNote: async (instructionId: string): Promise<string> => (await e.previewNote(instructionId)).data.text,
  sendNote: async (instructionId: string, encounterId: string) => (await e.sendNote(instructionId, encounterId)).data,
  resolve: async (instructionId: string) => (await e.resolve(instructionId)).data,
};

/** True when the backend says the provider must sign in to Epic again (428, never 401). */
export function isEpicSignInRequired(err: unknown): boolean {
  return (
    isAxiosError(err) &&
    err.response?.status === 428 &&
    (err.response.data as { code?: string } | undefined)?.code === 'EPIC_SIGN_IN_REQUIRED'
  );
}

/** Server message for display, or a fallback. */
export function epicErrorMessage(err: unknown, fallback = 'Something went wrong talking to Epic.'): string {
  if (isAxiosError(err)) {
    if (err.code === 'ECONNABORTED') {
      return "Epic didn't respond in time. If you were sending a note, check the patient's Epic notes before trying again.";
    }
    const message = (err.response?.data as { message?: unknown } | undefined)?.message;
    if (typeof message === 'string' && message.trim()) return message;
    if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
  }
  return fallback;
}
