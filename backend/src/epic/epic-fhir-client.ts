/**
 * FHIR calls made with a clinician (Hyperspace) token. Every response is classified so callers can tell:
 *  - the Epic sign-in is no longer valid  → EpicSignInRequiredError (sent to the browser as 428, never 401)
 *  - Epic definitely refused              → EpicApiError kind 'refused' | 'not_found'
 *  - the outcome is unknown               → EpicApiError kind 'unknown' (timeout, network, 5xx, 2xx without id)
 * The bearer token is only ever sent to the FHIR server's own origin (paging links and Binary URLs included).
 */
import { Injectable, Logger } from '@nestjs/common';
import { htmlToText } from './epic-note.builder';

const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_CAP = 20;

export interface FhirResource {
  resourceType?: string;
  id?: string;
  [key: string]: unknown;
}

export class EpicSignInRequiredError extends Error {
  constructor() {
    super('Sign in to Epic to continue.');
  }
}

export type EpicApiErrorKind = 'refused' | 'not_found' | 'unknown';

export class EpicApiError extends Error {
  constructor(
    readonly kind: EpicApiErrorKind,
    readonly httpStatus?: number,
  ) {
    super(`Epic request ${kind}${httpStatus ? ` (HTTP ${httpStatus})` : ''}`);
  }
}

export interface NoteText {
  /** Plain text of the note, or null when the content isn't text (e.g. RTF/PDF). */
  text: string | null;
  contentType: string | null;
}

@Injectable()
export class EpicFhirClient {
  private readonly logger = new Logger(EpicFhirClient.name);

  async getJson(base: string, token: string, path: string, signal?: AbortSignal): Promise<FhirResource> {
    const res = await this.send(base, token, 'GET', this.resolve(base, path), undefined, signal);
    return (await res.json()) as FhirResource;
  }

  /** Search with paging (same-origin only, capped). Returns non-OperationOutcome resources. */
  async searchAll(base: string, token: string, path: string, signal?: AbortSignal): Promise<FhirResource[]> {
    const origin = new URL(base).origin;
    const out: FhirResource[] = [];
    let next: string | undefined = this.resolve(base, path);
    for (let page = 0; next && page < PAGE_CAP; page++) {
      const res = await this.send(base, token, 'GET', next, undefined, signal);
      const body = (await res.json()) as {
        entry?: Array<{ resource?: FhirResource }>;
        link?: Array<{ relation?: string; url?: string }>;
      };
      for (const e of body.entry ?? []) {
        if (e.resource && e.resource.resourceType !== 'OperationOutcome') out.push(e.resource);
      }
      const nextUrl = body.link?.find((l) => l.relation === 'next')?.url;
      next = undefined;
      if (nextUrl) {
        try {
          if (new URL(nextUrl).origin === origin) next = nextUrl;
        } catch {
          // ignore invalid paging link
        }
      }
    }
    return out;
  }

  /** Creates a resource; returns its id. A 2xx without an id is an unknown outcome (the note may exist). */
  async create(base: string, token: string, resource: FhirResource, signal?: AbortSignal): Promise<string> {
    const type = resource.resourceType ?? '';
    const res = await this.send(base, token, 'POST', this.resolve(base, type), resource, signal);
    const body = (await res.json().catch(() => null)) as FhirResource | null;
    const fromLocation = res.headers.get('location')?.match(new RegExp(`${type}/([^/?]+)`))?.[1];
    const id = body?.id ?? fromLocation;
    if (!id) throw new EpicApiError('unknown', res.status);
    return id;
  }

  /** Reads a DocumentReference's content as plain text (inline data or same-origin Binary). */
  async getNoteText(base: string, token: string, doc: FhirResource, signal?: AbortSignal): Promise<NoteText> {
    const attachment = (
      doc.content as Array<{ attachment?: { contentType?: string; data?: string; url?: string } }>
    )?.[0]?.attachment;
    if (!attachment) return { text: null, contentType: null };
    let contentType = attachment.contentType ?? null;
    let data = attachment.data;
    if (!data && attachment.url) {
      const url = this.resolve(base, attachment.url);
      if (new URL(url).origin !== new URL(base).origin) return { text: null, contentType };
      const res = await this.send(base, token, 'GET', url, undefined, signal);
      const binary = (await res.json()) as { contentType?: string; data?: string };
      contentType = binary.contentType ?? contentType;
      data = binary.data;
    }
    if (!data) return { text: null, contentType };
    const decoded = Buffer.from(data, 'base64').toString('utf8');
    const ct = (contentType ?? '').toLowerCase();
    if (ct.startsWith('text/plain')) return { text: decoded, contentType };
    if (ct.startsWith('text/html')) return { text: htmlToText(decoded), contentType };
    return { text: null, contentType };
  }

  /** Absolute URL for a relative FHIR path, e.g. "Binary/abc" or "Patient/1". */
  private resolve(base: string, path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    return `${base}/${path.replace(/^\/+/, '')}`;
  }

  private async send(
    base: string,
    token: string,
    method: 'GET' | 'POST',
    url: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (new URL(url).origin !== new URL(base).origin) {
      // Never send the bearer token to another origin.
      throw new EpicApiError('refused');
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/fhir+json',
          ...(body ? { 'Content-Type': 'application/fhir+json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: anySignal([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])]),
      });
    } catch (err) {
      this.logger.warn(`Epic ${method} failed: ${err instanceof Error ? err.name : 'error'}`);
      throw new EpicApiError('unknown');
    }
    if (res.ok) return res;
    if (res.status === 401) throw new EpicSignInRequiredError();
    this.logger.warn(`Epic ${method} returned HTTP ${res.status}`);
    if (res.status === 404) throw new EpicApiError('not_found', res.status);
    if (res.status >= 500) throw new EpicApiError('unknown', res.status);
    throw new EpicApiError('refused', res.status);
  }
}

/** AbortSignal.any with a fallback for runtimes that lack it. */
export function anySignal(signals: AbortSignal[]): AbortSignal {
  const anyFn = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (anyFn) return anyFn(signals);
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}
