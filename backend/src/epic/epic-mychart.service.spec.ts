/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test mocks */
import { BadGatewayException, BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { EpicMyChartService } from './epic-mychart.service';
import { EpicFetchError } from './epic-fhir.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { EncryptionService } from '../common/encryption/encryption.service';
import type { HealthConnectionsService } from '../fasten/health-connections.service';
import type { FastenEhiIngestService } from '../fasten/fasten-ehi-ingest.service';
import type { EpicSmartService } from './epic-smart.service';
import type { EpicFhirService } from './epic-fhir.service';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';
const counts = { observations: 1, medications: 0, conditions: 0, encounters: 0, allergies: 0, immunizations: 0 };

function setup(opts: { allowMismatch?: boolean; consumed?: number; epicBirthDate?: string } = {}) {
  const connectionRow = {
    id: 'conn-1',
    orgConnectionId: 'epic:abc',
    source: 'epic',
    sourceName: 'Epic MyChart (Sandbox)',
    lastSyncedAt: new Date('2026-11-25T00:00:00Z'),
  };
  const prisma = {
    epicAuthSession: {
      updateMany: jest.fn(async () => ({ count: opts.consumed ?? 1 })),
      findUnique: jest.fn(async () => ({ codeVerifier: 'enc:verifier' })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async () => ({})),
    },
    patientHealthConnection: {
      upsert: jest.fn(async () => connectionRow),
      update: jest.fn(async () => connectionRow),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    user: { findUnique: jest.fn(async () => ({ lastName: 'Lopez' })) },
  };
  const encryption = {
    encrypt: (v: string) => `enc:${v}`,
    decrypt: (v: string) => v.replace(/^enc:/, ''),
  } as unknown as EncryptionService;
  const healthConnections = {
    getPatientForCurrentUser: jest.fn(async () => ({ id: 'pat-1', userId: 'user-1', dateOfBirth: '1987-09-12' })),
  } as unknown as HealthConnectionsService;
  const ingest = { ingestNdjson: jest.fn(async () => counts) };
  const smart = {
    fhirBaseUrl: BASE,
    isSandbox: () => true,
    isConfigured: () => true,
    createPkce: () => ({ state: 's', verifier: 'v', challenge: 'c' }),
    buildAuthorizeUrl: jest.fn(async () => 'https://fhir.epic.com/authorize?x'),
    exchangeCode: jest.fn(async () => ({ access_token: 'tok', patient: 'epic-pat' })),
  };
  const fhir = {
    fetchPatientRecords: jest.fn(async () => ({
      resources: [
        { resourceType: 'Patient', id: 'epic-pat' },
        { resourceType: 'Observation', id: 'o1' },
      ],
      patient: {
        resourceType: 'Patient',
        id: 'epic-pat',
        birthDate: opts.epicBirthDate ?? '1987-09-12',
        name: [{ family: 'Lopez' }],
      },
      unavailable: ['Allergies'],
      partial: ['Medications'],
    })),
  };
  const config = {
    get: (k: string) => (k === 'EPIC_ALLOW_IDENTITY_MISMATCH' && opts.allowMismatch ? 'true' : undefined),
  } as unknown as ConfigService;
  const service = new EpicMyChartService(
    prisma as unknown as PrismaService,
    config,
    encryption,
    healthConnections,
    ingest as unknown as FastenEhiIngestService,
    smart as unknown as EpicSmartService,
    fhir as unknown as EpicFhirService,
  );
  return { service, prisma, ingest, smart, fhir };
}

describe('EpicMyChartService', () => {
  it('startConnect stores an encrypted verifier and returns the authorize URL', async () => {
    const { service, prisma } = setup();
    const res = await service.startConnect('user-1', 'patient');
    expect(res.url).toContain('authorize');
    expect(prisma.epicAuthSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ state: 's', codeVerifier: 'enc:v', userId: 'user-1' }),
      }),
    );
  });

  it('rejects a session that is expired, reused or belongs to another user', async () => {
    const { service, smart, ingest } = setup({ consumed: 0 });
    await expect(service.completeConnect('user-1', 'patient', 'code', 's')).rejects.toBeInstanceOf(BadRequestException);
    expect(smart.exchangeCode).not.toHaveBeenCalled();
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
  });

  it('imports on the happy path with an opaque connection key', async () => {
    const { service, prisma, ingest } = setup();
    const result = await service.completeConnect('user-1', 'patient', 'code', 's');

    const upsertArgs = (prisma.patientHealthConnection.upsert.mock.calls as unknown as unknown[][])[0][0] as {
      where: { patientId_orgConnectionId: { orgConnectionId: string } };
      create: { externalPatientId: string; source: string };
    };
    const key = upsertArgs.where.patientId_orgConnectionId.orgConnectionId;
    expect(key).toMatch(/^epic:[0-9a-f]{32}$/);
    expect(key).not.toContain('epic-pat');
    expect(upsertArgs.create).toMatchObject({ externalPatientId: 'epic-pat', source: 'epic' });

    const [ndjson, connectionId, patientId] = ingest.ingestNdjson.mock.calls[0] as unknown as [string, string, string];
    expect(ndjson.split('\n')).toHaveLength(2);
    expect(connectionId).toBe('conn-1');
    expect(patientId).toBe('pat-1');
    expect(result).toMatchObject({
      counts,
      unavailable: ['Allergies'],
      partial: ['Medications'],
      identityMismatch: false,
    });
  });

  it('does not ingest when fetching fails, and stores only a fixed failure message', async () => {
    const { service, fhir, ingest, prisma } = setup();
    fhir.fetchPatientRecords.mockRejectedValueOnce(new EpicFetchError('Could not read Visits from MyChart.'));
    await expect(service.completeConnect('user-1', 'patient', 'code', 's')).rejects.toBeInstanceOf(BadGatewayException);
    expect(ingest.ingestNdjson).not.toHaveBeenCalled();
    expect(prisma.patientHealthConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { lastExportFailureReason: 'MyChart sync failed. Sign in to MyChart again to retry.' },
      }),
    );
  });

  it('blocks import on identity mismatch unless explicitly allowed', async () => {
    const blocked = setup({ epicBirthDate: '1990-01-01' });
    await expect(blocked.service.completeConnect('user-1', 'patient', 'code', 's')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(blocked.ingest.ingestNdjson).not.toHaveBeenCalled();
    expect(blocked.prisma.patientHealthConnection.upsert).not.toHaveBeenCalled();

    const allowed = setup({ epicBirthDate: '1990-01-01', allowMismatch: true });
    const result = await allowed.service.completeConnect('user-1', 'patient', 'code', 's');
    expect(result.identityMismatch).toBe(true);
    expect(allowed.ingest.ingestNdjson).toHaveBeenCalled();
  });

  it('retries the upsert once when a concurrent first sync created the row', async () => {
    const { service, prisma } = setup();
    prisma.patientHealthConnection.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }),
    );
    await service.completeConnect('user-1', 'patient', 'code', 's');
    expect(prisma.patientHealthConnection.upsert).toHaveBeenCalledTimes(2);
  });
});
