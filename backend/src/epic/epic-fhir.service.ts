/**
 * Reads a patient's records from an Epic FHIR R4 server with a patient-scoped access token.
 * Follows search paging only within the FHIR server's origin (the bearer token is never sent elsewhere),
 * and separates failures that must abort the sync from data types the app is simply not authorized for.
 */
import { Injectable, Logger } from '@nestjs/common';
import { NOTE_TEXT_KEY } from '../fasten/fasten-ehi-ingest.service';
import { EpicApiError, EpicFhirClient, EpicSignInRequiredError } from './epic-fhir-client';

const PAGE_CAP = 50;
/** Note text is read for the most recent notes only (one Binary request each). */
const NOTE_TEXT_LIMIT = 25;
const NOTE_TEXT_DEADLINE_MS = 20_000; // keeps the whole sign-in under the 120s frontend timeout
const NOTE_TEXT_MAX_CHARS = 20_000;
const REQUEST_TIMEOUT_MS = 20_000;
const OVERALL_DEADLINE_MS = 90_000;
const CONCURRENCY = 4;

export interface FhirResourceLike {
  resourceType?: string;
  id?: string;
  [key: string]: unknown;
}

/** Aborts the whole sync: the existing imported data must be kept. */
export class EpicFetchError extends Error {}

interface QuerySpec {
  key: string;
  /** Shown to the patient when the type is unavailable or partial. */
  label: string;
  path: string;
  /** Core types abort the sync on 401/5xx/network errors; optional types are skipped on 400/403/404. */
  optional: boolean;
}

export interface EpicPatientRecords {
  /** Deduplicated FHIR resources (Patient first). */
  resources: FhirResourceLike[];
  /** The Patient resource of the signed-in patient, when it could be read. */
  patient: FhirResourceLike | null;
  /** Labels of data types the app is not authorized to read (Epic API not enabled). */
  unavailable: string[];
  /** Labels of data types Epic returned only partially ("sub-resource not authorized"). */
  partial: string[];
}

@Injectable()
export class EpicFhirService {
  private readonly logger = new Logger(EpicFhirService.name);
  private readonly client = new EpicFhirClient();

  async fetchPatientRecords(fhirBaseUrl: string, accessToken: string, patientId: string): Promise<EpicPatientRecords> {
    const id = encodeURIComponent(patientId);
    const specs: QuerySpec[] = [
      { key: 'patient', label: 'Patient details', path: `Patient/${id}`, optional: false },
      { key: 'labs', label: 'Labs', path: `Observation?patient=${id}&category=laboratory`, optional: false },
      { key: 'vitals', label: 'Vitals', path: `Observation?patient=${id}&category=vital-signs`, optional: false },
      { key: 'conditions', label: 'Conditions', path: `Condition?patient=${id}`, optional: false },
      { key: 'medications', label: 'Medications', path: `MedicationRequest?patient=${id}`, optional: false },
      { key: 'encounters', label: 'Visits', path: `Encounter?patient=${id}`, optional: false },
      { key: 'allergies', label: 'Allergies', path: `AllergyIntolerance?patient=${id}`, optional: true },
      { key: 'immunizations', label: 'Immunizations', path: `Immunization?patient=${id}`, optional: true },
      {
        key: 'notes',
        label: 'Clinical notes',
        path: `DocumentReference?patient=${id}&category=clinical-note`,
        optional: true,
      },
    ];

    const deadline = AbortSignal.timeout(OVERALL_DEADLINE_MS);
    const results = await this.runWithConcurrency(specs, CONCURRENCY, (spec) =>
      this.runQuery(fhirBaseUrl, accessToken, spec, deadline),
    );

    const seen = new Set<string>();
    const resources: FhirResourceLike[] = [];
    const unavailable: string[] = [];
    const partial: string[] = [];
    let patient: FhirResourceLike | null = null;
    results.forEach((result, i) => {
      const spec = specs[i];
      if (result.status === 'unavailable') {
        unavailable.push(spec.label);
        return;
      }
      if (result.partial) partial.push(spec.label);
      for (const r of result.resources) {
        const key = `${r.resourceType}/${r.id}`;
        if (r.id && seen.has(key)) continue;
        if (r.id) seen.add(key);
        if (spec.key === 'patient' && r.resourceType === 'Patient') patient = r;
        resources.push(r);
      }
    });
    await this.attachNoteTexts(fhirBaseUrl, accessToken, resources);
    return { resources, patient, unavailable, partial };
  }

  /**
   * Reads the text of the most recent clinical notes (Binary, same origin only) and attaches it to each
   * DocumentReference under NOTE_TEXT_KEY for the ingest. Best effort: a note whose text can't be read is
   * still imported without text, and never fails the sync.
   */
  private async attachNoteTexts(fhirBaseUrl: string, accessToken: string, resources: FhirResourceLike[]) {
    const dateOf = (r: FhirResourceLike) => (typeof r.date === 'string' ? r.date : '');
    const notes = resources
      .filter((r) => r.resourceType === 'DocumentReference')
      .sort((a, b) => dateOf(b).localeCompare(dateOf(a)))
      .slice(0, NOTE_TEXT_LIMIT);
    if (notes.length === 0) return;
    const deadline = AbortSignal.timeout(NOTE_TEXT_DEADLINE_MS);
    let failed = 0;
    const reasons = new Set<string>();
    await this.runWithConcurrency(notes, CONCURRENCY, async (note) => {
      try {
        const { text, contentType } = await this.client.getNoteText(fhirBaseUrl, accessToken, note, deadline);
        if (text) note[NOTE_TEXT_KEY] = text.slice(0, NOTE_TEXT_MAX_CHARS);
        else reasons.add(`unsupported format ${contentType ?? 'none'}`);
      } catch (err) {
        failed++;
        // Status / error kind only: never note text, ids or tokens.
        reasons.add(
          err instanceof EpicSignInRequiredError
            ? 'HTTP 401'
            : err instanceof EpicApiError
              ? `${err.kind}${err.httpStatus ? ` HTTP ${err.httpStatus}` : ''}`
              : err instanceof Error
                ? err.name
                : 'error',
        );
      }
    });
    if (reasons.size) {
      this.logger.warn(`Epic notes: text unavailable for ${failed} of ${notes.length} (${[...reasons].join(', ')})`);
    }
  }

  private async runQuery(
    fhirBaseUrl: string,
    accessToken: string,
    spec: QuerySpec,
    deadline: AbortSignal,
  ): Promise<{ status: 'ok' | 'unavailable'; resources: FhirResourceLike[]; partial: boolean }> {
    const origin = new URL(fhirBaseUrl).origin;
    const resources: FhirResourceLike[] = [];
    let partial = false;
    let next: string | undefined = `${fhirBaseUrl}/${spec.path}`;

    for (let page = 0; next && page < PAGE_CAP; page++) {
      let res: Response;
      try {
        res = await fetch(next, {
          headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/fhir+json' },
          signal: this.anySignal([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
      } catch (err) {
        this.logger.warn(`Epic ${spec.key} request failed: ${err instanceof Error ? err.name : 'error'}`);
        throw new EpicFetchError(`Could not read ${spec.label} from MyChart.`);
      }

      if (!res.ok) {
        const unavailableStatuses = spec.optional ? [400, 403, 404] : [403];
        if (unavailableStatuses.includes(res.status)) {
          this.logger.log(`Epic ${spec.key}: HTTP ${res.status}, treated as unavailable`);
          return { status: 'unavailable', resources: [], partial: false };
        }
        this.logger.warn(`Epic ${spec.key}: HTTP ${res.status}`);
        throw new EpicFetchError(`MyChart returned an error while reading ${spec.label}.`);
      }

      const body = (await res.json()) as {
        resourceType?: string;
        entry?: Array<{ resource?: FhirResourceLike }>;
        link?: Array<{ relation?: string; url?: string }>;
      };
      if (body.resourceType !== 'Bundle') {
        // A direct read (e.g. Patient/{id}) returns a single resource: nothing to page.
        resources.push(body as FhirResourceLike);
        next = undefined;
        break;
      }
      for (const entry of body.entry ?? []) {
        const r = entry.resource;
        if (!r) continue;
        if (r.resourceType === 'OperationOutcome') {
          const issues = (r.issue as Array<{ details?: { text?: string }; diagnostics?: string }> | undefined) ?? [];
          if (issues.some((i) => /not authorized/i.test(`${i.details?.text ?? ''} ${i.diagnostics ?? ''}`))) {
            partial = true;
          }
          continue;
        }
        resources.push(r);
      }

      const nextUrl = body.link?.find((l) => l.relation === 'next')?.url;
      next = undefined;
      if (nextUrl) {
        try {
          // Only follow paging links on the FHIR server itself; never send the token to another origin.
          if (new URL(nextUrl).origin === origin) next = nextUrl;
          else this.logger.warn(`Epic ${spec.key}: ignored paging link to a different origin`);
        } catch {
          this.logger.warn(`Epic ${spec.key}: ignored invalid paging link`);
        }
      }
    }
    if (next) this.logger.warn(`Epic ${spec.key}: stopped after ${PAGE_CAP} pages`);
    return { status: 'ok', resources, partial };
  }

  /** Runs tasks with a concurrency limit, preserving input order in the result. Rejects on first failure. */
  private async runWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let index = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (index < items.length) {
        const i = index++;
        results[i] = await task(items[i]);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** AbortSignal.any with a fallback for runtimes that lack it. */
  private anySignal(signals: AbortSignal[]): AbortSignal {
    const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
    if (anyFn) return anyFn(signals);
    const controller = new AbortController();
    for (const s of signals) {
      if (s.aborted) {
        controller.abort(s.reason);
        break;
      }
      s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
    }
    return controller.signal;
  }
}
