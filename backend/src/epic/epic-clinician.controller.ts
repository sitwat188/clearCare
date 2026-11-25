import { Body, Controller, Delete, Get, Param, Post, Query, Req, UseFilters, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { EpicClinicianAuthService } from './epic-clinician-auth.service';
import { EpicClinicalService } from './epic-clinical.service';
import { EpicErrorsFilter } from './epic-errors.filter';
import { EpicCallbackDto } from './dto/epic-callback.dto';
import { EpicAuthorizeQueryDto, LinkEpicPatientDto, SendEpicNoteDto } from './dto/epic-clinician.dto';

/**
 * Provider: Epic (Hyperspace) connection, patient linking, sending care instructions as clinical notes,
 * and reading Epic notes back. Provider-only; assignment to the patient is enforced in the service.
 * The 10/min "auth" throttler (meant for login routes) is skipped here; the default 100/min still applies.
 */
@Controller('providers')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('provider')
@SkipThrottle({ auth: true })
@UseFilters(EpicErrorsFilter)
export class EpicClinicianController {
  constructor(
    private readonly auth: EpicClinicianAuthService,
    private readonly clinical: EpicClinicalService,
  ) {}

  // ---- connection

  @Get('me/epic/status')
  getStatus(@CurrentUser('id') userId: string) {
    return this.auth.getStatus(userId);
  }

  @Get('me/epic/authorize-url')
  getAuthorizeUrl(@CurrentUser('id') userId: string, @Query() query: EpicAuthorizeQueryDto) {
    return this.auth.startConnect(userId, query.returnTo);
  }

  @Post('me/epic/callback')
  completeConnect(@CurrentUser('id') userId: string, @Body() dto: EpicCallbackDto) {
    return this.auth.completeConnect(userId, dto.code, dto.state);
  }

  @Delete('me/epic/session')
  disconnect(@CurrentUser('id') userId: string) {
    return this.auth.disconnect(userId);
  }

  // ---- patient

  @Get('patients/:patientId/epic-summary')
  getSummary(@Param('patientId') patientId: string, @CurrentUser('id') userId: string) {
    return this.clinical.getSummary(patientId, userId);
  }

  @Get('patients/:patientId/epic-link/candidates')
  searchCandidates(@Param('patientId') patientId: string, @CurrentUser('id') userId: string) {
    return this.clinical.searchCandidates(patientId, userId);
  }

  @Post('patients/:patientId/epic-link')
  link(@Param('patientId') patientId: string, @CurrentUser('id') userId: string, @Body() dto: LinkEpicPatientDto) {
    return this.clinical.link(patientId, userId, dto.epicPatientId);
  }

  @Delete('patients/:patientId/epic-link')
  unlink(@Param('patientId') patientId: string, @CurrentUser('id') userId: string) {
    return this.clinical.unlink(patientId, userId);
  }

  @Get('patients/:patientId/epic-encounters')
  listEncounters(@Param('patientId') patientId: string, @CurrentUser('id') userId: string) {
    return this.clinical.listEncounters(patientId, userId);
  }

  @Get('patients/:patientId/epic-notes')
  listEpicNotes(@Param('patientId') patientId: string, @CurrentUser('id') userId: string) {
    return this.clinical.listEpicNotes(patientId, userId);
  }

  @Get('patients/:patientId/epic-notes/:documentReferenceId')
  getEpicNoteText(
    @Param('patientId') patientId: string,
    @Param('documentReferenceId') documentReferenceId: string,
    @CurrentUser('id') userId: string,
    @Req() req: Request,
  ) {
    const ipAddress = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'unknown';
    return this.clinical.getEpicNoteText(patientId, userId, documentReferenceId, { ipAddress, userAgent });
  }

  // ---- instruction → Epic note

  @Get('instructions/:id/epic-note/preview')
  previewNote(@Param('id') instructionId: string, @CurrentUser('id') userId: string) {
    return this.clinical.preview(instructionId, userId);
  }

  @Post('instructions/:id/epic-note')
  sendNote(@Param('id') instructionId: string, @CurrentUser('id') userId: string, @Body() dto: SendEpicNoteDto) {
    return this.clinical.send(instructionId, userId, dto.encounterId);
  }

  @Post('instructions/:id/epic-note/resolve')
  resolve(@Param('id') instructionId: string, @CurrentUser('id') userId: string) {
    return this.clinical.resolve(instructionId, userId);
  }
}
