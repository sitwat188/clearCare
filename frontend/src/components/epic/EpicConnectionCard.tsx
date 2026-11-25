/**
 * Provider Settings: Epic (Hyperspace) connection status with Connect / Disconnect.
 */
import { Box, Button, Card, CardContent, Chip, CircularProgress, Typography } from '@mui/material';
import { LocalHospital as EpicIcon } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { toast } from 'react-toastify';
import { epicClinicianService, epicErrorMessage } from '../../services/epicClinicianService';
import { useEpicSignIn } from './useEpicSignIn';

const EpicConnectionCard = () => {
  const queryClient = useQueryClient();
  const { startSignIn, starting } = useEpicSignIn();
  const { data: status, isLoading } = useQuery({
    queryKey: ['epic-status'],
    queryFn: () => epicClinicianService.getStatus(),
    retry: false,
  });
  const disconnect = useMutation({
    mutationFn: () => epicClinicianService.disconnect(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['epic-status'] });
      void queryClient.invalidateQueries({ queryKey: ['epic-summary'] });
      toast.success('Disconnected from Epic');
    },
    onError: (err) => toast.error(epicErrorMessage(err)),
  });

  return (
    <Card sx={{ height: '100%' }}>
      <CardContent>
        <Typography variant="h6" sx={{ fontWeight: 700, mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
          <EpicIcon fontSize="small" /> Epic
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Sign in to Epic to send care instructions to your patients&apos; Epic charts and read their Epic notes.
          The connection lasts about an hour.
        </Typography>
        {isLoading ? (
          <CircularProgress size={24} />
        ) : !status?.configured ? (
          <Typography variant="body2" color="text.secondary">
            Epic isn&apos;t set up for this environment.
          </Typography>
        ) : (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            {status.connected ? (
              <>
                <Chip
                  color="success"
                  size="small"
                  label={status.expiresAt ? `Connected until ${format(new Date(status.expiresAt), 'HH:mm')}` : 'Connected'}
                />
                <Button size="small" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
                  Disconnect
                </Button>
              </>
            ) : (
              <>
                <Chip size="small" label="Not connected" />
                <Button variant="contained" size="small" onClick={() => void startSignIn()} disabled={starting}>
                  {starting ? 'Opening Epic…' : 'Connect to Epic'}
                </Button>
              </>
            )}
          </Box>
        )}
      </CardContent>
    </Card>
  );
};

export default EpicConnectionCard;
