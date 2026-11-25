/**
 * Callback after provider sign-in to Epic (Hyperspace). Epic redirects here with ?code&state (or ?error).
 * The values are sent to the backend once; the provider then returns to the page they started from.
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, Box, Button, CircularProgress, Stack, Typography } from '@mui/material';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { epicClinicianService, epicErrorMessage } from '../../services/epicClinicianService';
import { ROUTES } from '../../config/routes';
import { useEpicSignIn } from '../../components/epic/useEpicSignIn';

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Epic sign-in was cancelled.',
};
const GENERIC_ERROR = 'Epic sign-in could not be completed. Please try again.';

const EpicClinicianCallbackPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { startSignIn, starting } = useEpicSignIn();
  const [error, setError] = useState<string | null>(null);
  // Captured once: the effect re-runs under StrictMode and after the query string is removed below.
  const captured = useRef<{ code: string | null; state: string | null; error: string | null } | null>(null);

  useEffect(() => {
    if (captured.current) return;
    captured.current = {
      code: searchParams.get('code'),
      state: searchParams.get('state'),
      error: searchParams.get('error'),
    };
    const { code, state, error: oauthError } = captured.current;
    navigate(ROUTES.PROVIDER.EPIC_CALLBACK, { replace: true });

    if (oauthError) {
      setError(OAUTH_ERROR_MESSAGES[oauthError] ?? GENERIC_ERROR);
      return;
    }
    if (!code || !state) {
      setError('Missing sign-in information. Please connect to Epic again.');
      return;
    }
    epicClinicianService
      .completeConnect(code, state)
      .then(({ returnTo }) => {
        void queryClient.invalidateQueries({ queryKey: ['epic-status'] });
        void queryClient.invalidateQueries({ queryKey: ['epic-summary'] });
        toast.success('Connected to Epic');
        navigate(returnTo || ROUTES.PROVIDER.DASHBOARD, { replace: true });
      })
      .catch((err: unknown) => setError(epicErrorMessage(err, GENERIC_ERROR)));
  }, [searchParams, navigate, queryClient]);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '60vh', px: 2 }}>
      {!error ? (
        <>
          <CircularProgress size={48} sx={{ mb: 2 }} />
          <Typography color="text.secondary">Connecting to Epic…</Typography>
        </>
      ) : (
        <Stack spacing={2} sx={{ maxWidth: 480, width: '100%' }}>
          <Alert severity="error">{error}</Alert>
          <Stack direction="row" spacing={1} justifyContent="center">
            <Button variant="contained" onClick={() => void startSignIn(ROUTES.PROVIDER.DASHBOARD)} disabled={starting}>
              {starting ? 'Opening Epic…' : 'Try again'}
            </Button>
            <Button onClick={() => navigate(ROUTES.PROVIDER.DASHBOARD, { replace: true })}>Back to dashboard</Button>
          </Stack>
        </Stack>
      )}
    </Box>
  );
};

export default EpicClinicianCallbackPage;
