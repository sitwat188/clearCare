/**
 * Ingest Fasten EHI export (NDJSON) into ClearCare DB.
 * Parses FHIR resources and writes to PatientHealth* tables.
 */

import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Transaction client shape for the health models (used to type $transaction callback). */
interface TxHealthClient {
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  patientHealthObservation: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthMedication: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthCondition: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthEncounter: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthAllergy: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthImmunization: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
  patientHealthNote: {
    deleteMany: (args: { where: { connectionId: string } }) => Promise<unknown>;
    createMany: (args: { data: unknown[] }) => Promise<unknown>;
  };
}

/**
 * Key under which a reader (e.g. the Epic MyChart import) attaches a clinical note's plain text to its
 * DocumentReference before ingest. Not FHIR: removed before the resource is stored.
 */
export const NOTE_TEXT_KEY = '__noteText';
/** Line that ClearCare+ adds to every note it sends to Epic (see epic-note.builder). */
const CLEARCARE_REFERENCE_LINE = /^ClearCare\+ reference: .*$/m;
const NOTE_TEXT_MAX_CHARS = 20_000;

type NoteRow = {
  id: string;
  connectionId: string;
  patientId: string;
  fhirId: string | null;
  title: string | null;
  noteType: string | null;
  status: string | null;
  docStatus: string | null;
  author: string | null;
  recordedAt: Date | null;
  text: string | null;
  fromClearCare: boolean;
  rawResource: Prisma.InputJsonValue;
};

type AllergyRow = {
  id: string;
  connectionId: string;
  patientId: string;
  fhirId: string | null;
  code: string | null;
  substance: string | null;
  clinicalStatus: string | null;
  criticality: string | null;
  reaction: string | null;
  recordedAt: Date | null;
  rawResource: Prisma.InputJsonValue;
};

type ImmunizationRow = {
  id: string;
  connectionId: string;
  patientId: string;
  fhirId: string | null;
  code: string | null;
  vaccine: string | null;
  status: string | null;
  occurrenceAt: Date | null;
  doseNumber: string | null;
  rawResource: Prisma.InputJsonValue;
};

/** Counts returned by ingestNdjson (one per stored health data type). */
export interface HealthIngestCounts {
  observations: number;
  medications: number;
  conditions: number;
  encounters: number;
  allergies: number;
  immunizations: number;
  notes: number;
}

interface FhirResource {
  resourceType?: string;
  id?: string;
  code?: { coding?: Array<{ code?: string; display?: string }>; text?: string };
  category?: Array<{
    coding?: Array<{ code?: string; display?: string }>;
    text?: string;
  }>;
  valueQuantity?: { value?: number; unit?: string };
  valueString?: string;
  valueCodeableConcept?: { text?: string };
  effectiveDateTime?: string;
  effectivePeriod?: { start?: string };
  medicationCodeableConcept?: {
    text?: string;
    coding?: Array<{ code?: string; display?: string }>;
  };
  medicationReference?: { display?: string };
  dosageInstruction?: Array<{
    text?: string;
    doseAndRate?: Array<{
      doseQuantity?: { value?: number; unit?: string };
      rateQuantity?: { value?: number; unit?: string };
    }>;
    timing?: {
      repeat?: { frequency?: number; period?: number; periodUnit?: string };
    };
  }>;
  status?: string;
  authoredOn?: string;
  clinicalStatus?: { coding?: Array<{ code?: string }> };
  onsetDateTime?: string;
  type?: Array<{ text?: string; coding?: Array<{ display?: string }> }>;
  period?: { start?: string; end?: string };
  reasonCode?: Array<{
    text?: string;
    coding?: Array<{ display?: string; code?: string }>;
  }>;
  serviceType?: {
    text?: string;
    coding?: Array<{ display?: string; code?: string }>;
  };
  /** Observation components (e.g. systolic/diastolic for blood pressure). */
  component?: Array<{
    code?: { text?: string; coding?: Array<{ code?: string; display?: string }> };
    valueQuantity?: { value?: number; unit?: string };
  }>;
  /** AllergyIntolerance */
  criticality?: string;
  recordedDate?: string;
  reaction?: Array<{
    manifestation?: Array<{ text?: string; coding?: Array<{ display?: string }> }>;
    severity?: string;
  }>;
  /** Immunization */
  vaccineCode?: { text?: string; coding?: Array<{ code?: string; display?: string }> };
  occurrenceDateTime?: string;
  protocolApplied?: Array<{ doseNumberPositiveInt?: number; doseNumberString?: string }>;
  [key: string]: unknown;
}

@Injectable()
export class FastenEhiIngestService {
  private readonly logger = new Logger(FastenEhiIngestService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Ingest NDJSON content for a given connection. Replaces all existing health data for this connection.
   */
  async ingestNdjson(ndjsonText: string, connectionId: string, patientId: string): Promise<HealthIngestCounts> {
    const allergies: AllergyRow[] = [];
    const immunizations: ImmunizationRow[] = [];
    const notes: NoteRow[] = [];
    const observations: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      code: string | null;
      display: string | null;
      category: string | null;
      value: string | null;
      unit: string | null;
      effectiveAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }> = [];
    const medications: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      name: string | null;
      dosage: string | null;
      status: string | null;
      prescribedAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }> = [];
    const conditions: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      code: string | null;
      display: string | null;
      clinicalStatus: string | null;
      onsetAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }> = [];
    const encounters: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      type: string | null;
      reasonText: string | null;
      serviceType: string | null;
      periodStart: Date | null;
      periodEnd: Date | null;
      rawResource: Prisma.InputJsonValue;
    }> = [];

    const lines = ndjsonText.split('\n').filter((line) => line.trim());
    const resourceTypeCounts: Record<string, number> = {};
    for (const line of lines) {
      let resource: FhirResource;
      try {
        resource = JSON.parse(line) as FhirResource;
      } catch {
        continue;
      }
      const rt = resource.resourceType ?? 'unknown';
      resourceTypeCounts[rt] = (resourceTypeCounts[rt] ?? 0) + 1;
      if (rt === 'Observation') this.pushObservation(resource, connectionId, patientId, observations);
      else if (rt === 'MedicationRequest' || rt === 'MedicationStatement') {
        this.pushMedication(resource, connectionId, patientId, medications);
      } else if (rt === 'Condition') this.pushCondition(resource, connectionId, patientId, conditions);
      else if (rt === 'Encounter') this.pushEncounter(resource, connectionId, patientId, encounters);
      else if (rt === 'AllergyIntolerance') this.pushAllergy(resource, connectionId, patientId, allergies);
      else if (rt === 'Immunization') this.pushImmunization(resource, connectionId, patientId, immunizations);
      else if (rt === 'DocumentReference') this.pushNote(resource, connectionId, patientId, notes);
    }

    const BATCH = 80;
    const timeoutMs = 30_000;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          const db = tx as unknown as TxHealthClient;
          // Serialize concurrent ingests for the same connection (e.g. webhook + manual sync, two tabs):
          // without this lock, both transactions can delete before either inserts and rows get duplicated.
          await db.$queryRaw`SELECT 1 FROM "patient_health_connections" WHERE "id" = ${connectionId} FOR UPDATE`;
          await db.patientHealthObservation.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthMedication.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthCondition.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthEncounter.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthAllergy.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthImmunization.deleteMany({
            where: { connectionId },
          });
          await db.patientHealthNote.deleteMany({
            where: { connectionId },
          });

          for (let i = 0; i < observations.length; i += BATCH) {
            await db.patientHealthObservation.createMany({
              data: observations.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < medications.length; i += BATCH) {
            await db.patientHealthMedication.createMany({
              data: medications.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < conditions.length; i += BATCH) {
            await db.patientHealthCondition.createMany({
              data: conditions.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < encounters.length; i += BATCH) {
            await db.patientHealthEncounter.createMany({
              data: encounters.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < allergies.length; i += BATCH) {
            await db.patientHealthAllergy.createMany({
              data: allergies.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < immunizations.length; i += BATCH) {
            await db.patientHealthImmunization.createMany({
              data: immunizations.slice(i, i + BATCH),
            });
          }
          for (let i = 0; i < notes.length; i += BATCH) {
            await db.patientHealthNote.createMany({
              data: notes.slice(i, i + BATCH),
            });
          }
        },
        { timeout: timeoutMs },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('reason_text') ||
        msg.includes('service_type') ||
        msg.includes('column') ||
        msg.includes('does not exist')
      ) {
        this.logger.error(`EHI ingest failed (missing DB columns?). Run: npx prisma migrate deploy. Original: ${msg}`);
      }
      throw err;
    }

    return {
      observations: observations.length,
      medications: medications.length,
      conditions: conditions.length,
      encounters: encounters.length,
      allergies: allergies.length,
      immunizations: immunizations.length,
      notes: notes.length,
    };
  }

  private newId(): string {
    return randomUUID();
  }

  private parseDate(s: string | undefined): Date | null {
    if (!s) return null;
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  private pushObservation(
    r: FhirResource,
    connectionId: string,
    patientId: string,
    out: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      code: string | null;
      display: string | null;
      category: string | null;
      value: string | null;
      unit: string | null;
      effectiveAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }>,
  ): void {
    const code = r.code?.coding?.[0]?.code ?? r.code?.text ?? null;
    const display = r.code?.coding?.[0]?.display ?? r.code?.text ?? null;
    const cat = r.category?.[0];
    const category = cat?.coding?.[0]?.code ?? cat?.coding?.[0]?.display ?? cat?.text ?? null;
    let value: string | null = null;
    let unit: string | null = null;
    if (r.valueQuantity != null) {
      const v = r.valueQuantity.value;
      const u = r.valueQuantity.unit ?? '';
      unit = u || null;
      value = v != null ? `${v} ${u}`.trim() : null;
    } else if (typeof r.valueString === 'string') value = r.valueString;
    else if (r.valueCodeableConcept?.text) value = r.valueCodeableConcept.text;
    else if (r.component?.length) {
      // Multi-part observations with no top-level value (e.g. blood pressure: systolic/diastolic) → "128/81 mm[Hg]".
      const parts = r.component.map((c) => c.valueQuantity).filter((q) => q?.value != null);
      if (parts.length) {
        const units = new Set(parts.map((q) => q!.unit ?? ''));
        const sharedUnit = units.size === 1 ? [...units][0] : '';
        value = sharedUnit
          ? `${parts.map((q) => q!.value).join('/')} ${sharedUnit}`
          : parts.map((q) => `${q!.value} ${q!.unit ?? ''}`.trim()).join(' / ');
        unit = sharedUnit || null;
      }
    }
    const effectiveAt = this.parseDate(r.effectiveDateTime ?? r.effectivePeriod?.start);
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      code,
      display,
      category,
      value,
      unit,
      effectiveAt,
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  private pushMedication(
    r: FhirResource,
    connectionId: string,
    patientId: string,
    out: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      name: string | null;
      dosage: string | null;
      status: string | null;
      prescribedAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }>,
  ): void {
    const mc = r.medicationCodeableConcept;
    const ref = r.medicationReference;
    const name = mc?.text ?? mc?.coding?.[0]?.display ?? ref?.display ?? null;
    const status = r.status ?? null;
    const prescribedAt = this.parseDate(r.authoredOn ?? r.effectiveDateTime);
    let dosage: string | null = null;
    const di = r.dosageInstruction?.[0];
    if (di?.text) {
      dosage = di.text;
    } else if (di?.doseAndRate?.[0]) {
      const d = di.doseAndRate[0];
      const doseQ = d.doseQuantity;
      const parts: string[] = [];
      if (doseQ?.value != null) parts.push(`${doseQ.value} ${doseQ.unit ?? ''}`.trim());
      if (d.rateQuantity?.value != null) parts.push(`${d.rateQuantity.value} ${d.rateQuantity.unit ?? ''}/day`.trim());
      if (parts.length) dosage = parts.join(', ');
    }
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      name,
      dosage,
      status,
      prescribedAt,
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  private pushCondition(
    r: FhirResource,
    connectionId: string,
    patientId: string,
    out: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      code: string | null;
      display: string | null;
      clinicalStatus: string | null;
      onsetAt: Date | null;
      rawResource: Prisma.InputJsonValue;
    }>,
  ): void {
    const display = r.code?.text ?? r.code?.coding?.[0]?.display ?? null;
    const code = r.code?.coding?.[0]?.code ?? null;
    const clinicalStatus = r.clinicalStatus?.coding?.[0]?.code ?? null;
    const onsetAt = this.parseDate(r.onsetDateTime);
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      code,
      display,
      clinicalStatus,
      onsetAt,
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  private pushEncounter(
    r: FhirResource,
    connectionId: string,
    patientId: string,
    out: Array<{
      id: string;
      connectionId: string;
      patientId: string;
      fhirId: string | null;
      type: string | null;
      reasonText: string | null;
      serviceType: string | null;
      periodStart: Date | null;
      periodEnd: Date | null;
      rawResource: Prisma.InputJsonValue;
    }>,
  ): void {
    const type = r.type?.[0]?.text ?? r.type?.[0]?.coding?.[0]?.display ?? null;
    const reason = r.reasonCode?.[0];
    const reasonText = reason?.text ?? reason?.coding?.[0]?.display ?? null;
    const st = r.serviceType;
    const serviceType = st?.text ?? st?.coding?.[0]?.display ?? null;
    const periodStart = this.parseDate(r.period?.start);
    const periodEnd = this.parseDate(r.period?.end);
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      type,
      reasonText,
      serviceType,
      periodStart,
      periodEnd,
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  private pushAllergy(r: FhirResource, connectionId: string, patientId: string, out: AllergyRow[]): void {
    const substance = r.code?.text ?? r.code?.coding?.[0]?.display ?? null;
    const code = r.code?.coding?.[0]?.code ?? null;
    const clinicalStatus = r.clinicalStatus?.coding?.[0]?.code ?? null;
    const firstReaction = r.reaction?.[0];
    const manifestation =
      firstReaction?.manifestation?.[0]?.text ?? firstReaction?.manifestation?.[0]?.coding?.[0]?.display ?? null;
    const reaction = manifestation
      ? firstReaction?.severity
        ? `${manifestation} (${firstReaction.severity})`
        : manifestation
      : null;
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      code,
      substance,
      clinicalStatus,
      criticality: r.criticality ?? null,
      reaction,
      recordedAt: this.parseDate(r.recordedDate ?? r.onsetDateTime),
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  private pushImmunization(r: FhirResource, connectionId: string, patientId: string, out: ImmunizationRow[]): void {
    const vaccine = r.vaccineCode?.text ?? r.vaccineCode?.coding?.[0]?.display ?? null;
    const code = r.vaccineCode?.coding?.[0]?.code ?? null;
    const dose = r.protocolApplied?.[0];
    const doseNumber =
      dose?.doseNumberPositiveInt != null ? String(dose.doseNumberPositiveInt) : (dose?.doseNumberString ?? null);
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      code,
      vaccine,
      status: r.status ?? null,
      occurrenceAt: this.parseDate(r.occurrenceDateTime),
      doseNumber,
      rawResource: r as unknown as Prisma.InputJsonValue,
    });
  }

  /**
   * Clinical note (DocumentReference). Text comes from NOTE_TEXT_KEY (attached by the reader) or, failing
   * that, an inline text/plain attachment. Other formats (HTML, RTF, PDF) are stored without text.
   */
  private pushNote(r: FhirResource, connectionId: string, patientId: string, out: NoteRow[]): void {
    const { [NOTE_TEXT_KEY]: attachedText, ...resource } = r;
    let text = typeof attachedText === 'string' ? attachedText : null;
    if (!text) {
      const attachment = (resource.content as Array<{ attachment?: { contentType?: string; data?: string } }>)?.[0]
        ?.attachment;
      if (attachment?.data && (attachment.contentType ?? '').toLowerCase().startsWith('text/plain')) {
        text = Buffer.from(attachment.data, 'base64').toString('utf8');
      }
    }
    const fromClearCare = !!text && CLEARCARE_REFERENCE_LINE.test(text);
    if (text) {
      // The reference line is for matching only; don't show it to people.
      text = text.replace(CLEARCARE_REFERENCE_LINE, '').trim().slice(0, NOTE_TEXT_MAX_CHARS) || null;
    }
    const typeConcept = resource.type as unknown as { text?: string; coding?: Array<{ display?: string }> } | undefined;
    const noteType = typeConcept?.text ?? typeConcept?.coding?.[0]?.display ?? null;
    const description = typeof resource.description === 'string' ? resource.description : null;
    const author = (resource.author as Array<{ display?: string }> | undefined)?.[0]?.display ?? null;
    const context = resource.context as { period?: { start?: string } } | undefined;
    out.push({
      id: this.newId(),
      connectionId,
      patientId,
      fhirId: r.id ?? null,
      title: description ?? noteType,
      noteType,
      status: r.status ?? null,
      docStatus: typeof resource.docStatus === 'string' ? resource.docStatus : null,
      author,
      recordedAt: this.parseDate((resource.date as string | undefined) ?? context?.period?.start),
      text,
      fromClearCare,
      rawResource: resource as unknown as Prisma.InputJsonValue,
    });
  }
}
