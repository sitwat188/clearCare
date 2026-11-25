/**
 * Provider sign-in to Epic (Hyperspace) with the Clinicians-audience app.
 * The access token is kept server-side, encrypted, until it expires (~1h; Epic gives this public
 * client no refresh token). It is never sent to the browser.
 */
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { EpicSmartService, EpicTokenExchangeError, SmartTokenResponse } from './epic-smart.service';
import { EpicSignInRequiredError } from './epic-fhir-client';

const SESSION_TTL_MS = 10 * 60 * 1000;
/** Treat the token as expired a minute early so a request never starts with a token about to lapse. */
const EXPIRY_MARGIN_MS = 60 * 1000;
const DEFAULT_RETURN_TO = '/provider/dashboard';
/** Only provider pages; no query strings, fragments or other origins (prevents open redirects). */
const RETURN_TO_PATTERN = /^\/provider\/[\w\-/]*$/;

export interface ClinicianToken {
  accessToken: string;
  fhirBaseUrl: string;
}

@Injectable()
export class EpicClinicianAuthService {
  private readonly logger = new Logger(EpicClinicianAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly smart: EpicSmartService,
  ) {}

  static safeReturnTo(value: string | undefined | null): string {
    const v = (value ?? '').trim();
    return RETURN_TO_PATTERN.test(v) && !v.includes('//') ? v : DEFAULT_RETURN_TO;
  }

  async startConnect(userId: string, returnTo?: string): Promise<{ url: string }> {
    if (!this.smart.isConfigured('clinician')) {
      throw new ServiceUnavailableException('Epic connection is not configured.');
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
        purpose: 'clinician',
        returnTo: EpicClinicianAuthService.safeReturnTo(returnTo),
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      },
    });
    return { url: await this.smart.buildAuthorizeUrl(state, challenge, 'clinician') };
  }

  async completeConnect(userId: string, code: string, state: string): Promise<{ returnTo: string; expiresAt: string }> {
    const now = new Date();
    // Single use, this user only, clinician sessions only, not expired.
    const consumed = await this.prisma.epicAuthSession.updateMany({
      where: { state, userId, purpose: 'clinician', usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    const session = consumed.count === 1 ? await this.prisma.epicAuthSession.findUnique({ where: { state } }) : null;
    const verifier = session ? this.encryption.decrypt(session.codeVerifier) : '';
    if (!session || !verifier) {
      throw new BadRequestException('This sign-in link has expired or was already used. Please connect again.');
    }

    let token: SmartTokenResponse;
    try {
      token = await this.smart.exchangeCode(code, verifier, 'clinician');
    } catch (err) {
      if (err instanceof EpicTokenExchangeError) throw new BadGatewayException(err.message);
      throw err;
    }

    const lifetimeMs = Math.max((token.expires_in ?? 3600) * 1000 - EXPIRY_MARGIN_MS, 60 * 1000);
    const expiresAt = new Date(Date.now() + lifetimeMs);
    const data = {
      accessToken: this.encryption.encrypt(token.access_token),
      scope: token.scope ?? '',
      fhirBaseUrl: this.smart.fhirBaseUrl,
      expiresAt,
    };
    const args = { where: { userId }, create: { userId, ...data }, update: data };
    try {
      await this.prisma.epicClinicianToken.upsert(args);
    } catch (err) {
      // Two callback tabs racing on the unique userId: the row now exists, so retry once.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        await this.prisma.epicClinicianToken.upsert(args);
      } else {
        throw err;
      }
    }
    return { returnTo: EpicClinicianAuthService.safeReturnTo(session.returnTo), expiresAt: expiresAt.toISOString() };
  }

  /** Never throws for a missing token: the UI uses this to decide whether to show "Connect to Epic". */
  async getStatus(userId: string): Promise<{ connected: boolean; expiresAt?: string; configured: boolean }> {
    const configured = this.smart.isConfigured('clinician');
    const row = await this.prisma.epicClinicianToken.findUnique({ where: { userId } });
    const valid = !!row && row.expiresAt > new Date() && row.fhirBaseUrl === this.smart.fhirBaseUrl;
    return valid
      ? { connected: true, expiresAt: row.expiresAt.toISOString(), configured }
      : { connected: false, configured };
  }

  async disconnect(userId: string): Promise<{ connected: false }> {
    await this.prisma.epicClinicianToken.deleteMany({ where: { userId } });
    return { connected: false };
  }

  /** The provider's usable token for this Epic server, or EpicSignInRequiredError. */
  async requireToken(userId: string): Promise<ClinicianToken> {
    const row = await this.prisma.epicClinicianToken.findUnique({ where: { userId } });
    const fhirBaseUrl = this.smart.fhirBaseUrl;
    if (!row || row.expiresAt <= new Date() || row.fhirBaseUrl !== fhirBaseUrl) {
      if (row) await this.prisma.epicClinicianToken.deleteMany({ where: { userId } });
      throw new EpicSignInRequiredError();
    }
    const accessToken = this.encryption.decrypt(row.accessToken);
    if (!accessToken) throw new EpicSignInRequiredError();
    return { accessToken, fhirBaseUrl };
  }

  /** The token was rejected by Epic (revoked/expired early): forget it so the next action asks to sign in. */
  async forget(userId: string): Promise<void> {
    await this.prisma.epicClinicianToken.deleteMany({ where: { userId } });
  }

  @Cron(CronExpression.EVERY_HOUR)
  async purgeExpired(): Promise<void> {
    try {
      const { count } = await this.prisma.epicClinicianToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
      if (count) this.logger.log(`Purged ${count} expired Epic clinician token(s)`);
    } catch (err) {
      this.logger.warn(`Epic token purge failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
