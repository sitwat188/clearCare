import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { EpicMyChartService } from './epic-mychart.service';
import { EpicCallbackDto } from './dto/epic-callback.dto';

/**
 * Patient: connect Epic MyChart.
 * GET  /api/v1/patients/me/epic/authorize-url  → { url } to send the browser to (same tab)
 * POST /api/v1/patients/me/epic/callback       → { code, state } from the callback page; imports records
 */
@Controller('patients/me/epic')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('patient')
export class EpicMyChartController {
  constructor(private readonly myChart: EpicMyChartService) {}

  @Get('authorize-url')
  async getAuthorizeUrl(@CurrentUser('id') userId: string, @CurrentUser('role') role: string) {
    return this.myChart.startConnect(userId, role);
  }

  @Post('callback')
  async completeConnect(
    @CurrentUser('id') userId: string,
    @CurrentUser('role') role: string,
    @Body() dto: EpicCallbackDto,
  ) {
    return this.myChart.completeConnect(userId, role, dto.code, dto.state);
  }
}
