/* eslint-disable @typescript-eslint/require-await -- test mocks */
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthConnectionsService } from './health-connections.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { FastenConnectService } from './fasten-connect.service';
import type { FastenEhiIngestService } from './fasten-ehi-ingest.service';

/** Non-Fasten connections (Epic, Medplum) must never reach the Fasten API. */
function setup(source: string) {
  const connection = { id: 'conn-1', patientId: 'pat-1', orgConnectionId: `${source}:abc`, source };
  const prisma = {
    patient: {
      findFirst: jest.fn(async () => ({ id: 'pat-1', userId: 'user-1', patientProviders: [] })),
    },
    patientHealthConnection: {
      findFirst: jest.fn(async () => connection),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async () => connection),
    },
  };
  const fasten = {
    isConfigured: jest.fn(() => true),
    getConnectionStatus: jest.fn(async () => ({})),
    requestEhiExport: jest.fn(async () => ({})),
  };
  const service = new HealthConnectionsService(
    prisma as unknown as PrismaService,
    fasten as unknown as FastenConnectService,
    new ConfigService({}),
    {} as FastenEhiIngestService,
  );
  return { service, prisma, fasten };
}

describe('HealthConnectionsService source guards', () => {
  it.each(['epic', 'medplum'])('getConnectionStatus rejects %s rows without calling Fasten', async (source) => {
    const { service, fasten } = setup(source);
    await expect(service.getConnectionStatus(`${source}:abc`, 'user-1', 'patient')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(fasten.getConnectionStatus).not.toHaveBeenCalled();
  });

  it.each(['epic', 'medplum'])('requestEhiExport rejects %s rows without calling Fasten', async (source) => {
    const { service, fasten } = setup(source);
    await expect(service.requestEhiExport(`${source}:abc`, 'user-1', 'patient')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(fasten.requestEhiExport).not.toHaveBeenCalled();
  });

  it.each(['epic:abc', 'medplum:abc', 'MEDPLUM:abc'])(
    'addConnection refuses reserved key %s (created only by its own import flow)',
    async (key) => {
      const { service, prisma } = setup('fasten');
      await expect(service.addConnection('user-1', 'patient', key)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.patientHealthConnection.create).not.toHaveBeenCalled();
    },
  );
});
