/**
 * Health connections (Fasten Connect) service
 * Patient: list, connect, disconnect, status. Provider: list for patient, status, request EHI export.
 */

import { apiEndpoints } from './apiEndpoints';
import type {
  HealthConnection,
  AddConnectionResponse,
  FastenConnectionStatus,
  FastenEhiExportResponse,
  PatientHealthData,
  EpicConnectResult,
  MedplumImportResult,
} from '../types/health-connections.types';

const getData = <T>(res: { success: boolean; data: T }): T => res.data;

export const healthConnectionsService = {
  /** List current user's (patient) health connections */
  listMyConnections: async (): Promise<HealthConnection[]> => {
    const res = await apiEndpoints.healthConnections.listMyConnections();
    return getData(res) ?? [];
  },

  /** URL to start Fasten Connect flow (null if not configured) */
  getConnectUrl: async (): Promise<string | null> => {
    const res = await apiEndpoints.healthConnections.getConnectUrl();
    return getData(res)?.url ?? null;
  },

  /** Add connection after Fasten redirect (patient); backend may trigger EHI export and return ehiExport. */
  addConnection: async (orgConnectionId: string, sourceName?: string): Promise<AddConnectionResponse> => {
    const res = await apiEndpoints.healthConnections.addConnection(orgConnectionId, sourceName);
    return getData(res);
  },

  /** Request EHI export / sync for a connection (patient) */
  requestExport: async (orgConnectionId: string): Promise<FastenEhiExportResponse | null> => {
    const res = await apiEndpoints.healthConnections.requestExport(orgConnectionId);
    return getData(res) ?? null;
  },

  /** Remove connection (patient) */
  removeConnection: async (orgConnectionId: string): Promise<void> => {
    await apiEndpoints.healthConnections.removeConnection(orgConnectionId);
  },

  /** Get Fasten status for a connection (patient) */
  getConnectionStatus: async (orgConnectionId: string): Promise<FastenConnectionStatus | null> => {
    const res = await apiEndpoints.healthConnections.getConnectionStatus(orgConnectionId);
    return getData(res) ?? null;
  },

  /** Provider/Admin: list health connections for a patient */
  listForPatient: async (patientId: string): Promise<HealthConnection[]> => {
    const res = await apiEndpoints.healthConnectionsPatient.listForPatient(patientId);
    return getData(res) ?? [];
  },

  /** Provider/Admin: get connection status for a patient's connection */
  getConnectionStatusForPatient: async (
    patientId: string,
    orgConnectionId: string,
  ): Promise<FastenConnectionStatus | null> => {
    const res = await apiEndpoints.healthConnectionsPatient.getConnectionStatus(patientId, orgConnectionId);
    return getData(res) ?? null;
  },

  /** Provider/Admin: request EHI export for a patient's connection */
  requestEhiExport: async (
    patientId: string,
    orgConnectionId: string,
  ): Promise<FastenEhiExportResponse | null> => {
    const res = await apiEndpoints.healthConnectionsPatient.requestEhiExport(patientId, orgConnectionId);
    return getData(res) ?? null;
  },

  /** Patient: get imported health data (labs/vitals, medications, conditions, encounters, allergies, immunizations). Filter on the frontend. */
  getMyHealthData: async (): Promise<PatientHealthData> => {
    const res = await apiEndpoints.healthConnections.getMyHealthData();
    return normalizeHealthData(getData(res));
  },

  /** Provider/Admin: get health data for a patient */
  getHealthDataForPatient: async (patientId: string): Promise<PatientHealthData> => {
    const res = await apiEndpoints.healthConnectionsPatient.getHealthData(patientId);
    return normalizeHealthData(getData(res));
  },

  /** Patient: Epic MyChart sign-in URL (open in the same tab so the session survives the redirect). */
  getEpicAuthorizeUrl: async (): Promise<string> => {
    const res = await apiEndpoints.epicMyChart.getAuthorizeUrl();
    return getData(res).url;
  },

  /** Patient: complete Epic MyChart sign-in with the code/state Epic returned; imports records. */
  completeEpicConnect: async (code: string, state: string): Promise<EpicConnectResult> => {
    const res = await apiEndpoints.epicMyChart.completeConnect(code, state);
    return getData(res);
  },

  /** Patient: import their own records from Medplum (replaces previously imported Medplum data). */
  importFromMedplum: async (): Promise<MedplumImportResult> => {
    const res = await apiEndpoints.medplumImport.importMyRecords();
    return getData(res);
  },
};

/** Always return every list, so older responses or empty data never leave a field undefined. */
function normalizeHealthData(data: Partial<PatientHealthData> | null | undefined): PatientHealthData {
  return {
    observations: data?.observations ?? [],
    medications: data?.medications ?? [],
    conditions: data?.conditions ?? [],
    encounters: data?.encounters ?? [],
    allergies: data?.allergies ?? [],
    immunizations: data?.immunizations ?? [],
    notes: data?.notes ?? [],
  };
}
