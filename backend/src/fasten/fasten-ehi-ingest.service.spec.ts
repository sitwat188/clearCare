/* eslint-disable @typescript-eslint/require-await -- test mocks */
import { FastenEhiIngestService, NOTE_TEXT_KEY } from './fasten-ehi-ingest.service';
import type { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, unknown>;

function makeTx() {
  const created: Record<string, Row[]> = {};
  const deleted: string[] = [];
  const model = (name: string) => ({
    deleteMany: jest.fn(async () => {
      deleted.push(name);
    }),
    createMany: jest.fn(async ({ data }: { data: Row[] }) => {
      created[name] = [...(created[name] ?? []), ...data];
    }),
  });
  const tx = {
    $queryRaw: jest.fn(async () => []),
    patientHealthObservation: model('observation'),
    patientHealthMedication: model('medication'),
    patientHealthCondition: model('condition'),
    patientHealthEncounter: model('encounter'),
    patientHealthAllergy: model('allergy'),
    patientHealthImmunization: model('immunization'),
    patientHealthNote: model('note'),
  };
  return { tx, created, deleted };
}

describe('FastenEhiIngestService', () => {
  const allergy = {
    resourceType: 'AllergyIntolerance',
    id: 'a1',
    clinicalStatus: { coding: [{ code: 'active' }] },
    criticality: 'high',
    code: { text: 'Penicillin', coding: [{ code: '7980', display: 'Penicillin G' }] },
    recordedDate: '2020-01-02',
    reaction: [{ manifestation: [{ text: 'Hives' }], severity: 'moderate' }],
  };
  const immunization = {
    resourceType: 'Immunization',
    id: 'i1',
    status: 'completed',
    vaccineCode: { text: 'Influenza', coding: [{ code: '141' }] },
    occurrenceDateTime: '2021-10-01T10:00:00Z',
    protocolApplied: [{ doseNumberPositiveInt: 2 }],
  };
  const bloodPressure = {
    resourceType: 'Observation',
    id: 'o1',
    category: [{ coding: [{ code: 'vital-signs' }] }],
    code: { text: 'Blood Pressure' },
    effectiveDateTime: '2022-05-05',
    component: [
      { code: { text: 'Systolic' }, valueQuantity: { value: 128, unit: 'mm[Hg]' } },
      { code: { text: 'Diastolic' }, valueQuantity: { value: 81, unit: 'mm[Hg]' } },
    ],
  };

  it('ingests allergies, immunizations and multi-component observations, replacing per connection', async () => {
    const { tx, created, deleted } = makeTx();
    const prisma = {
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<void>) => cb(tx)),
    } as unknown as PrismaService;
    const service = new FastenEhiIngestService(prisma);

    const ndjson = [allergy, immunization, bloodPressure].map((r) => JSON.stringify(r)).join('\n');
    const counts = await service.ingestNdjson(ndjson, 'conn-1', 'pat-1');

    expect(counts).toEqual({
      observations: 1,
      medications: 0,
      conditions: 0,
      encounters: 0,
      allergies: 1,
      immunizations: 1,
      notes: 0,
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1); // row lock first
    expect(deleted).toEqual(expect.arrayContaining(['allergy', 'immunization', 'observation']));

    expect(created.allergy[0]).toMatchObject({
      connectionId: 'conn-1',
      patientId: 'pat-1',
      fhirId: 'a1',
      substance: 'Penicillin',
      code: '7980',
      clinicalStatus: 'active',
      criticality: 'high',
      reaction: 'Hives (moderate)',
    });
    expect((created.allergy[0].recordedAt as Date).toISOString().slice(0, 10)).toBe('2020-01-02');

    expect(created.immunization[0]).toMatchObject({
      vaccine: 'Influenza',
      code: '141',
      status: 'completed',
      doseNumber: '2',
    });

    expect(created.observation[0]).toMatchObject({ value: '128/81 mm[Hg]', unit: 'mm[Hg]', category: 'vital-signs' });
  });

  it('keeps existing value handling for observations that have a top-level value', async () => {
    const { tx, created } = makeTx();
    const prisma = {
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<void>) => cb(tx)),
    } as unknown as PrismaService;
    const service = new FastenEhiIngestService(prisma);
    const obs = { ...bloodPressure, id: 'o2', valueQuantity: { value: 98.6, unit: 'F' } };
    await service.ingestNdjson(JSON.stringify(obs), 'conn-1', 'pat-1');
    expect(created.observation[0]).toMatchObject({ value: '98.6 F', unit: 'F' });
  });

  it('ingests clinical notes: attached text wins, reference line removed, ClearCare+ notes flagged', async () => {
    const { tx, created } = makeTx();
    const prisma = {
      $transaction: jest.fn(async (cb: (t: unknown) => Promise<void>) => cb(tx)),
    } as unknown as PrismaService;
    const service = new FastenEhiIngestService(prisma);
    const ours = {
      resourceType: 'DocumentReference',
      id: 'd1',
      status: 'current',
      docStatus: 'final',
      type: { text: 'Progress Note' },
      date: '2026-11-27T10:00:00Z',
      author: [{ display: 'Dr. Smith' }],
      content: [{ attachment: { contentType: 'text/html', url: 'Binary/b1' } }],
      [NOTE_TEXT_KEY]: 'Care instruction: Walk daily\n\nClearCare+ reference: 123e4567',
    };
    const inline = {
      resourceType: 'DocumentReference',
      id: 'd2',
      description: 'Discharge summary',
      content: [{ attachment: { contentType: 'text/plain', data: Buffer.from('Rest at home').toString('base64') } }],
    };
    const ndjson = [ours, inline].map((r) => JSON.stringify(r)).join('\n');
    const counts = await service.ingestNdjson(ndjson, 'c', 'p');

    expect(counts.notes).toBe(2);
    expect(created.note[0]).toMatchObject({
      fhirId: 'd1',
      title: 'Progress Note',
      noteType: 'Progress Note',
      docStatus: 'final',
      author: 'Dr. Smith',
      text: 'Care instruction: Walk daily',
      fromClearCare: true,
    });
    expect(created.note[0].rawResource).not.toHaveProperty(NOTE_TEXT_KEY);
    expect(created.note[1]).toMatchObject({ title: 'Discharge summary', text: 'Rest at home', fromClearCare: false });
  });
});
