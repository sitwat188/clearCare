/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string -- test mocks */
import { EpicFetchError, EpicFhirService } from './epic-fhir.service';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const bundle = (entries: unknown[], next?: string) => ({
  resourceType: 'Bundle',
  entry: entries.map((resource) => ({ resource })),
  link: next ? [{ relation: 'next', url: next }] : [],
});

/** Routes requests by URL fragment; unknown routes return an empty bundle. */
function mockFetch(routes: Array<[string, () => Response]>) {
  const calls: string[] = [];
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const route = routes.find(([fragment]) => url.includes(fragment));
    return route ? route[1]() : json(bundle([]));
  }) as unknown as typeof fetch;
  return calls;
}

describe('EpicFhirService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('collects resources, follows same-origin paging, and dedupes', async () => {
    mockFetch([
      ['Patient/p1', () => json({ resourceType: 'Patient', id: 'p1', birthDate: '1987-09-12' })],
      [
        'category=laboratory',
        () => json(bundle([{ resourceType: 'Observation', id: 'o1' }], `${BASE}/Observation?page=2`)),
      ],
      ['Observation?page=2', () => json(bundle([{ resourceType: 'Observation', id: 'o2' }]))],
      [
        'category=vital-signs',
        () => json(bundle([{ resourceType: 'Observation', id: 'o1' }])), // duplicate of a lab
      ],
    ]);
    const result = await new EpicFhirService().fetchPatientRecords(BASE, 'tok', 'p1');
    expect(result.patient?.id).toBe('p1');
    const ids = result.resources.map((r) => `${r.resourceType}/${r.id}`);
    expect(ids).toEqual(expect.arrayContaining(['Patient/p1', 'Observation/o1', 'Observation/o2']));
    expect(ids.filter((i) => i === 'Observation/o1')).toHaveLength(1);
    expect(result.unavailable).toEqual([]);
  });

  it('never follows a paging link to another origin', async () => {
    const calls = mockFetch([['category=laboratory', () => json(bundle([], 'https://evil.example.com/steal'))]]);
    await new EpicFhirService().fetchPatientRecords(BASE, 'tok', 'p1');
    expect(calls.some((u) => u.includes('evil.example.com'))).toBe(false);
  });

  it('treats optional types (400/403/404) and core 403 as unavailable, and flags partial results', async () => {
    mockFetch([
      ['AllergyIntolerance', () => json({}, 403)],
      ['Immunization', () => json({}, 404)],
      ['Condition', () => json({}, 403)],
      [
        'MedicationRequest',
        () =>
          json(
            bundle([
              { resourceType: 'MedicationRequest', id: 'm1' },
              {
                resourceType: 'OperationOutcome',
                issue: [{ details: { text: 'The client is not authorized for a sub-resource.' } }],
              },
            ]),
          ),
      ],
    ]);
    const result = await new EpicFhirService().fetchPatientRecords(BASE, 'tok', 'p1');
    expect(result.unavailable).toEqual(expect.arrayContaining(['Allergies', 'Immunizations', 'Conditions']));
    expect(result.partial).toEqual(['Medications']);
    expect(result.resources.some((r) => r.resourceType === 'OperationOutcome')).toBe(false);
  });

  it('aborts on a server error for a core type', async () => {
    mockFetch([['Encounter', () => json({}, 500)]]);
    await expect(new EpicFhirService().fetchPatientRecords(BASE, 'tok', 'p1')).rejects.toBeInstanceOf(EpicFetchError);
  });

  it('aborts on 401 even for an optional type', async () => {
    mockFetch([['Immunization', () => json({}, 401)]]);
    await expect(new EpicFhirService().fetchPatientRecords(BASE, 'tok', 'p1')).rejects.toBeInstanceOf(EpicFetchError);
  });
});
