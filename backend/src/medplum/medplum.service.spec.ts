/* eslint-disable @typescript-eslint/require-await -- test mocks */
import { ConfigService } from '@nestjs/config';
import { OperationOutcomeError, forbidden, notFound } from '@medplum/core';
import { MedplumFetchError, MedplumService } from './medplum.service';

const PID = 'mp-1';
const ref = { reference: `Patient/${PID}` };

type Pages = Record<string, Array<Array<Record<string, unknown>>> | Error>;

/** Builds a MedplumService with a fake client. `pages[type]` is the list of pages, or an error to throw. */
function setup(pages: Pages, opts: { patientError?: Error } = {}) {
  const queries: Array<{ type: string; query: Record<string, string> }> = [];
  const client = {
    readResource: jest.fn(async () => {
      if (opts.patientError) throw opts.patientError;
      return { resourceType: 'Patient', id: PID };
    }),
    searchResourcePages: jest.fn((type: string, query: Record<string, string>) => {
      queries.push({ type, query });
      const spec = pages[type] ?? [];
      return (async function* () {
        if (spec instanceof Error) throw spec;
        for (let i = 0; i < spec.length; i++) {
          const arr = [...spec[i]] as unknown[] & { bundle?: unknown };
          arr.bundle = { link: i < spec.length - 1 ? [{ relation: 'next', url: 'x' }] : [] };
          yield arr;
        }
      })();
    }),
  };
  const service = new MedplumService(new ConfigService({}));
  (service as unknown as { client: unknown }).client = client;
  return { service, client, queries };
}

const outcomeError = (outcome: unknown) => new OperationOutcomeError(outcome as never);
const serverError = () =>
  outcomeError({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'exception' }] });

describe('MedplumService.fetchPatientRecords', () => {
  it('scopes every search to the patient and returns deduplicated resources', async () => {
    const { service, queries } = setup({
      Observation: [[{ resourceType: 'Observation', id: 'o1', subject: ref }]],
      Condition: [
        [
          { resourceType: 'Condition', id: 'c1', subject: ref },
          { resourceType: 'Condition', id: 'c1', subject: ref },
        ],
      ],
    });
    const result = await service.fetchPatientRecords(PID);

    expect(queries).toHaveLength(7);
    for (const q of queries) expect(q.query.patient).toBe(`Patient/${PID}`);
    expect(queries.find((q) => q.type === 'MedicationRequest')?.query._include).toBe('MedicationRequest:medication');
    expect(result.resources.map((r) => `${r.resourceType}/${r.id}`)).toEqual(['Observation/o1', 'Condition/c1']);
    expect(result.unavailable).toEqual([]);
    expect(result.partial).toEqual([]);
  });

  it.each([
    ['403', forbidden],
    ['404', notFound],
  ])('reports an optional type as unavailable on %s', async (_label, outcome) => {
    const { service } = setup({ AllergyIntolerance: outcomeError(outcome) });
    const result = await service.fetchPatientRecords(PID);
    expect(result.unavailable).toEqual(['Allergies']);
  });

  it('aborts on a server error for an optional type', async () => {
    const { service } = setup({ Immunization: serverError() });
    await expect(service.fetchPatientRecords(PID)).rejects.toBeInstanceOf(MedplumFetchError);
  });

  it('aborts on any error for a core type, even 403, with fixed text', async () => {
    const { service } = setup({ Condition: outcomeError(forbidden) });
    const err = await service.fetchPatientRecords(PID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MedplumFetchError);
    expect((err as Error).message).toBe('Could not read Conditions from Medplum.');
  });

  it('aborts when the Patient cannot be read', async () => {
    const { service } = setup({}, { patientError: outcomeError(notFound) });
    await expect(service.fetchPatientRecords(PID)).rejects.toBeInstanceOf(MedplumFetchError);
  });

  it('reports a timeout without leaking the underlying error text', async () => {
    const controller = new AbortController();
    controller.abort();
    const { service } = setup({ Observation: new Error('secret server diagnostics') });
    const err = await service.fetchPatientRecords(PID, controller.signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MedplumFetchError);
    expect((err as MedplumFetchError).timedOut).toBe(true);
    expect((err as Error).message).not.toContain('secret');
  });

  it('stops at the page cap and reports the type as partial', async () => {
    const page = (i: number) => [{ resourceType: 'Observation', id: `o${i}`, subject: ref }];
    const { service } = setup({ Observation: [page(1), page(2), page(3), page(4), page(5), page(6), page(7)] });
    const result = await service.fetchPatientRecords(PID);
    expect(result.resources).toHaveLength(5);
    expect(result.partial).toEqual(['Labs and vitals']);
  });

  it('does not report partial when the last page is exactly at the cap', async () => {
    const page = (i: number) => [{ resourceType: 'Observation', id: `o${i}`, subject: ref }];
    const { service } = setup({ Observation: [page(1), page(2), page(3), page(4), page(5)] });
    const result = await service.fetchPatientRecords(PID);
    expect(result.resources).toHaveLength(5);
    expect(result.partial).toEqual([]);
  });
});

describe('MedplumService.findPatientsByClearCareUserId', () => {
  it('searches by the ClearCare identifier with _count=2 so duplicates are detectable', async () => {
    const searchResources = jest.fn(async () => [
      { resourceType: 'Patient', id: 'a' },
      { resourceType: 'Patient', id: 'b' },
    ]);
    const service = new MedplumService(new ConfigService({}));
    (service as unknown as { client: unknown }).client = { searchResources };
    const result = await service.findPatientsByClearCareUserId('user-1');
    expect(result).toHaveLength(2);
    expect(searchResources).toHaveBeenCalledWith(
      'Patient',
      { identifier: 'https://clearcare.local/user|user-1', _count: '2' },
      expect.anything(),
    );
  });
});
