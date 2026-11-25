/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string -- test mocks */
import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { EpicSmartService, EpicTokenExchangeError } from './epic-smart.service';

const BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';

function makeService(env: Record<string, string> = {}) {
  const values: Record<string, string> = {
    EPIC_PATIENT_CLIENT_ID: 'client-123',
    EPIC_FHIR_BASE: BASE,
    EPIC_PATIENT_REDIRECT_URI: 'http://localhost:5173/patient/health-connections/epic/callback',
    ...env,
  };
  const config = { get: (k: string) => values[k] } as unknown as ConfigService;
  return new EpicSmartService(config);
}

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

describe('EpicSmartService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('creates an S256 PKCE pair and unique state', () => {
    const service = makeService();
    const a = service.createPkce();
    const b = service.createPkce();
    expect(a.challenge).toBe(createHash('sha256').update(a.verifier).digest('base64url'));
    expect(a.state).not.toBe(b.state);
    expect(a.verifier).not.toBe(b.verifier);
  });

  it('builds the authorize URL from discovered endpoints on the FHIR host', async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({
        authorization_endpoint: 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/authorize',
        token_endpoint: 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/token',
      }),
    ) as unknown as typeof fetch;
    const url = new URL(await makeService().buildAuthorizeUrl('st', 'ch'));
    expect(url.origin + url.pathname).toBe('https://fhir.epic.com/interconnect-fhir-oauth/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-123');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('aud')).toBe(BASE);
    expect(url.searchParams.get('scope')).toBe('openid fhirUser');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.toString()).not.toContain('+'); // spaces encoded as %20
  });

  it('ignores discovered endpoints on another host and uses the standard Epic layout', async () => {
    global.fetch = jest.fn(async () =>
      jsonResponse({
        authorization_endpoint: 'https://evil.example.com/authorize',
        token_endpoint: 'https://evil.example.com/token',
      }),
    ) as unknown as typeof fetch;
    const endpoints = await makeService().getEndpoints();
    expect(endpoints).toEqual({
      authorizeUrl: 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/authorize',
      tokenUrl: 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/token',
    });
  });

  it('reports not configured when the client id is missing or a placeholder', () => {
    expect(makeService({ EPIC_PATIENT_CLIENT_ID: '' }).isConfigured()).toBe(false);
    expect(makeService({ EPIC_PATIENT_CLIENT_ID: 'PASTE_ME' }).isConfigured()).toBe(false);
    expect(makeService().isConfigured()).toBe(true);
  });

  it('uses the clinician app client id and provider callback for the clinician profile', async () => {
    global.fetch = jest.fn(async () => jsonResponse({}, 404)) as unknown as typeof fetch;
    const service = makeService({ EPIC_CLINICIAN_CLIENT_ID: 'clin-456', FRONTEND_URL: 'http://localhost:5173' });
    expect(service.isConfigured('clinician')).toBe(true);
    const url = new URL(await service.buildAuthorizeUrl('st', 'ch', 'clinician'));
    expect(url.searchParams.get('client_id')).toBe('clin-456');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:5173/provider/epic/callback');
    // Patient defaults are unchanged.
    const patientUrl = new URL(await service.buildAuthorizeUrl('st', 'ch'));
    expect(patientUrl.searchParams.get('client_id')).toBe('client-123');
    expect(makeService().isConfigured('clinician')).toBe(false);
  });

  it('throws a safe error when Epic rejects the code', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) =>
      String(input).includes('smart-configuration')
        ? jsonResponse({}, 404)
        : jsonResponse({ error: 'invalid_grant' }, 400),
    ) as unknown as typeof fetch;
    await expect(makeService().exchangeCode('code', 'verifier')).rejects.toBeInstanceOf(EpicTokenExchangeError);
  });
});
