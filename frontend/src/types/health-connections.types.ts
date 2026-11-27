/**
 * Health connections (Fasten Connect) types
 */

/** Reason set when Fasten is not configured; treat as "export not available", not a user-facing failure. */
export const EXPORT_REASON_FASTEN_NOT_CONFIGURED = 'Fasten not configured';

export function isUserFacingExportFailure(reason: string | undefined): reason is string {
  return Boolean(reason && reason !== EXPORT_REASON_FASTEN_NOT_CONFIGURED);
}

/**
 * Where a connection's data comes from. Epic connections refresh by signing in to MyChart again;
 * Medplum connections refresh by importing from Medplum again.
 */
export type HealthConnectionSource = 'fasten' | 'epic' | 'medplum';

export interface HealthConnection {
  id: string;
  orgConnectionId: string;
  source?: HealthConnectionSource;
  sourceName?: string;
  connectedAt: string;
  lastSyncedAt?: string;
  lastExportTaskId?: string;
  lastExportFailureReason?: string;
}

export interface HealthObservation {
  id: string;
  connectionId: string;
  sourceName?: string;
  code?: string;
  display?: string;
  category?: string; // e.g. laboratory, vital-signs
  value?: string;
  unit?: string;
  effectiveAt?: string;
}

export interface HealthMedication {
  id: string;
  connectionId: string;
  sourceName?: string;
  name?: string;
  dosage?: string; // e.g. "10 mg once daily"
  status?: string;
  prescribedAt?: string;
}

export interface HealthCondition {
  id: string;
  connectionId: string;
  sourceName?: string;
  code?: string;
  display?: string;
  clinicalStatus?: string;
  onsetAt?: string;
}

export interface HealthEncounter {
  id: string;
  connectionId: string;
  sourceName?: string;
  type?: string;
  reasonText?: string; // e.g. "Annual physical"
  serviceType?: string;
  periodStart?: string;
  periodEnd?: string;
}

export interface HealthAllergy {
  id: string;
  connectionId: string;
  sourceName?: string;
  code?: string;
  substance?: string;
  clinicalStatus?: string;
  criticality?: string; // low | high | unable-to-assess
  reaction?: string; // e.g. "Hives (moderate)"
  recordedAt?: string;
}

export interface HealthImmunization {
  id: string;
  connectionId: string;
  sourceName?: string;
  code?: string; // CVX
  vaccine?: string;
  status?: string;
  occurrenceAt?: string;
  doseNumber?: string;
}

/** Clinical note (FHIR DocumentReference), e.g. a care instruction the care team sent to Epic. */
export interface HealthNote {
  id: string;
  connectionId: string;
  sourceName?: string;
  title?: string;
  noteType?: string;
  status?: string;
  docStatus?: string;
  author?: string;
  recordedAt?: string;
  /** Plain text; absent when the note's format can't be shown here. */
  text?: string;
  /** Sent to Epic from ClearCare+. */
  fromClearCare: boolean;
}

export interface PatientHealthData {
  observations: HealthObservation[];
  medications: HealthMedication[];
  conditions: HealthCondition[];
  encounters: HealthEncounter[];
  allergies: HealthAllergy[];
  immunizations: HealthImmunization[];
  notes: HealthNote[];
}

/** Result of completing Epic MyChart sign-in (POST /patients/me/epic/callback). */
export interface EpicConnectResult {
  connection: Pick<HealthConnection, 'id' | 'orgConnectionId' | 'source' | 'sourceName' | 'lastSyncedAt'>;
  counts: {
    observations: number;
    medications: number;
    conditions: number;
    encounters: number;
    allergies: number;
    immunizations: number;
    notes: number;
  };
  /** Data types the Epic app is not authorized to read. */
  unavailable: string[];
  /** Data types Epic shared only partially. */
  partial: string[];
  /** MyChart name/date of birth didn't match the profile (import allowed only in sandbox/dev). */
  identityMismatch: boolean;
}

/** Result of importing the patient's records from Medplum (POST /patients/me/medplum/import). */
export type MedplumImportResult = Omit<EpicConnectResult, 'identityMismatch'>;

/** Response from adding a connection; may include EHI export request result. */
export interface AddConnectionResponse extends HealthConnection {
  ehiExport?: { taskId: string; status: string };
}

export interface FastenConnectionStatus {
  org_connection_id: string;
  org_id: string;
  catalog_brand_id?: string;
  catalog_portal_id?: string;
  catalog_endpoint_id?: string;
  platform_type?: string;
  api_mode?: string;
  status: 'authorized' | 'rejected' | 'refreshing';
  scope?: string;
  consent_expires_at?: string;
}

export interface FastenEhiExportResponse {
  task_id: string;
  status: 'pending' | 'success' | 'failed';
}
