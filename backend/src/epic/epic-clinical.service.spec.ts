/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test mocks and jest matchers */
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EpicClinicalService } from './epic-clinical.service';
import { EpicApiError, EpicSignInRequiredError } from './epic-fhir-client';
import { REFERENCE_PREFIX, buildNoteBody } from './epic-note.builder';
import type { PrismaService } from '../prisma/prisma.service';
import type { PatientsService } from '../patients/patients.service';
import type { InstructionsService } from '../instructions/instructions.service';
import type { EpicSmartService } from './epic-smart.service';
import type { EpicClinicianAuthService } from './epic-clinician-auth.service';
import type { EpicFhirClient } from './epic-fhir-client';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';
const instruction = {
  id: 'i1',
  patientId: 'p1',
  status: 'active',
  version: 2,
  title: 'Wound care',
  type: 'warning',
  priority: 'high',
  content: 'Keep dry',
  assignedDate: '2026-11-20T00:00:00Z',
};
const hash = buildNoteBody(instruction).hash;

function setup(opts: { history?: Array<Record<string, unknown>>; encounterSubject?: string } = {}) {
  const history = opts.history ?? [];
  const tx = {
    $queryRaw: jest.fn(async () => []),
    epicNoteExport: {
      findMany: jest.fn(async () => history),
      create: jest.fn(async () => ({ id: 'x1' })),
    },
  };
  const prisma = {
    $transaction: jest.fn(async (cb: (t: unknown) => unknown) => cb(tx)),
    epicPatientLink: {
      findUnique: jest.fn(async () => ({ epicPatientId: 'E-PAT', linkedAt: new Date() })),
      upsert: jest.fn(async () => ({ epicPatientId: 'E-PAT', linkedAt: new Date() })),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    },
    epicNoteExport: {
      findMany: jest.fn(async () => history),
      update: jest.fn(async () => ({})),
    },
    careInstruction: {
      findMany: jest.fn(async () => [
        { id: 'i1', title: 'Wound care', type: 'warning', status: 'active', version: 2, deletedAt: null },
      ]),
      findUnique: jest.fn(async () => ({ patientId: 'p1' })),
    },
    instructionHistory: { create: jest.fn(async () => ({})) },
    patientHealthConnection: { findFirst: jest.fn(async () => null) },
    auditLog: { create: jest.fn(async () => ({})) },
  };
  const patients = {
    getPatient: jest.fn(async () => ({ id: 'p1', firstName: 'Camila', lastName: 'Lopez', dateOfBirth: '1987-09-12' })),
  };
  const instructions = { getInstruction: jest.fn(async () => instruction) };
  const smart = { fhirBaseUrl: BASE };
  const auth = {
    getStatus: jest.fn(async () => ({ connected: false, configured: true })),
    requireToken: jest.fn(async () => ({ accessToken: 'tok', fhirBaseUrl: BASE })),
    forget: jest.fn(async () => undefined),
  };
  const fhir = {
    getJson: jest.fn(async (_b: string, _t: string, path: string) =>
      path.startsWith('Encounter/')
        ? { resourceType: 'Encounter', id: 'enc1', subject: { reference: opts.encounterSubject ?? 'Patient/E-PAT' } }
        : { resourceType: 'DocumentReference', id: 'd9', subject: { reference: 'Patient/E-PAT' } },
    ),
    searchAll: jest.fn(async () => []),
    create: jest.fn(async () => 'doc1'),
    getNoteText: jest.fn(async () => ({ text: 'note', contentType: 'text/html' })),
  };
  const config = { get: () => undefined } as unknown as ConfigService;
  const service = new EpicClinicalService(
    prisma as unknown as PrismaService,
    config,
    patients as unknown as PatientsService,
    instructions as unknown as InstructionsService,
    smart as unknown as EpicSmartService,
    auth as unknown as EpicClinicianAuthService,
    fhir as unknown as EpicFhirClient,
  );
  return { service, prisma, tx, fhir, auth };
}

const row = (status: string, ageMs = 0, contentHash = hash) => ({
  id: `r-${status}-${ageMs}`,
  instructionId: 'i1',
  status,
  contentHash,
  createdAt: new Date(Date.now() - ageMs),
  encounterId: 'enc1',
  epicPatientId: 'E-PAT',
  instructionVersion: 1,
  actorUserId: 'u1',
  failureReason: null,
  completedAt: null,
});

describe('EpicClinicalService', () => {
  describe('deriveState', () => {
    const { service } = setup();
    const d = (history: Array<ReturnType<typeof row>>, deleted = false, currentHash: string | null = hash) =>
      service.deriveState(history, { deleted, currentHash });
    it.each([
      [[], 'not_sent'],
      [[row('pending')], 'in_progress'],
      [[row('pending', 3 * 60 * 1000)], 'unknown'],
      [[row('done')], 'current'],
      [[row('done', 0, 'old-hash')], 'out_of_date'],
      [[row('failed')], 'failed'],
      [[row('failed', 10), row('done')], 'current'],
    ] as const)('%#', (history, expected) => {
      expect(d([...history])).toBe(expected);
    });
    it('marks notes of deleted instructions as still in Epic', () => {
      expect(d([row('done')], true)).toBe('deleted_in_epic');
    });
  });

  it('summary never calls Epic and works when not connected', async () => {
    const { service, auth, fhir } = setup({ history: [row('done')] });
    const s = await service.getSummary('p1', 'u1');
    expect(auth.requireToken).not.toHaveBeenCalled();
    expect(fhir.getJson).not.toHaveBeenCalled();
    expect(s.connection.connected).toBe(false);
    expect(s.capabilities).toEqual({ update: false, retract: false });
    expect(s.instructions[0]).toMatchObject({ instructionId: 'i1', epicState: 'current' });
  });

  it('sends: locks, claims, creates the note with its reference line, marks done and writes history', async () => {
    const { service, tx, fhir, prisma } = setup();
    const out = await service.send('i1', 'u1', 'enc1');
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.epicNoteExport.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'pending', contentHash: hash, encounterId: 'enc1' }),
      }),
    );
    const resource = (fhir.create.mock.calls[0] as unknown[])[2] as {
      content: Array<{ attachment: { data: string } }>;
    };
    const text = Buffer.from(resource.content[0].attachment.data, 'base64').toString('utf8');
    expect(text).toContain(`${REFERENCE_PREFIX}x1`);
    expect(prisma.epicNoteExport.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'done', documentReferenceId: 'doc1' }) }),
    );
    expect(prisma.instructionHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'send_to_epic' }) }),
    );
    expect(out.state).toBe('current');
  });

  it.each([
    ['already in Epic', [row('done')]],
    ['in progress', [row('pending')]],
    ['unknown outcome', [row('pending', 3 * 60 * 1000)]],
  ])('refuses to send when %s', async (_label, history) => {
    const { service, fhir } = setup({ history });
    await expect(service.send('i1', 'u1', 'enc1')).rejects.toBeInstanceOf(ConflictException);
    expect(fhir.create).not.toHaveBeenCalled();
  });

  it('rejects a visit that belongs to another Epic patient before claiming', async () => {
    const { service, tx } = setup({ encounterSubject: 'Patient/SOMEONE-ELSE' });
    await expect(service.send('i1', 'u1', 'enc1')).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.epicNoteExport.create).not.toHaveBeenCalled();
  });

  it('marks a definite refusal as failed', async () => {
    const { service, fhir, prisma } = setup();
    fhir.create.mockRejectedValueOnce(new EpicApiError('refused', 403));
    await expect(service.send('i1', 'u1', 'enc1')).rejects.toBeInstanceOf(EpicApiError);
    expect(prisma.epicNoteExport.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  it('keeps an unclear outcome pending (not failed), so it cannot be blindly re-sent', async () => {
    const { service, fhir, prisma } = setup();
    fhir.create.mockRejectedValueOnce(new EpicApiError('unknown'));
    await expect(service.send('i1', 'u1', 'enc1')).rejects.toBeInstanceOf(EpicApiError);
    const data = (prisma.epicNoteExport.update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data.status).toBeUndefined();
    expect(data.failureReason).toBeDefined();
  });

  it('an Epic 401 mid-send fails the row, forgets the token and asks to sign in', async () => {
    const { service, fhir, prisma, auth } = setup();
    fhir.create.mockRejectedValueOnce(new EpicSignInRequiredError());
    await expect(service.send('i1', 'u1', 'enc1')).rejects.toBeInstanceOf(EpicSignInRequiredError);
    expect(prisma.epicNoteExport.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    );
    expect(auth.forget).toHaveBeenCalledWith('u1');
  });

  it('resolve adopts a note found by its reference line', async () => {
    const stale = row('pending', 3 * 60 * 1000);
    const { service, prisma, fhir } = setup({ history: [stale] });
    fhir.searchAll.mockResolvedValueOnce([{ resourceType: 'DocumentReference', id: 'found1' }] as never);
    fhir.getNoteText.mockResolvedValueOnce({ text: `body\n${REFERENCE_PREFIX}${stale.id}`, contentType: 'text/html' });
    await expect(service.resolve('i1', 'u1')).resolves.toEqual({ resolved: 1 });
    expect(prisma.epicNoteExport.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'done', documentReferenceId: 'found1' }) }),
    );
  });

  it('resolve marks not sent when Epic has no matching note', async () => {
    const { service, prisma } = setup({ history: [row('pending', 3 * 60 * 1000)] });
    await service.resolve('i1', 'u1');
    expect(prisma.epicNoteExport.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  it('only returns note text for notes in the linked patient’s chart, and audits the view', async () => {
    const ok = setup();
    await expect(ok.service.getEpicNoteText('p1', 'u1', 'd9', { ipAddress: 'ip', userAgent: 'ua' })).resolves.toEqual({
      text: 'note',
    });
    expect(ok.prisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ resourceType: 'epic_note', resourceId: 'd9' }) }),
    );

    const other = setup();
    other.fhir.getJson.mockResolvedValueOnce({
      resourceType: 'DocumentReference',
      id: 'd9',
      subject: { reference: 'Patient/X' },
    });
    await expect(
      other.service.getEpicNoteText('p1', 'u1', 'd9', { ipAddress: 'ip', userAgent: 'ua' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(other.prisma.auditLog.create).not.toHaveBeenCalled();
  });
});
