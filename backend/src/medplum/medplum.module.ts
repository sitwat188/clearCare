import { Module } from '@nestjs/common';
import { FastenModule } from '../fasten/fasten.module';
import { MedplumService } from './medplum.service';
import { MedplumController } from './medplum.controller';
import { MedplumImportService } from './medplum-import.service';
import { MedplumImportController } from './medplum-import.controller';

/** Medplum FHIR: clinician browsing endpoints, plus the patient import (reuses the shared health-data ingest). */
@Module({
  imports: [FastenModule],
  providers: [MedplumService, MedplumImportService],
  controllers: [MedplumController, MedplumImportController],
  exports: [MedplumService],
})
export class MedplumModule {}
