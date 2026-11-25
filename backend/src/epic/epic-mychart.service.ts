/**
 * Epic MyChart connection for the signed-in patient (SMART on FHIR standalone patient launch).
 *
 * Flow: startConnect → (patient signs in to MyChart) → completeConnect.
 * The access token is used only within completeConnect and is never stored. Records are fetched in full,
 * the identity is checked, and only then are they ingested through the shared FHIR ingest (replace-all
 * per connection), so a failed or mismatched sync never removes previously imported data.
 */
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { HealthConnectionsService, EPIC_SOURCE } from '../fasten/health-connections.service';
import { FastenEhiIngestService, HealthIngestCounts } from '../fasten/fasten-ehi-ingest.service';
import { EpicSmartService, EpicTokenExchangeError, SmartTokenResponse } from './epic-smart.service';
import { EpicFetchError, EpicFhirService, EpicPatientRecords, FhirResourceLike } from './epic-fhir.service';

const SESSION_TTL_MS = 10 * 60 * 1000;
/** Fixed, PHI-free text stored on the connection and shown to patients/providers. */
const SYNC_FAILED_MESSAGE = 'MyChart sync failed. Sign in to MyChart again to retry.';

export interface EpicConnectResult {
  connection: {
    id: string;
    orgConnectionId: string;
    source: string;
    sourceName?: string;
    lastSyncedAt?: string;
  };
  counts: HealthIngestCounts;
  /** Data types the Epic app is not authorized to read. */
  unavailable: string[];
  /** Data types Epic returned only partially. */
  partial: string[];
  /** True when the MyChart identity did not match the profile but import was allowed (sandbox/dev only). */
  identityMismatch: boolean;
}

@Injectable()
export class EpicMyChartService {
  private readonly logger = new Logger(EpicMyChartService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly encryption: EncryptionService,
    private readonly healthConnections: HealthConnectionsService,
    private readonly ingest: FastenEhiIngestService,
    private readonly smart: EpicSmartService,
    private readonly fhir: EpicFhirService,
  ) {}

  /** Creates a single-use sign-in session and returns the MyChart authorize URL. */
  async startConnect(userId: string, role: string): Promise<{ url: string }> {
    await this.healthConnections.getPatientForCurrentUser(userId, role);
    if (!this.smart.isConfigured()) {
      throw new ServiceUnavailableException('MyChart connection is not configured.');
    }
    const now = new Date();
    await this.prisma.epicAuthSession.deleteMany({
      where: { OR: [{ expiresAt: { lt: now } }, { usedAt: { not: null } }] },
    });
    const { state, verifier, challenge } = this.smart.createPkce();
    await this.prisma.epicAuthSession.create({
      data: {
        state,
        codeVerifier: this.encryption.encrypt(verifier),
        userId,
        purpose: 'patient',
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      },
    });
    return { url: await this.smart.buildAuthorizeUrl(state, challenge) };
  }

  /** Completes sign-in: consumes the session, exchanges the code, fetches records, checks identity, ingests. */
  async completeConnect(userId: string, role: string, code: string, state: string): Promise<EpicConnectResult> {
    const patient = await this.healthConnections.getPatientForCurrentUser(userId, role);

    // 1. Consume the session atomically: one use, this user only, not expired.
    const now = new Date();
    const consumed = await this.prisma.epicAuthSession.updateMany({
      // purpose: a clinician (Hyperspace) sign-in session can never complete a patient import.
      where: { state, userId, purpose: 'patient', usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('This sign-in link has expired or was already used. Please connect again.');
    }
    const session = await this.prisma.epicAuthSession.findUnique({ where: { state } });
    const verifier = session ? this.encryption.decrypt(session.codeVerifier) : '';
    if (!verifier) {
      throw new BadRequestException('This sign-in link has expired or was already used. Please connect again.');
    }

    // 2. Exchange the code (token stays in memory for this request only).
    let token: SmartTokenResponse;
    try {
      token = await this.smart.exchangeCode(code, verifier);
    } catch (err) {
      if (err instanceof EpicTokenExchangeError) throw new BadGatewayException(err.message);
      throw err;
    }
    const epicPatientId = token.patient?.trim();
    if (!epicPatientId) {
      throw new BadRequestException('MyChart did not return a patient. Check that the Epic app audience is Patients.');
    }

    const fhirBaseUrl = this.smart.fhirBaseUrl;
    const orgConnectionId = this.connectionKey(fhirBaseUrl, epicPatientId);

    // 3. Fetch everything before touching stored data.
    let records: EpicPatientRecords;
    try {
      records = await this.fhir.fetchPatientRecords(fhirBaseUrl, token.access_token, epicPatientId);
    } catch (err) {
      if (err instanceof EpicFetchError) {
        await this.markFailed(patient.id, orgConnectionId);
        throw new BadGatewayException(`${err.message} Your existing records were not changed.`);
      }
      throw err;
    }

    // 4. Identity check before ingest: don't import someone else's records into this profile.
    const identityMismatch = !(await this.identityMatches(patient, records.patient));
    if (identityMismatch) {
      if (this.config.get<string>('EPIC_ALLOW_IDENTITY_MISMATCH') !== 'true') {
        throw new ConflictException(
          records.patient
            ? "The MyChart account doesn't match your profile (name or date of birth). Nothing was imported."
            : "MyChart didn't share your patient details, so your identity couldn't be confirmed. Nothing was imported.",
        );
      }
      this.logger.warn('Epic identity mismatch allowed by EPIC_ALLOW_IDENTITY_MISMATCH (sandbox/dev only).');
    }

    // 5. Create or update the connection (opaque key; raw Epic id kept server-side only).
    const sourceName = this.smart.isSandbox() ? 'Epic MyChart (Sandbox)' : 'Epic MyChart';
    const connection = await this.upsertConnection(patient.id, orgConnectionId, epicPatientId, fhirBaseUrl, sourceName);

    // 6. Ingest (replace-all for this connection, serialized per connection).
    let counts: HealthIngestCounts;
    try {
      const ndjson = records.resources.map((r: FhirResourceLike) => JSON.stringify(r)).join('\n');
      counts = await this.ingest.ingestNdjson(ndjson, connection.id, patient.id);
    } catch (err) {
      this.logger.error(
        `Epic ingest failed for connection=${connection.id}: ${err instanceof Error ? err.message : err}`,
      );
      await this.markFailed(patient.id, orgConnectionId);
      throw new InternalServerErrorException('Your MyChart records could not be saved. Please try again.');
    }

    // 7. Record success.
    const updated = await this.prisma.patientHealthConnection.update({
      where: { id: connection.id },
      data: { lastSyncedAt: new Date(), lastExportFailureReason: null },
    });
    this.logger.log(
      `Epic MyChart sync ok: connection=${connection.id} counts=${JSON.stringify(counts)} ` +
        `unavailable=[${records.unavailable.join(', ')}] partial=[${records.partial.join(', ')}]`,
    );

    return {
      connection: {
        id: updated.id,
        orgConnectionId: updated.orgConnectionId,
        source: updated.source,
        sourceName: updated.sourceName ?? undefined,
        lastSyncedAt: updated.lastSyncedAt?.toISOString(),
      },
      counts,
      unavailable: records.unavailable,
      partial: records.partial,
      identityMismatch,
    };
  }

  /** Deterministic but opaque connection key: the Epic patient id never appears in URLs or responses. */
  private connectionKey(fhirBaseUrl: string, epicPatientId: string): string {
    const host = new URL(fhirBaseUrl).host.toLowerCase();
    return `epic:${createHash('sha256').update(`${host}:${epicPatientId}`).digest('hex').slice(0, 32)}`;
  }

  private async upsertConnection(
    patientId: string,
    orgConnectionId: string,
    externalPatientId: string,
    fhirBaseUrl: string,
    sourceName: string,
  ) {
    const args = {
      where: { patientId_orgConnectionId: { patientId, orgConnectionId } },
      create: { patientId, orgConnectionId, source: EPIC_SOURCE, externalPatientId, fhirBaseUrl, sourceName },
      update: { source: EPIC_SOURCE, externalPatientId, fhirBaseUrl, sourceName },
    };
    try {
      return await this.prisma.patientHealthConnection.upsert(args);
    } catch (err) {
      // Two first-time syncs racing: the loser hits the unique constraint; the row now exists, so retry once.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return this.prisma.patientHealthConnection.upsert(args);
      }
      throw err;
    }
  }

  private async markFailed(patientId: string, orgConnectionId: string): Promise<void> {
    await this.prisma.patientHealthConnection.updateMany({
      where: { patientId, orgConnectionId, source: EPIC_SOURCE },
      data: { lastExportFailureReason: SYNC_FAILED_MESSAGE },
    });
  }

  /**
   * Compares the Epic Patient's birth date and family name with the ClearCare+ profile.
   * Fields that are missing on either side are not counted as a mismatch; any present field must match.
   */
  private async identityMatches(
    patient: { userId: string; dateOfBirth: string },
    epicPatient: FhirResourceLike | null,
  ): Promise<boolean> {
    if (!epicPatient) return false;
    const user = await this.prisma.user.findUnique({ where: { id: patient.userId }, select: { lastName: true } });

    const profileDob = this.normalizeDate(this.encryption.decrypt(patient.dateOfBirth));
    const epicDob = this.normalizeDate(typeof epicPatient.birthDate === 'string' ? epicPatient.birthDate : '');
    if (profileDob && epicDob && profileDob !== epicDob) return false;

    const profileLast = this.normalizeName(this.encryption.decrypt(user?.lastName ?? ''));
    const names = (epicPatient.name as Array<{ family?: string }> | undefined) ?? [];
    const epicFamilies = names.map((n) => this.normalizeName(n.family ?? '')).filter(Boolean);
    if (profileLast && epicFamilies.length && !epicFamilies.includes(profileLast)) return false;

    // Require at least one field to have been compared.
    return !!((profileDob && epicDob) || (profileLast && epicFamilies.length));
  }

  private normalizeDate(value: string): string {
    const v = value.trim();
    if (!v) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
    const d = new Date(v);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }

  private normalizeName(value: string): string {
    return value
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z]/gi, '')
      .toLowerCase();
  }
}
