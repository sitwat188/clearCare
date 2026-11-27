/**
 * Callback after Epic MyChart sign-in (SMART on FHIR).
 * Epic redirects here with ?code&state (or ?error). The code and state are sent to the backend once,
 * which exchanges the code and imports the patient's records; the page then returns to Health connections.
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Box, Typography, CircularProgress, Alert, Button, Stack } from '@mui/material';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { healthConnectionsService } from '../../services/healthConnectionsService';
import { ROUTES } from '../../config/routes';
import type { EpicConnectResult } from '../../types/health-connections.types';

type Status = 'loading' | 'success' | 'pending' | 'error';

/** Fixed messages for OAuth errors Epic can return; the query string is never displayed as-is. */
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'MyChart sign-in was cancelled, so nothing was imported.',
};
const GENERIC_ERROR = 'MyChart sign-in could not be completed. Please try connecting again.';

function apiErrorMessage(err: unknown): string {
  if (isAxiosError(err)) {
    const message = (err.response?.data as { message?: unknown } | undefined)?.message;
    if (typeof message === 'string' && message.trim()) return message;
    if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
  }
  return GENERIC_ERROR;
}

function summarize(result: EpicConnectResult): string {
  const c = result.counts;
  const parts = [
    `${c.observations} labs & vitals`,
    `${c.medications} medications`,
    `${c.conditions} conditions`,
    `${c.allergies} allergies`,
    `${c.immunizations} immunizations`,
    `${c.encounters} visits`,
    `${c.notes ?? 0} notes`,
  ];
  return `Imported ${parts.join(', ')}.`;
}

const EpicMyChartCallbackPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<Status>('loading');
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<EpicConnectResult | null>(null);
  // Captured once: the effect re-runs under StrictMode and after the query string is removed below.
  const captured = useRef<{ code: string | null; state: string | null; error: string | null } | null>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (captured.current) return;
    captured.current = {
      code: searchParams.get('code'),
      state: searchParams.get('state'),
      error: searchParams.get('error'),
    };
    const { code, state, error } = captured.current;

    // Remove code/state from the address bar so a refresh can't resubmit them.
    navigate(ROUTES.PATIENT.HEALTH_CONNECTIONS_EPIC_CALLBACK, { replace: true });

    if (error) {
      setStatus('error');
      setMessage(OAUTH_ERROR_MESSAGES[error] ?? GENERIC_ERROR);
      return;
    }
    if (!code || !state) {
      setStatus('error');
      setMessage('Missing sign-in information. Please connect MyChart again from Health connections.');
      return;
    }

    healthConnectionsService
      .completeEpicConnect(code, state)
      .then((res) => {
        setResult(res);
        setStatus('success');
        setMessage(summarize(res));
      })
      .catch((err: unknown) => {
        if (isAxiosError(err) && err.code === 'ECONNABORTED') {
          // The backend may still be importing; the data will appear on Health connections.
          setStatus('pending');
          setMessage('Your records may still be importing. Check Health connections in a minute.');
          return;
        }
        setStatus('error');
        setMessage(apiErrorMessage(err));
      })
      .finally(() => {
        void queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
        void queryClient.invalidateQueries({ queryKey: ['health-data-me'] });
      });
  }, [searchParams, navigate, queryClient]);

  const goBack = () => navigate(ROUTES.PATIENT.HEALTH_CONNECTIONS, { replace: true });

  const tryAgain = async () => {
    setRetrying(true);
    try {
      window.location.assign(await healthConnectionsService.getEpicAuthorizeUrl());
    } catch (err) {
      setRetrying(false);
      setMessage(apiErrorMessage(err));
    }
  };

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '60vh',
        px: 2,
        textAlign: 'center',
      }}
    >
      {status === 'loading' && (
        <>
          <CircularProgress size={48} sx={{ mb: 2 }} />
          <Typography variant="body1" color="text.secondary">
            Importing your records from MyChart…
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            This can take up to a minute. Please keep this page open.
          </Typography>
        </>
      )}

      {status === 'success' && result && (
        <Stack spacing={2} sx={{ maxWidth: 520, width: '100%' }}>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>
            MyChart connected
          </Typography>
          <Alert severity="success">{message}</Alert>
          {result.identityMismatch && (
            <Alert severity="warning">
              The MyChart account's name or date of birth doesn't match your profile. This is allowed only in the
              test environment.
            </Alert>
          )}
          {result.unavailable.length > 0 && (
            <Alert severity="info">
              Not shared by this health system: {result.unavailable.join(', ')}.
            </Alert>
          )}
          {result.partial.length > 0 && (
            <Alert severity="info">Some records may be missing for: {result.partial.join(', ')}.</Alert>
          )}
          <Box>
            <Button variant="contained" onClick={goBack}>
              View my health records
            </Button>
          </Box>
        </Stack>
      )}

      {status === 'pending' && (
        <Stack spacing={2} sx={{ maxWidth: 520, width: '100%' }}>
          <Alert severity="info">{message}</Alert>
          <Box>
            <Button variant="contained" onClick={goBack}>
              Go to Health connections
            </Button>
          </Box>
        </Stack>
      )}

      {status === 'error' && (
        <Stack spacing={2} sx={{ maxWidth: 520, width: '100%' }}>
          <Alert severity="error">{message}</Alert>
          <Stack direction="row" spacing={1} justifyContent="center">
            <Button variant="contained" onClick={tryAgain} disabled={retrying}>
              {retrying ? 'Opening MyChart…' : 'Try again'}
            </Button>
            <Button variant="text" onClick={goBack}>
              Back to Health connections
            </Button>
          </Stack>
        </Stack>
      )}
    </Box>
  );
};

export default EpicMyChartCallbackPage;
