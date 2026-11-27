import { Controller, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { MedplumImportService } from './medplum-import.service';

/**
 * Patient: import their own records from Medplum.
 * POST /api/v1/patients/me/medplum/import → { connection, counts, unavailable, partial }
 */
@Controller('patients/me/medplum')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('patient')
export class MedplumImportController {
  constructor(private readonly medplumImport: MedplumImportService) {}

  /** Each import reads the whole record from Medplum, so it is rate-limited more tightly than other routes. */
  @Post('import')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async importMyRecords(@CurrentUser('id') userId: string, @CurrentUser('role') role: string) {
    return this.medplumImport.importForCurrentUser(userId, role);
  }
}
