/**
 * Medplum FHIR service
 * Connects to Medplum with client credentials and exposes FHIR operations.
 */

import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MedplumClient, OperationOutcomeError, getStatus } from '@medplum/core';

/** Page size and page cap per resource type for patient imports (bounded: ingest runs in one transaction). */
const IMPORT_PAGE_SIZE = '1000';
const IMPORT_PAGE_CAP = 5;
const IMPORT_CONCURRENCY = 4;

export interface MedplumFhirResource {
  resourceType?: string;
  id?: string;
  [key: string]: unknown;
}

/**
 * Aborts a patient import: the existing imported data must be kept.
 * The message is fixed, PHI-free text safe to show to the patient (never the server's diagnostics).
 */
export class MedplumFetchError extends Error {
  constructor(
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = 'MedplumFetchError';
  }
}

export interface MedplumPatientRecords {
  /** The Medplum Patient resource. */
  patient: MedplumFhirResource;
  /** Deduplicated clinical resources (includes any Medication resources pulled in via _include). */
  resources: MedplumFhirResource[];
  /** Labels of optional data types the Medplum client is not allowed to read. */
  unavailable: string[];
  /** Labels of data types that hit the page cap (only the first pages were imported). */
  partial: string[];
}

interface ImportQuerySpec {
  resourceType: string;
  /** Shown to the patient when the type is unavailable or partial. */
  label: string;
  /** Core types abort the import on any error; optional types are skipped on 403/404. */
  optional: boolean;
  extraQuery?: Record<string, string>;
}

const IMPORT_QUERY_SPECS: ImportQuerySpec[] = [
  { resourceType: 'Observation', label: 'Labs and vitals', optional: false },
  { resourceType: 'Condition', label: 'Conditions', optional: false },
  {
    resourceType: 'MedicationRequest',
    label: 'Medications',
    optional: false,
    extraQuery: { _include: 'MedicationRequest:medication' },
  },
  { resourceType: 'Encounter', label: 'Visits', optional: false },
  { resourceType: 'MedicationStatement', label: 'Medication history', optional: true },
  { resourceType: 'AllergyIntolerance', label: 'Allergies', optional: true },
  { resourceType: 'Immunization', label: 'Immunizations', optional: true },
];

@Injectable()
export class MedplumService implements OnModuleInit {
  private readonly logger = new Logger(MedplumService.name);
  private client: MedplumClient | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(private config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    const baseUrl = this.config.get<string>('MEDPLUM_BASE_URL');
    const clientId = this.config.get<string>('MEDPLUM_CLIENT_ID');
    const clientSecret = this.config.get<string>('MEDPLUM_CLIENT_SECRET');

    if (!baseUrl || !clientId || !clientSecret) {
      this.logger.warn(
        'Medplum env not set (MEDPLUM_BASE_URL, MEDPLUM_CLIENT_ID, MEDPLUM_CLIENT_SECRET). Medplum features disabled.',
      );
      return;
    }

    this.initPromise = this.connect(baseUrl, clientId, clientSecret);
    await this.initPromise;
  }

  private async connect(baseUrl: string, clientId: string, clientSecret: string): Promise<void> {
    try {
      this.client = new MedplumClient({
        baseUrl: baseUrl.replace(/\/+$/, ''),
      });
      await this.client.startClientLogin(clientId, clientSecret);
      this.logger.log('Medplum client connected successfully');
    } catch (err) {
      this.logger.error('Medplum client connection failed', err);
      this.client = null;
      throw err;
    }
  }

  private ensureClient(): MedplumClient {
    if (!this.client) {
      throw new Error(
        'Medplum client not initialized. Set MEDPLUM_BASE_URL, MEDPLUM_CLIENT_ID, MEDPLUM_CLIENT_SECRET.',
      );
    }
    return this.client;
  }

  /** Wait for initial connection (if still in progress). */
  async ensureConnected(): Promise<void> {
    if (this.initPromise) await this.initPromise;
  }

  /** Check if Medplum is configured and connected. */
  isConnected(): boolean {
    return this.client != null;
  }

  /** System used for ClearCare user id when syncing to Medplum Patient. */
  static readonly CLEARCARE_USER_IDENTIFIER_SYSTEM = 'https://clearcare.local/user';

  /**
   * Search Patient resources in Medplum.
   * @param searchParams optional FHIR search params (e.g. { name: 'Smith' })
   */
  async searchPatients(searchParams?: Record<string, string>) {
    const client = this.ensureClient();
    return client.searchResources('Patient', searchParams ?? {});
  }

  /**
   * Find a Medplum Patient by ClearCare user id (identifier system + value).
   * Returns the first match if any; use to enforce uniqueness before create.
   */
  async findPatientByClearCareUserId(clearCareUserId: string): Promise<{ id: string; [k: string]: unknown } | null> {
    const client = this.ensureClient();
    const identifier = `${MedplumService.CLEARCARE_USER_IDENTIFIER_SYSTEM}|${clearCareUserId}`;
    const results = (await client.searchResources('Patient', {
      identifier,
      _count: '1',
    })) as unknown;
    const first: unknown = Array.isArray(results) ? results[0] : undefined;
    if (first !== null && first !== undefined && typeof (first as Record<string, unknown>).id === 'string') {
      return first as { id: string; [k: string]: unknown };
    }
    return null;
  }

  /**
   * All Medplum Patients carrying this ClearCare user id (at most 2: enough to detect a duplicate link).
   * Used by the patient import, which must refuse when the link is ambiguous.
   */
  async findPatientsByClearCareUserId(clearCareUserId: string, signal?: AbortSignal): Promise<MedplumFhirResource[]> {
    const client = this.ensureClient();
    const identifier = `${MedplumService.CLEARCARE_USER_IDENTIFIER_SYSTEM}|${clearCareUserId}`;
    try {
      const result = await client.searchResources('Patient', { identifier, _count: '2' }, { signal });
      return this.normalizeSearchResult<MedplumFhirResource>(result as unknown, 'Patient');
    } catch (err) {
      throw this.toFetchError(err, 'Patient details', signal);
    }
  }

  /**
   * Reads one patient's clinical records for import into ClearCare+.
   * Every search is scoped to `patient=Patient/<id>`, paged up to IMPORT_PAGE_CAP pages, and bounded by `signal`.
   * Core types abort on any error (MedplumFetchError); optional types are reported as unavailable on 403/404.
   */
  async fetchPatientRecords(patientId: string, signal?: AbortSignal): Promise<MedplumPatientRecords> {
    const client = this.ensureClient();

    let patient: MedplumFhirResource;
    try {
      patient = (await client.readResource('Patient', patientId, { signal })) as unknown as MedplumFhirResource;
    } catch (err) {
      throw this.toFetchError(err, 'Patient details', signal);
    }

    const patientRef = `Patient/${patientId}`;
    const results = await this.runWithConcurrency(IMPORT_QUERY_SPECS, IMPORT_CONCURRENCY, (spec) =>
      this.searchAllPages(client, spec, patientRef, signal),
    );

    const seen = new Set<string>();
    const resources: MedplumFhirResource[] = [];
    const unavailable: string[] = [];
    const partial: string[] = [];
    results.forEach((result, i) => {
      const spec = IMPORT_QUERY_SPECS[i];
      if (result.status === 'unavailable') {
        unavailable.push(spec.label);
        return;
      }
      if (result.capped) partial.push(spec.label);
      for (const r of result.resources) {
        const key = `${r.resourceType}/${r.id}`;
        if (r.id && seen.has(key)) continue;
        if (r.id) seen.add(key);
        resources.push(r);
      }
    });
    return { patient, resources, unavailable, partial };
  }

  private async searchAllPages(
    client: MedplumClient,
    spec: ImportQuerySpec,
    patientRef: string,
    signal?: AbortSignal,
  ): Promise<{ status: 'ok' | 'unavailable'; resources: MedplumFhirResource[]; capped: boolean }> {
    const query = { patient: patientRef, _count: IMPORT_PAGE_SIZE, ...spec.extraQuery };
    const resources: MedplumFhirResource[] = [];
    let capped = false;
    let pages = 0;
    try {
      // The SDK types search by a ResourceType literal; the spec list is fixed above.
      const pager = client.searchResourcePages(spec.resourceType as 'Observation', query, { signal });
      for await (const page of pager) {
        for (const r of page as unknown as MedplumFhirResource[]) {
          if (r && typeof r === 'object' && r.resourceType !== 'OperationOutcome') resources.push(r);
        }
        pages++;
        if (pages >= IMPORT_PAGE_CAP) {
          const bundle = (page as unknown as { bundle?: { link?: Array<{ relation?: string }> } }).bundle;
          capped = !!bundle?.link?.some((l) => l.relation === 'next');
          break;
        }
      }
    } catch (err) {
      const status = this.errorStatus(err);
      if (spec.optional && !signal?.aborted && (status === 403 || status === 404)) {
        this.logger.log(`Medplum ${spec.resourceType}: HTTP ${status}, treated as unavailable`);
        return { status: 'unavailable', resources: [], capped: false };
      }
      throw this.toFetchError(err, spec.label, signal);
    }
    if (capped) this.logger.warn(`Medplum ${spec.resourceType}: stopped after ${IMPORT_PAGE_CAP} pages`);
    return { status: 'ok', resources, capped };
  }

  /** HTTP-like status of a Medplum SDK error, or null when it is not an OperationOutcomeError. */
  private errorStatus(err: unknown): number | null {
    if (err instanceof OperationOutcomeError) {
      try {
        return getStatus(err.outcome);
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Converts any SDK/network error to a MedplumFetchError with fixed text (server diagnostics are only logged). */
  private toFetchError(err: unknown, label: string, signal?: AbortSignal): MedplumFetchError {
    if (err instanceof MedplumFetchError) return err;
    const name = err instanceof Error ? err.name : '';
    const timedOut = !!signal?.aborted || name === 'TimeoutError' || name === 'AbortError';
    this.logger.warn(
      `Medplum read failed (${label}): ${timedOut ? 'timeout' : (this.errorStatus(err) ?? name ?? 'error')}`,
    );
    return new MedplumFetchError(
      timedOut ? 'Medplum took too long to respond.' : `Could not read ${label} from Medplum.`,
      timedOut,
    );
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

  /**
   * Read one Patient by id.
   * @param id Patient id (e.g. "xyz" for Patient/xyz)
   */
  async getPatient(id: string): Promise<Record<string, unknown>> {
    const client = this.ensureClient();
    return client.readResource('Patient', id) as Promise<Record<string, unknown>>;
  }

  /**
   * Create a Patient in Medplum.
   * @param patient FHIR Patient resource (resourceType will be set if missing)
   */
  async createPatient(patient: Record<string, unknown>) {
    const client = this.ensureClient();
    const resource = { ...patient, resourceType: 'Patient' as const };
    return client.createResource(resource);
  }

  /**
   * Update a Patient in Medplum.
   */
  async updatePatient(patient: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = this.ensureClient();
    return client.updateResource(patient as never) as Promise<Record<string, unknown>>;
  }

  /** Normalize Medplum search result to an array (handles array or Bundle). */
  private normalizeSearchResult<T extends { resourceType?: string }>(result: unknown, resourceType: string): T[] {
    if (!result) return [];
    if (Array.isArray(result))
      return result.filter(
        (r: unknown) =>
          r != null && typeof r === 'object' && (r as { resourceType?: string }).resourceType === resourceType,
      ) as T[];
    const entries = (result as { entry?: Array<{ resource?: T }> })?.entry ?? [];
    return entries.map((e) => e?.resource).filter((r): r is T => r != null && r.resourceType === resourceType);
  }

  /**
   * Search Practitioner resources in Medplum (providers).
   * Returns a plain array for consistent API response.
   */
  async searchPractitioners(searchParams?: Record<string, string>): Promise<unknown[]> {
    const client = this.ensureClient();
    const result = await client.searchResources('Practitioner', searchParams ?? {});
    return this.normalizeSearchResult(result as unknown, 'Practitioner');
  }

  /**
   * Read one Practitioner by id.
   */
  async getPractitioner(id: string): Promise<Record<string, unknown>> {
    const client = this.ensureClient();
    return client.readResource('Practitioner', id) as Promise<Record<string, unknown>>;
  }

  /**
   * Search Task resources (care instructions / orders).
   * Returns a plain array for consistent API response.
   */
  async searchTasks(searchParams?: Record<string, string>): Promise<unknown[]> {
    const client = this.ensureClient();
    const result = await client.searchResources('Task', searchParams ?? {});
    return this.normalizeSearchResult(result as unknown, 'Task');
  }

  /**
   * Read one Task by id.
   */
  async getTask(id: string): Promise<Record<string, unknown>> {
    const client = this.ensureClient();
    return client.readResource('Task', id) as Promise<Record<string, unknown>>;
  }

  /**
   * Create a Task in Medplum.
   */
  async createTask(task: Record<string, unknown>) {
    const client = this.ensureClient();
    const resource = { ...task, resourceType: 'Task' as const };
    return client.createResource(resource);
  }

  /**
   * Generic search for any resource type.
   */
  async searchResources(resourceType: string, searchParams?: Record<string, string>) {
    const client = this.ensureClient();
    return client.searchResources(resourceType, searchParams ?? {});
  }

  /**
   * Read any resource by type and id.
   */
  async readResource(resourceType: string, id: string): Promise<Record<string, unknown>> {
    const client = this.ensureClient();
    return client.readResource(resourceType, id) as Promise<Record<string, unknown>>;
  }

  /**
   * Create a few sample FHIR Patients in Medplum for demo/testing.
   * Returns the created Patient resources.
   */
  async seedSamplePatients(): Promise<unknown[]> {
    const client = this.ensureClient();
    const samples = [
      {
        resourceType: 'Patient' as const,
        name: [{ use: 'official', family: 'Smith', given: ['Alice'] }],
        birthDate: '1985-03-15',
        gender: 'female',
        identifier: [{ system: 'https://clearcare.local/sample', value: 'SAMPLE-001' }],
        telecom: [
          { system: 'phone', value: '+1-555-0101', use: 'home' },
          { system: 'email', value: 'alice.smith@example.com' },
        ],
        address: [
          {
            use: 'home',
            line: ['123 Main St'],
            city: 'Springfield',
            state: 'IL',
            postalCode: '62701',
          },
        ],
      },
      {
        resourceType: 'Patient' as const,
        name: [{ use: 'official', family: 'Johnson', given: ['Bob'] }],
        birthDate: '1978-07-22',
        gender: 'male',
        identifier: [{ system: 'https://clearcare.local/sample', value: 'SAMPLE-002' }],
        telecom: [
          { system: 'phone', value: '+1-555-0102', use: 'mobile' },
          { system: 'email', value: 'bob.johnson@example.com' },
        ],
        address: [
          {
            use: 'home',
            line: ['456 Oak Ave'],
            city: 'Portland',
            state: 'OR',
            postalCode: '97201',
          },
        ],
      },
      {
        resourceType: 'Patient' as const,
        name: [{ use: 'official', family: 'Williams', given: ['Carol'] }],
        birthDate: '1992-11-08',
        gender: 'female',
        identifier: [{ system: 'https://clearcare.local/sample', value: 'SAMPLE-003' }],
        telecom: [{ system: 'email', value: 'carol.williams@example.com' }],
        address: [
          {
            use: 'work',
            line: ['789 Pine Rd'],
            city: 'Austin',
            state: 'TX',
            postalCode: '78701',
          },
        ],
      },
    ];
    const created: unknown[] = [];
    for (const patient of samples) {
      const p = await client.createResource(patient);
      created.push(p);
      this.logger.log(`Created sample Patient: ${(p as { id?: string }).id}`);
    }
    return created;
  }
}
