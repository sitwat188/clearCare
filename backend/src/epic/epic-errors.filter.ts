import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { EpicApiError, EpicSignInRequiredError } from './epic-fhir-client';

/** Code the frontend checks to start Epic sign-in (and return to the same page). */
export const EPIC_SIGN_IN_REQUIRED = 'EPIC_SIGN_IN_REQUIRED';

/**
 * Maps Epic errors to HTTP for the clinician controller.
 * Sign-in problems use 428, never 401: the frontend treats 401 as an expired ClearCare+ session and logs out.
 */
@Catch(EpicSignInRequiredError, EpicApiError)
export class EpicErrorsFilter implements ExceptionFilter {
  catch(exception: EpicSignInRequiredError | EpicApiError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof EpicSignInRequiredError) {
      res.status(HttpStatus.PRECONDITION_REQUIRED).json({
        statusCode: HttpStatus.PRECONDITION_REQUIRED,
        message: 'Sign in to Epic to continue.',
        code: EPIC_SIGN_IN_REQUIRED,
      });
      return;
    }
    const message =
      exception.kind === 'unknown'
        ? "Epic didn't respond. If you were sending a note, check the patient's Epic notes before trying again."
        : exception.kind === 'not_found'
          ? 'Epic could not find that record.'
          : 'Epic refused the request.';
    res.status(HttpStatus.BAD_GATEWAY).json({ statusCode: HttpStatus.BAD_GATEWAY, message });
  }
}
