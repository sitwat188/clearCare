import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

const EPIC_ID = /^[A-Za-z0-9.-]{1,128}$/;

export class LinkEpicPatientDto {
  @IsString()
  @Matches(EPIC_ID)
  epicPatientId: string;
}

export class SendEpicNoteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  @Matches(EPIC_ID)
  encounterId: string;
}

export class EpicAuthorizeQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(256)
  returnTo?: string;
}
