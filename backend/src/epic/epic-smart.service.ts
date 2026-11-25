/**
 * SMART on FHIR client for Epic (standalone launch, public client + PKCE).
 * Builds the authorize URL and exchanges the authorization code for an access token.
 * Shared by the patient (MyChart) flow; the clinician flow can reuse it with its own client id.
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'crypto';

const SANDBOX_FHIR_BASE = 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 20_000;

export interface SmartEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
}

export interface SmartTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  /** FHIR Patient id of the signed-in patient (standalone patient launch). */
  patient?: string;
}

/** Raised when Epic rejects the code exchange. Message is safe to show; details are logged without secrets. */
export class EpicTokenExchangeError extends Error {}

/** Which Epic app signs the user in: the Patients-audience app (MyChart) or the Clinicians app (Hyperspace). */
export type SmartProfile = 'patient' | 'clinician';

const PROFILES: Record<
  SmartProfile,
  { clientIdEnv: string; redirectEnv: string; defaultCallbackPath: string; productName: string }
> = {
  patient: {
    clientIdEnv: 'EPIC_PATIENT_CLIENT_ID',
    redirectEnv: 'EPIC_PATIENT_REDIRECT_URI',
    defaultCallbackPath: '/patient/health-connections/epic/callback',
    productName: 'MyChart',
  },
  clinician: {
    clientIdEnv: 'EPIC_CLINICIAN_CLIENT_ID',
    redirectEnv: 'EPIC_CLINICIAN_REDIRECT_URI',
    defaultCallbackPath: '/provider/epic/callback',
    productName: 'Epic',
  },
};

@Injectable()
export class EpicSmartService {
  private readonly logger = new Logger(EpicSmartService.name);
  private discoveryCache: { base: string; endpoints: SmartEndpoints; at: number } | null = null;

  constructor(private readonly config: ConfigService) {}

  /** Patient (MyChart) client id. Kept for existing callers; same as clientIdFor('patient'). */
  get clientId(): string {
    return this.clientIdFor('patient');
  }

  get fhirBaseUrl(): string {
    return ((this.config.get<string>('EPIC_FHIR_BASE') ?? '').trim() || SANDBOX_FHIR_BASE).replace(/\/+$/, '');
  }

  /** Patient (MyChart) redirect URI. Kept for existing callers; same as redirectUriFor('patient'). */
  get redirectUri(): string {
    return this.redirectUriFor('patient');
  }

  clientIdFor(profile: SmartProfile): string {
    return (this.config.get<string>(PROFILES[profile].clientIdEnv) ?? '').trim();
  }

  redirectUriFor(profile: SmartProfile): string {
    const explicit = (this.config.get<string>(PROFILES[profile].redirectEnv) ?? '').trim();
    if (explicit) return explicit;
    const frontend = (this.config.get<string>('FRONTEND_URL') ?? 'http://localhost:5173').trim().replace(/\/+$/, '');
    return `${frontend}${PROFILES[profile].defaultCallbackPath}`;
  }

  isConfigured(profile: SmartProfile = 'patient'): boolean {
    const id = this.clientIdFor(profile);
    return !!id && !id.startsWith('PASTE_');
  }

  isSandbox(): boolean {
    return new URL(this.fhirBaseUrl).host === 'fhir.epic.com';
  }

  /** New PKCE pair (S256) and state for one sign-in. */
  createPkce(): { state: string; verifier: string; challenge: string } {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(32).toString('base64url');
    return { state, verifier, challenge };
  }

  async buildAuthorizeUrl(state: string, challenge: string, profile: SmartProfile = 'patient'): Promise<string> {
    const { authorizeUrl } = await this.getEndpoints();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientIdFor(profile),
      redirect_uri: this.redirectUriFor(profile),
      scope: 'openid fhirUser',
      state,
      aud: this.fhirBaseUrl,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    // Spaces as %20: some OAuth servers do not decode "+" as a space.
    return `${authorizeUrl}?${params.toString().replace(/\+/g, '%20')}`;
  }

  async exchangeCode(code: string, verifier: string, profile: SmartProfile = 'patient'): Promise<SmartTokenResponse> {
    const { tokenUrl } = await this.getEndpoints();
    const product = PROFILES[profile].productName;
    let res: Response;
    try {
      res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: this.redirectUriFor(profile),
          client_id: this.clientIdFor(profile),
          code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.warn(`Epic token request failed: ${err instanceof Error ? err.name : 'error'}`);
      throw new EpicTokenExchangeError(`Could not reach ${product} to complete sign-in.`);
    }
    const body = (await res.json().catch(() => ({}))) as Partial<SmartTokenResponse> & { error?: string };
    if (!res.ok || !body.access_token) {
      // Log only the OAuth error code, never the code, verifier or any token.
      this.logger.warn(`Epic token exchange rejected: HTTP ${res.status} error=${body.error ?? 'unknown'}`);
      throw new EpicTokenExchangeError(`${product} sign-in could not be completed. Please try connecting again.`);
    }
    return body as SmartTokenResponse;
  }

  /**
   * Authorize/token endpoints from {base}/.well-known/smart-configuration.
   * Only https endpoints on the FHIR server's own host are accepted, so a tampered discovery
   * document cannot send the code or token elsewhere. Falls back to Epic's standard layout.
   */
  async getEndpoints(): Promise<SmartEndpoints> {
    const base = this.fhirBaseUrl;
    const cached = this.discoveryCache;
    if (cached && cached.base === base && Date.now() - cached.at < DISCOVERY_TTL_MS) return cached.endpoints;

    const fallback = this.fallbackEndpoints(base);
    let endpoints = fallback;
    try {
      const res = await fetch(`${base}/.well-known/smart-configuration`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (res.ok) {
        const doc = (await res.json()) as { authorization_endpoint?: string; token_endpoint?: string };
        if (this.isTrustedEndpoint(doc.authorization_endpoint) && this.isTrustedEndpoint(doc.token_endpoint)) {
          endpoints = { authorizeUrl: doc.authorization_endpoint!, tokenUrl: doc.token_endpoint! };
        } else {
          this.logger.warn('SMART discovery returned endpoints outside the FHIR host; using standard Epic endpoints.');
        }
      }
    } catch {
      // Network/parse failure: use the standard layout.
    }
    this.discoveryCache = { base, endpoints, at: Date.now() };
    return endpoints;
  }

  private isTrustedEndpoint(value: string | undefined): boolean {
    if (!value) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.host === new URL(this.fhirBaseUrl).host;
    } catch {
      return false;
    }
  }

  /** Epic layout: .../api/FHIR/R4 → .../oauth2/authorize and .../oauth2/token */
  private fallbackEndpoints(base: string): SmartEndpoints {
    const root = base.replace(/\/api\/FHIR\/R4$/i, '');
    return { authorizeUrl: `${root}/oauth2/authorize`, tokenUrl: `${root}/oauth2/token` };
  }
}
