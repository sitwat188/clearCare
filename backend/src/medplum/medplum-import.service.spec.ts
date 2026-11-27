/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test mocks */
import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { MedplumImportService } from './medplum-import.service';
import { MedplumFetchError } from './medplum.service';
import type { MedplumFhirResource, MedplumService } from './medplum.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { EncryptionService } from '../common/encryption/encryption.service';
import type { HealthConnectionsService } from '../fasten/health-connections.service';
import type { FastenEhiIngestService } from '../fasten/fasten-ehi-ingest.service';

const BASE = 'https://api.medplum.example';
const MP_ID = 'mp-pat-123';
const counts = { observations: 1, medications: 1, conditions: 0, encounters: 0, allergies: 0, immunizations: 0 };

interface SetupOpts {
  configured?: boolean;
  matches?: MedplumFhirResource[];
  profileDob?: string;
  medplumPatient?: MedplumFhirResource;
  resources?: MedplumFhirResource[];
  fetchError?: Error;
  ingestError?: Error;
  updateError?: Error;
  role?: string;
}

function setup(opts: SetupOpts = {}) {
  const connectionRow = {
    id: 'conn-1',
    orgConnectionId: 'medplum:abc',
    source: 'medplum',
    sourceName: 'Medplum',
    lastSyncedAt: new Date('2026-11-25T00:00:00Z'),
  };
  const prisma = {
    patientHealthConnection: {
      upsert: jest.fn(async () => connectionRow),
      update: jest.fn(async () => {
        if (opts.updateError) throw opts.updateError;
        return connectionRow;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const config = new ConfigService({ MEDPLUM_BASE_URL: opts.configured === false ? '' : BASE });
  const encryption = { decrypt: (v: string) => v.replace(/^enc:/, '') } as unknown as EncryptionService;
  const healthConnections = {
    getPatientForCurrentUser: jest.fn(async (_userId: string, role: string) => {
      if (role !== 'patient') throw new ForbiddenException('Only patients can access health connections');
      return { id: 'pat-1', userId: 'user-1', dateOfBirth: `enc:${opts.profileDob ?? '1987-09-12'}` };
    }),
  } as unknown as HealthConnectionsService;
  const ingest = {
    ingestNdjson: jest.fn(async () => {
      if (opts.ingestError) throw opts.ingestError;
      return counts;
    }),
  };
  const medplumPatient = opts.medplumPatient ?? { resourceType: 'Patient', id: MP_ID, birthDate: '1987-09-12' };
  const medplum = {
    ensureConnected: jest.fn(async () => undefined),
    isConnected: jest.fn(() => opts.configured !== false),
    findPatientsByClearCareUserId: jest.fn(async () => opts.matches ?? [{ resourceType: 'Patient', id: MP_ID }]),
    fetchPatientRecords: jest.fn(async () => {
      if (opts.fetchError) throw opts.fetchError;
      return {
        patient: medplumPatient,
        resources: opts.resources ?? [
          { resourceType: 'Observation', id: 'o1', subject: { reference: `Patient/${MP_ID}` } },
          {
            resourceType: 'MedicationRequest',
            id: 'mr1',
            subject: { reference: `Patient/${MP_ID}` },
            medicationReference: { reference: 'Medication/med1' },
          },
          { resourceType: 'Medication', id: 'med1', code: { text: 'Metformin 500 mg' } },
        ],
        unavailable: ['Allergies'],
        partial: [],
      };
    }),
  };
  const service = new MedplumImportService(
    prisma as unknown as PrismaService,
    config,
    encryption,
    healthConnections,
    ingest as unknown as FastenEhiIngestService,
    medplum as unknown as MedplumService,
  );
  const run = () => service.importForCurrentUser('user-1', opts.role ?? 'patient');
  const ingestedLines = (): MedplumFhirResource[] =>
    ((ingest.ingestNdjson.mock.calls[0] as unknown[])[0] as string)
      .split('\n')
      .map((l) => JSON.parse(l) as MedplumFhirResource);
  return { service, prisma, ingest, medplum, run, ingestedLines };
}

function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('x', { code, clientVersion: 'test' });
}

describe('MedplumImportService', () => {
  it('imports, upserts an opaque medplum connection, and records success', async () => {
    const { run, prisma, ingest, ingestedLines } = setup();
    const result = await run();

    expect(result.counts).toEqual(counts);
    expect(result.unavailable).toEqual(['Allergies']);
    expect(result.connection.source).toBe('medplum');

    const upsertArgs = (prisma.patientHealthConnection.upsert.mock.calls[0] as unknown[])[0] as {
      where: { patientId_orgConnectionId: { orgConnectionId: string } };
      create: { source: string; externalPatientId: string; sourceName: string };
    };
    const key = upsertArgs.where.patientId_orgConnectionId.orgConnectionId;
    expect(key).toMatch(/^medplum:[0-9a-f]{32}$/);
    expect(key).not.toContain(MP_ID);
    expect(upsertArgs.create).toMatchObject({ source: 'medplum', externalPatientId: MP_ID, sourceName: 'Medplum' });

    expect(ingest.ingestNdjson).toHaveBeenCalledWith(expect.any(String), 'conn-1', 'pat-1');
    expect(prisma.patientHealthConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastExportFailureReason: null }) }),
    );
    // Medication name is filled in from the _include'd Medication.
    const mr = ingestedLines().find((r) => r.resourceType === 'MedicationRequest');
    expect((mr?.medicationReference as { display?: string }).display).toBe('Metformin 500 mg');
  });

  it('rejects non-patient roles before touching Medplum', async () => {
    const { run, medplum } = setup({ role: 'provider' });
    await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
    expect(medplum.findPatientsByClearCareUserId).not.toHaveBeenCalled();
  });

  it('returns 503 when Medplum is not configured', async () => {
    const { run } = setup({ configured: false });
    await expect(run()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('returns 404 and creates nothing when no Medplum Patient is linked', async () => {
    const { run, prisma, ingest } = setup({ matches: [] });
    await expect(run()).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.patientHealthConnection.upsert).not.toHaveBeenCalled();
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
  });

  it('returns 409 and creates nothing when the link is ambiguous', async () => {
    const { run, prisma, medplum } = setup({
      matches: [
        { resourceType: 'Patient', id: 'a' },
        { resourceType: 'Patient', id: 'b' },
      ],
    });
    await expect(run()).rejects.toBeInstanceOf(ConflictException);
    expect(medplum.fetchPatientRecords).not.toHaveBeenCalled();
    expect(prisma.patientHealthConnection.upsert).not.toHaveBeenCalled();
  });

  it('on fetch error: 502, marks only the medplum row failed, keeps data (no ingest)', async () => {
    const { run, prisma, ingest } = setup({
      fetchError: new MedplumFetchError('Could not read Conditions from Medplum.'),
    });
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect((err as Error).message).toContain('existing records were not changed');
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
    expect(prisma.patientHealthConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ source: 'medplum' }) }),
    );
  });

  it('on timeout: 504 with fixed text', async () => {
    const { run } = setup({ fetchError: new MedplumFetchError('Medplum took too long to respond.', true) });
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayTimeoutException);
    expect((err as Error).message).toBe('Medplum took too long to respond. Your existing records were not changed.');
  });

  it('refuses a real date-of-birth mismatch without ingesting', async () => {
    const { run, ingest, prisma } = setup({
      medplumPatient: { resourceType: 'Patient', id: MP_ID, birthDate: '1990-01-01' },
    });
    await expect(run()).rejects.toBeInstanceOf(ConflictException);
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
    expect(prisma.patientHealthConnection.upsert).not.toHaveBeenCalled();
  });

  it('allows the 1900-01-01 placeholder DOB of admin-created patients', async () => {
    const { run, ingest } = setup({
      profileDob: '1900-01-01',
      medplumPatient: { resourceType: 'Patient', id: MP_ID, birthDate: '1990-01-01' },
    });
    await run();
    expect(ingest.ingestNdjson).toHaveBeenCalled();
  });

  it('allows a Medplum Patient without a birth date', async () => {
    const { run, ingest } = setup({ medplumPatient: { resourceType: 'Patient', id: MP_ID } });
    await run();
    expect(ingest.ingestNdjson).toHaveBeenCalled();
  });

  it.each([
    ['inactive', { resourceType: 'Patient', id: MP_ID, active: false }],
    [
      'merged',
      { resourceType: 'Patient', id: MP_ID, link: [{ type: 'replaced-by', other: { reference: 'Patient/x' } }] },
    ],
  ])('refuses an %s Medplum Patient', async (_label, medplumPatient) => {
    const { run, ingest } = setup({ medplumPatient });
    await expect(run()).rejects.toBeInstanceOf(ConflictException);
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
  });

  it('drops resources that belong to another patient', async () => {
    const { run, ingestedLines } = setup({
      resources: [
        { resourceType: 'Observation', id: 'mine', subject: { reference: `Patient/${MP_ID}` } },
        { resourceType: 'Observation', id: 'abs', subject: { reference: `${BASE}/fhir/R4/Patient/${MP_ID}` } },
        { resourceType: 'Observation', id: 'theirs', subject: { reference: 'Patient/someone-else' } },
        { resourceType: 'Condition', id: 'nosubject' },
        { resourceType: 'AllergyIntolerance', id: 'al', patient: { reference: `Patient/${MP_ID}` } },
        { resourceType: 'Immunization', id: 'imm-other', patient: { reference: 'Patient/someone-else' } },
      ],
    });
    await run();
    const ids = ingestedLines()
      .filter((r) => r.resourceType !== 'Patient')
      .map((r) => r.id);
    expect(ids).toEqual(['mine', 'abs', 'al']);
  });

  it('on ingest failure: 500 and marks the connection failed', async () => {
    const { run, prisma } = setup({ ingestError: new Error('db down') });
    await expect(run()).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(prisma.patientHealthConnection.updateMany).toHaveBeenCalled();
  });

  it('returns 409 when the connection is removed during the import', async () => {
    const { run, prisma } = setup({ updateError: prismaError('P2025') });
    await expect(run()).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.patientHealthConnection.updateMany).not.toHaveBeenCalled();
  });

  it('retries the upsert once when two first-time imports race', async () => {
    const { run, prisma } = setup();
    prisma.patientHealthConnection.upsert.mockImplementationOnce(async () => {
      throw prismaError('P2002');
    });
    await run();
    expect(prisma.patientHealthConnection.upsert).toHaveBeenCalledTimes(2);
  });
});
