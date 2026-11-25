import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { FastenModule } from '../fasten/fasten.module';
import { PatientsModule } from '../patients/patients.module';
import { InstructionsModule } from '../instructions/instructions.module';
import { EpicSmartService } from './epic-smart.service';
import { EpicFhirService } from './epic-fhir.service';
import { EpicMyChartService } from './epic-mychart.service';
import { EpicMyChartController } from './epic-mychart.controller';
import { EpicFhirClient } from './epic-fhir-client';
import { EpicClinicianAuthService } from './epic-clinician-auth.service';
import { EpicClinicalService } from './epic-clinical.service';
import { EpicClinicianController } from './epic-clinician.controller';

/**
 * Epic SMART on FHIR integration.
 * - Patient MyChart connection: imports records through the shared health-data ingest (FastenModule).
 * - Provider (Hyperspace) connection: link patients, send care instructions as clinical notes, read notes back.
 */
@Module({
  imports: [ConfigModule, PrismaModule, FastenModule, PatientsModule, InstructionsModule],
  controllers: [EpicMyChartController, EpicClinicianController],
  providers: [
    EpicSmartService,
    EpicFhirService,
    EpicMyChartService,
    EpicFhirClient,
    EpicClinicianAuthService,
    EpicClinicalService,
  ],
  exports: [EpicSmartService],
})
export class EpicModule {}
