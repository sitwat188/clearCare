/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string -- test mocks */
import { EpicApiError, EpicFhirClient, EpicSignInRequiredError } from './epic-fhir-client';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';

function res(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

describe('EpicFhirClient', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const client = new EpicFhirClient();

  it('classifies 401 as sign-in required, 404 as not_found, 403 as refused, 5xx/network as unknown', async () => {
    for (const [status, check] of [
      [401, (e: unknown) => e instanceof EpicSignInRequiredError],
      [404, (e: unknown) => e instanceof EpicApiError && e.kind === 'not_found'],
      [403, (e: unknown) => e instanceof EpicApiError && e.kind === 'refused'],
      [503, (e: unknown) => e instanceof EpicApiError && e.kind === 'unknown'],
    ] as const) {
      global.fetch = jest.fn(async () => res(status, {})) as unknown as typeof fetch;
      const err = await client.getJson(BASE, 'tok', 'Patient/1').catch((e: unknown) => e);
      expect(check(err)).toBe(true);
    }
    global.fetch = jest.fn(async () => {
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;
    const err = await client.getJson(BASE, 'tok', 'Patient/1').catch((e: unknown) => e);
    expect(err instanceof EpicApiError && err.kind === 'unknown').toBe(true);
  });

  it('create returns the id from the body or Location; a 2xx without an id is unknown', async () => {
    global.fetch = jest.fn(async () =>
      res(201, { resourceType: 'DocumentReference', id: 'd1' }),
    ) as unknown as typeof fetch;
    expect(await client.create(BASE, 'tok', { resourceType: 'DocumentReference' })).toBe('d1');
    global.fetch = jest.fn(async () =>
      res(201, null, { location: `${BASE}/DocumentReference/d2/_history/1` }),
    ) as unknown as typeof fetch;
    expect(await client.create(BASE, 'tok', { resourceType: 'DocumentReference' })).toBe('d2');
    global.fetch = jest.fn(async () => res(200, {})) as unknown as typeof fetch;
    const err = await client.create(BASE, 'tok', { resourceType: 'DocumentReference' }).catch((e: unknown) => e);
    expect(err instanceof EpicApiError && err.kind === 'unknown').toBe(true);
  });

  it('reads note text from a same-origin Binary and converts HTML to plain text', async () => {
    const calls: string[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return res(200, { contentType: 'text/html', data: Buffer.from('<p>Hello &amp; bye</p>').toString('base64') });
    }) as unknown as typeof fetch;
    const out = await client.getNoteText(BASE, 'tok', { content: [{ attachment: { url: 'Binary/b1' } }] });
    expect(out.text).toBe('Hello & bye');
    expect(calls[0]).toBe(`${BASE}/Binary/b1`);
  });

  it('never sends the token to another origin (Binary or paging)', async () => {
    const fetchMock = jest.fn(async () =>
      res(200, {
        entry: [{ resource: { resourceType: 'Encounter', id: 'e1' } }],
        link: [{ relation: 'next', url: 'https://evil.example.com/p2' }],
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    const note = await client.getNoteText(BASE, 'tok', {
      content: [{ attachment: { url: 'https://evil.example.com/Binary/x' } }],
    });
    expect(note.text).toBeNull();
    const found = await client.searchAll(BASE, 'tok', 'Encounter?patient=p');
    expect(found).toHaveLength(1);
    expect(fetchMock.mock.calls.map((c) => String((c as unknown[])[0])).some((u) => u.includes('evil'))).toBe(false);
  });

  it('returns null text for non-text content', async () => {
    const out = await client.getNoteText(BASE, 'tok', {
      content: [{ attachment: { contentType: 'application/pdf', data: Buffer.from('%PDF').toString('base64') } }],
    });
    expect(out).toEqual({ text: null, contentType: 'application/pdf' });
  });
});
