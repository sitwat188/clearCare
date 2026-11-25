/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test mocks and jest matchers */
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EpicClinicianAuthService } from './epic-clinician-auth.service';
import { EpicSignInRequiredError } from './epic-fhir-client';
import type { PrismaService } from '../prisma/prisma.service';
import type { EncryptionService } from '../common/encryption/encryption.service';
import type { EpicSmartService } from './epic-smart.service';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';

function setup(opts: { consumed?: number; token?: { expiresAt: Date; fhirBaseUrl?: string } | null } = {}) {
  const prisma = {
    epicAuthSession: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: opts.consumed ?? 1 })),
      findUnique: jest.fn(async () => ({ codeVerifier: 'enc:v', returnTo: '/provider/patients/p1' })),
    },
    epicClinicianToken: {
      upsert: jest.fn(async () => ({})),
      deleteMany: jest.fn(async () => ({ count: 1 })),
      findUnique: jest.fn(async () =>
        opts.token === null || opts.token === undefined
          ? null
          : { accessToken: 'enc:tok', fhirBaseUrl: opts.token.fhirBaseUrl ?? BASE, expiresAt: opts.token.expiresAt },
      ),
    },
  };
  const encryption = { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, '') };
  const smart = {
    fhirBaseUrl: BASE,
    isConfigured: () => true,
    createPkce: () => ({ state: 's', verifier: 'v', challenge: 'c' }),
    buildAuthorizeUrl: jest.fn(async () => 'https://fhir.epic.com/authorize?x'),
    exchangeCode: jest.fn(async () => ({
      access_token: 'tok',
      expires_in: 3600,
      scope: 'user/DocumentReference.write',
    })),
  };
  const service = new EpicClinicianAuthService(
    prisma as unknown as PrismaService,
    encryption as unknown as EncryptionService,
    smart as unknown as EpicSmartService,
  );
  return { service, prisma, smart };
}

describe('EpicClinicianAuthService', () => {
  it('only allows provider return paths', () => {
    expect(EpicClinicianAuthService.safeReturnTo('/provider/patients/abc-1')).toBe('/provider/patients/abc-1');
    for (const bad of [
      'https://evil.com',
      '//evil.com',
      '/patient/x',
      '/provider/x?y=1',
      '/provider//evil',
      '',
      undefined,
    ]) {
      expect(EpicClinicianAuthService.safeReturnTo(bad)).toBe('/provider/dashboard');
    }
  });

  it('creates a clinician-purpose session and uses the clinician profile', async () => {
    const { service, prisma, smart } = setup();
    await service.startConnect('u1', 'https://evil.com');
    expect(prisma.epicAuthSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ purpose: 'clinician', returnTo: '/provider/dashboard' }),
      }),
    );
    expect(smart.buildAuthorizeUrl).toHaveBeenCalledWith('s', 'c', 'clinician');
  });

  it('consumes only clinician sessions for this user, stores the token encrypted, returns returnTo', async () => {
    const { service, prisma, smart } = setup();
    const out = await service.completeConnect('u1', 'code', 's');
    expect(prisma.epicAuthSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: 's', userId: 'u1', purpose: 'clinician', usedAt: null }),
      }),
    );
    expect(smart.exchangeCode).toHaveBeenCalledWith('code', 'v', 'clinician');
    const args = prisma.epicClinicianToken.upsert.mock.calls[0] as unknown as [{ create: { accessToken: string } }];
    expect(args[0].create.accessToken).toBe('enc:tok');
    expect(out.returnTo).toBe('/provider/patients/p1');
  });

  it('rejects a used, expired, foreign or patient-purpose session without exchanging the code', async () => {
    const { service, smart } = setup({ consumed: 0 });
    await expect(service.completeConnect('u1', 'code', 's')).rejects.toBeInstanceOf(BadRequestException);
    expect(smart.exchangeCode).not.toHaveBeenCalled();
  });

  it('retries the token upsert once on a concurrent-callback unique conflict', async () => {
    const { service, prisma } = setup();
    prisma.epicClinicianToken.upsert.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }),
    );
    await service.completeConnect('u1', 'code', 's');
    expect(prisma.epicClinicianToken.upsert).toHaveBeenCalledTimes(2);
  });

  it('requireToken returns a valid token and requires sign-in when missing, expired or for another server', async () => {
    const ok = setup({ token: { expiresAt: new Date(Date.now() + 60_000) } });
    await expect(ok.service.requireToken('u1')).resolves.toEqual({ accessToken: 'tok', fhirBaseUrl: BASE });

    for (const token of [
      null,
      { expiresAt: new Date(Date.now() - 1) },
      { expiresAt: new Date(Date.now() + 60_000), fhirBaseUrl: 'https://other/R4' },
    ]) {
      const s = setup({ token });
      await expect(s.service.requireToken('u1')).rejects.toBeInstanceOf(EpicSignInRequiredError);
    }
  });

  it('getStatus never throws when not connected', async () => {
    const { service } = setup({ token: null });
    await expect(service.getStatus('u1')).resolves.toEqual({ connected: false, configured: true });
  });
});
