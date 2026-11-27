/**
 * Patient-initiated import of their own records from Medplum into ClearCare+.
 *
 * The backend's Medplum client (client credentials) finds the Medplum Patient linked to this ClearCare user by
 * identifier (written by our admin → Medplum sync), reads that patient's records, runs safety checks, and only
 * then ingests them through the shared FHIR ingest (replace-all per connection). A failed or refused import never
 * removes previously imported data.
 */
import {
  BadGatewayException,
  ConflictException,
  GatewayTimeoutException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { HealthConnectionsService, MEDPLUM_SOURCE } from '../fasten/health-connections.service';
import { FastenEhiIngestService, HealthIngestCounts } from '../fasten/fasten-ehi-ingest.service';
import { MedplumFetchError, MedplumFhirResource, MedplumService } from './medplum.service';

/** Overall budget for reading from Medplum; leaves room for ingest within the client's 150s timeout. */
const FETCH_DEADLINE_MS = 75_000;
/** Placeholder birth date given to admin-created patients; not a real date, so never compared. */
const PLACEHOLDER_BIRTH_DATE = '1900-01-01';
/** Fixed, PHI-free text stored on the connection and shown to patients/providers. */
const IMPORT_FAILED_MESSAGE = 'Medplum import failed. Import from Medplum again to retry.';
const SOURCE_NAME = 'Medplum';

/** Resource types whose patient link is in `subject`; the others use `patient`. */
const SUBJECT_TYPES = new Set(['Observation', 'Condition', 'MedicationRequest', 'MedicationStatement', 'Encounter']);
const PATIENT_TYPES = new Set(['AllergyIntolerance', 'Immunization']);

export interface MedplumImportResult {
  connection: {
    id: string;
    orgConnectionId: string;
    source: string;
    sourceName?: string;
    lastSyncedAt?: string;
  };
  counts: HealthIngestCounts;
  /** Data types the Medplum client is not allowed to read. */
  unavailable: string[];
  /** Data types where only the first pages were imported. */
  partial: string[];
}

@Injectable()
export class MedplumImportService {
  private readonly logger = new Logger(MedplumImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly encryption: EncryptionService,
    private readonly healthConnections: HealthConnectionsService,
    private readonly ingest: FastenEhiIngestService,
    private readonly medplum: MedplumService,
  ) {}

  async importForCurrentUser(userId: string, role: string): Promise<MedplumImportResult> {
    // 1. Patients only; resolves this user's patient record.
    const patient = await this.healthConnections.getPatientForCurrentUser(userId, role);

    // 2. Medplum must be configured and connected.
    try {
      await this.medplum.ensureConnected();
    } catch {
      // Connection failure is already logged by MedplumService.
    }
    const baseUrl = this.config.get<string>('MEDPLUM_BASE_URL')?.trim();
    if (!this.medplum.isConnected() || !baseUrl) {
      throw new ServiceUnavailableException('Medplum is not configured.');
    }

    const signal = AbortSignal.timeout(FETCH_DEADLINE_MS);
    let orgConnectionId: string | null = null;
    try {
      // 3. Find the linked Medplum Patient by ClearCare user id; refuse when missing or ambiguous.
      const matches = await this.medplum.findPatientsByClearCareUserId(userId, signal);
      if (matches.length === 0) {
        throw new NotFoundException(
          'No Medplum record is linked to your account yet. Ask your care team to add you in Medplum.',
        );
      }
      if (matches.length > 1) {
        throw new ConflictException(
          'More than one Medplum record is linked to your account. Ask your care team to fix it. Nothing was imported.',
        );
      }
      const medplumPatientId = matches[0].id;
      if (!medplumPatientId) {
        throw new BadGatewayException('Medplum returned an invalid patient record. Nothing was imported.');
      }
      orgConnectionId = this.connectionKey(baseUrl, medplumPatientId);

      // 4. Fetch everything before touching stored data.
      const records = await this.medplum.fetchPatientRecords(medplumPatientId, signal);

      // 5. Safety checks before any write.
      if (this.isInactiveOrMerged(records.patient)) {
        throw new ConflictException(
          'Your Medplum record is inactive or was merged into another record. Ask your care team to fix it. Nothing was imported.',
        );
      }
      if (!this.birthDatesCompatible(patient.dateOfBirth, records.patient)) {
        throw new ConflictException(
          "The Medplum record doesn't match your profile (date of birth). Nothing was imported.",
        );
      }
      const resources = this.ownResourcesOnly(records.resources, medplumPatientId);
      this.fillMedicationNames(resources);

      // 6. Create or update the connection (opaque key; raw Medplum id kept server-side only).
      const connection = await this.upsertConnection(patient.id, orgConnectionId, medplumPatientId, baseUrl);

      // 7. Ingest (replace-all for this connection, serialized per connection) and record success.
      let counts: HealthIngestCounts;
      try {
        const ndjson = [records.patient, ...resources].map((r) => JSON.stringify(r)).join('\n');
        counts = await this.ingest.ingestNdjson(ndjson, connection.id, patient.id);
        const updated = await this.prisma.patientHealthConnection.update({
          where: { id: connection.id },
          data: { lastSyncedAt: new Date(), lastExportFailureReason: null },
        });
        this.logger.log(
          `Medplum import ok: connection=${connection.id} counts=${JSON.stringify(counts)} ` +
            `unavailable=[${records.unavailable.join(', ')}] partial=[${records.partial.join(', ')}]`,
        );
        return {
          connection: {
            id: updated.id,
            orgConnectionId: updated.orgConnectionId,
            source: updated.source,
            sourceName: updated.sourceName ?? undefined,
            lastSyncedAt: updated.lastSyncedAt?.toISOString(),
          },
          counts,
          unavailable: records.unavailable,
          partial: records.partial,
        };
      } catch (err) {
        if (this.isConnectionGone(err)) {
          throw new ConflictException('The Medplum connection was removed during the import. Nothing was saved.');
        }
        this.logger.error(
          `Medplum ingest failed for connection=${connection.id}: ${err instanceof Error ? err.message : 'error'}`,
        );
        await this.markFailed(patient.id, orgConnectionId);
        throw new InternalServerErrorException('Your Medplum records could not be saved. Please try again.');
      }
    } catch (err) {
      if (err instanceof MedplumFetchError) {
        if (orgConnectionId) await this.markFailed(patient.id, orgConnectionId);
        if (err.timedOut) {
          throw new GatewayTimeoutException(`${err.message} Your existing records were not changed.`);
        }
        throw new BadGatewayException(`${err.message} Your existing records were not changed.`);
      }
      throw err;
    }
  }

  /** Deterministic but opaque connection key: the Medplum patient id never appears in URLs or responses. */
  private connectionKey(baseUrl: string, medplumPatientId: string): string {
    const host = new URL(baseUrl).host.toLowerCase();
    return `medplum:${createHash('sha256').update(`${host}:${medplumPatientId}`).digest('hex').slice(0, 32)}`;
  }

  private async upsertConnection(
    patientId: string,
    orgConnectionId: string,
    externalPatientId: string,
    fhirBaseUrl: string,
  ) {
    const args = {
      where: { patientId_orgConnectionId: { patientId, orgConnectionId } },
      create: {
        patientId,
        orgConnectionId,
        source: MEDPLUM_SOURCE,
        externalPatientId,
        fhirBaseUrl,
        sourceName: SOURCE_NAME,
      },
      update: { source: MEDPLUM_SOURCE, externalPatientId, fhirBaseUrl, sourceName: SOURCE_NAME },
    };
    try {
      return await this.prisma.patientHealthConnection.upsert(args);
    } catch (err) {
      // Two first-time imports racing: the loser hits the unique constraint; the row now exists, so retry once.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.prisma.patientHealthConnection.upsert(args);
      }
      throw err;
    }
  }

  private async markFailed(patientId: string, orgConnectionId: string): Promise<void> {
    await this.prisma.patientHealthConnection.updateMany({
      where: { patientId, orgConnectionId, source: MEDPLUM_SOURCE },
      data: { lastExportFailureReason: IMPORT_FAILED_MESSAGE },
    });
  }

  /** The row was deleted mid-import (P2025 on update, or P2003 FK failure on insert). */
  private isConnectionGone(err: unknown): boolean {
    return err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2025' || err.code === 'P2003');
  }

  private isInactiveOrMerged(patient: MedplumFhirResource): boolean {
    if (patient.active === false) return true;
    const links = (patient.link as Array<{ type?: string }> | undefined) ?? [];
    return links.some((l) => l.type === 'replaced-by');
  }

  /**
   * Birth dates are compared only when both sides have a real date. Admin-created ClearCare patients carry the
   * 1900-01-01 placeholder, and the Medplum sync writes no birth date, so either side may legitimately be missing.
   */
  private birthDatesCompatible(encryptedProfileDob: string, medplumPatient: MedplumFhirResource): boolean {
    const profileDob = this.normalizeDate(this.encryption.decrypt(encryptedProfileDob));
    const medplumDob = this.normalizeDate(typeof medplumPatient.birthDate === 'string' ? medplumPatient.birthDate : '');
    if (!profileDob || !medplumDob) return true;
    if (profileDob === PLACEHOLDER_BIRTH_DATE || medplumDob === PLACEHOLDER_BIRTH_DATE) return true;
    return profileDob === medplumDob;
  }

  private normalizeDate(value: string): string {
    const v = value.trim();
    if (!v) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
    const d = new Date(v);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }

  /**
   * Second line of defence against cross-patient data: keep only clinical resources that reference this patient.
   * Medication resources (pulled in by _include) carry no patient link and are kept for name resolution only.
   */
  private ownResourcesOnly(resources: MedplumFhirResource[], medplumPatientId: string): MedplumFhirResource[] {
    const expected = `Patient/${medplumPatientId}`;
    let dropped = 0;
    const kept = resources.filter((r) => {
      const type = r.resourceType ?? '';
      if (type === 'Medication') return true;
      const field = SUBJECT_TYPES.has(type) ? 'subject' : PATIENT_TYPES.has(type) ? 'patient' : null;
      const ref = field ? (r[field] as { reference?: string } | undefined)?.reference : undefined;
      const ok = !!ref && this.sameReference(ref, expected);
      if (!ok) dropped++;
      return ok;
    });
    if (dropped) this.logger.warn(`Medplum import: dropped ${dropped} resource(s) not linked to the patient`);
    return kept;
  }

  /** Accepts "Patient/<id>" or an absolute URL ending in it (optionally with a /_history/<v> suffix). */
  private sameReference(ref: string, expected: string): boolean {
    const r = ref.replace(/\/_history\/[^/]+$/, '');
    return r === expected || r.endsWith(`/${expected}`);
  }

  /**
   * MedicationRequests in Medplum usually point at a Medication resource. The ingest only reads
   * medicationReference.display, so fill it from the _include'd Medication when it is missing.
   */
  private fillMedicationNames(resources: MedplumFhirResource[]): void {
    const names = new Map<string, string>();
    for (const r of resources) {
      if (r.resourceType !== 'Medication' || !r.id) continue;
      const code = r.code as { text?: string; coding?: Array<{ display?: string }> } | undefined;
      const name = code?.text ?? code?.coding?.find((c) => c.display)?.display;
      if (name) names.set(`Medication/${r.id}`, name);
    }
    if (!names.size) return;
    for (const r of resources) {
      if (r.resourceType !== 'MedicationRequest' && r.resourceType !== 'MedicationStatement') continue;
      const ref = r.medicationReference as { reference?: string; display?: string } | undefined;
      if (!ref?.reference || ref.display) continue;
      const key = ref.reference.replace(/\/_history\/[^/]+$/, '').replace(/^.*\/(Medication\/[^/]+)$/, '$1');
      const name = names.get(key);
      if (name) r.medicationReference = { ...ref, display: name };
    }
  }
}
