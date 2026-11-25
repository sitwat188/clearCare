import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** Values Epic returned to the frontend callback page after MyChart sign-in. */
export class EpicCallbackDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  code: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  state: string;
}
