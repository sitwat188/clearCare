/**
 * Provider patient page: the patient's Epic chart.
 * Connect to Epic → link the Epic record → send care instructions as clinical notes → read Epic notes back.
 * Loads only the summary on page load (no Epic calls); everything else loads when a dialog or section opens.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  List,
  ListItem,
  ListItemText,
  Radio,
  RadioGroup,
  Typography,
} from '@mui/material';
import { ExpandMore as ExpandMoreIcon, LocalHospital as EpicIcon } from '@mui/icons-material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { toast } from 'react-toastify';
import {
  epicClinicianService,
  epicErrorMessage,
  isEpicSignInRequired,
} from '../../services/epicClinicianService';
import type { EpicInstructionState, EpicNoteSummary, EpicSummaryInstruction } from '../../types/epic.types';
import { useEpicSignIn } from './useEpicSignIn';

const fmtDate = (iso: string | null | undefined, withTime = false) =>
  iso ? format(new Date(iso), withTime ? 'MMM d, yyyy HH:mm' : 'MMM d, yyyy') : '—';

const STATE_CHIPS: Record<EpicInstructionState, { label: string; color: 'default' | 'success' | 'warning' | 'error' | 'info' }> = {
  not_sent: { label: 'Not in Epic', color: 'default' },
  in_progress: { label: 'Sending…', color: 'info' },
  unknown: { label: 'Unconfirmed', color: 'warning' },
  current: { label: 'In Epic', color: 'success' },
  out_of_date: { label: 'In Epic · out of date', color: 'warning' },
  deleted_in_epic: { label: 'Deleted here · still in Epic', color: 'warning' },
  failed: { label: 'Send failed', color: 'error' },
};

const EpicChartCard = ({ patientId }: { patientId: string }) => {
  const queryClient = useQueryClient();
  const { startSignIn, starting } = useEpicSignIn();
  const [signInNeeded, setSignInNeeded] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [sendFor, setSendFor] = useState<EpicSummaryInstruction | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [viewNote, setViewNote] = useState<EpicNoteSummary | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);

  const summaryKey = ['epic-summary', patientId];
  const { data: summary, isLoading } = useQuery({
    queryKey: summaryKey,
    queryFn: () => epicClinicianService.getSummary(patientId),
    retry: false,
  });

  /** Shared error handling: a 428 means "sign in to Epic again" (never logs out of ClearCare+). */
  const onEpicError = (err: unknown) => {
    if (isEpicSignInRequired(err)) {
      setSignInNeeded(true);
      void queryClient.invalidateQueries({ queryKey: summaryKey });
      void queryClient.invalidateQueries({ queryKey: ['epic-status'] });
      toast.info('Your Epic sign-in has expired. Sign in to Epic to continue.');
      return;
    }
    toast.error(epicErrorMessage(err));
  };
  const refreshSummary = () => void queryClient.invalidateQueries({ queryKey: summaryKey });

  const unlink = useMutation({
    mutationFn: () => epicClinicianService.unlink(patientId),
    onSuccess: () => {
      toast.success('Epic record unlinked');
      refreshSummary();
    },
    onError: onEpicError,
  });
  const resolve = useMutation({
    mutationFn: (instructionId: string) => epicClinicianService.resolve(instructionId),
    onSuccess: () => {
      toast.success('Checked Epic and updated the status');
      refreshSummary();
    },
    onError: onEpicError,
  });

  if (isLoading) {
    return (
      <Card sx={{ mt: 3 }}>
        <CardContent>
          <CircularProgress size={24} />
        </CardContent>
      </Card>
    );
  }
  if (!summary || !summary.connection.configured) return null;

  const connected = summary.connection.connected && !signInNeeded;
  const visible = summary.instructions.filter((i) => !i.deleted || i.epicState === 'deleted_in_epic');

  return (
    <Card sx={{ mt: 3 }}>
      <CardContent>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 2 }}>
          <Typography variant="h6" sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
            <EpicIcon fontSize="small" /> Epic chart
          </Typography>
          {connected ? (
            <Chip
              size="small"
              color="success"
              label={
                summary.connection.expiresAt
                  ? `Connected to Epic until ${format(new Date(summary.connection.expiresAt), 'HH:mm')}`
                  : 'Connected to Epic'
              }
            />
          ) : (
            <Button variant="contained" size="small" onClick={() => void startSignIn()} disabled={starting}>
              {starting ? 'Opening Epic…' : 'Sign in to Epic'}
            </Button>
          )}
        </Box>

        {/* Patient link */}
        {summary.link ? (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 2 }}>
            <Chip size="small" variant="outlined" color="success" label="Linked to Epic record" />
            <Typography variant="caption" color="text.secondary">
              since {fmtDate(summary.link.linkedAt)}
            </Typography>
            <Button size="small" onClick={() => unlink.mutate()} disabled={unlink.isPending}>
              Unlink
            </Button>
          </Box>
        ) : (
          <Alert
            severity="info"
            sx={{ mb: 2 }}
            action={
              <Button size="small" onClick={() => (connected ? setLinkOpen(true) : void startSignIn())} disabled={starting}>
                {connected ? 'Link Epic record' : 'Sign in first'}
              </Button>
            }
          >
            Link this patient to their Epic record to send care instructions to their Epic chart.
          </Alert>
        )}

        {/* Instructions */}
        {summary.link && (
          <>
            <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
              Care instructions
            </Typography>
            {visible.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                No care instructions for this patient yet.
              </Typography>
            ) : (
              <List dense disablePadding sx={{ bgcolor: 'action.hover', borderRadius: 1, mb: 2 }}>
                {visible.map((i) => {
                  const chip = STATE_CHIPS[i.epicState];
                  const canSend = (i.epicState === 'not_sent' || i.epicState === 'failed') && !i.deleted;
                  return (
                    <Box key={i.instructionId}>
                      <ListItem sx={{ py: 1, flexWrap: 'wrap', gap: 1 }}>
                        <ListItemText
                          primary={i.title}
                          secondary={
                            i.epicState === 'out_of_date'
                              ? "Edited after it was sent. Epic doesn't allow changing the note; add an addendum in Epic."
                              : i.epicState === 'unknown'
                                ? "Epic didn't confirm the last send. Check the Epic notes below, then resolve."
                                : i.epicState === 'failed'
                                  ? i.history[i.history.length - 1]?.failureReason ?? undefined
                                  : undefined
                          }
                          primaryTypographyProps={{ variant: 'body2', fontWeight: 600 }}
                          secondaryTypographyProps={{ variant: 'caption' }}
                          sx={{ flex: '1 1 240px', minWidth: 0 }}
                        />
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                          <Chip size="small" label={chip.label} color={chip.color} variant="outlined" />
                          {canSend && (
                            <Button
                              size="small"
                              variant="outlined"
                              onClick={() => (connected ? setSendFor(i) : void startSignIn())}
                              disabled={starting}
                            >
                              {i.epicState === 'failed' ? 'Retry' : 'Send to Epic'}
                            </Button>
                          )}
                          {i.epicState === 'unknown' && (
                            <Button
                              size="small"
                              variant="outlined"
                              onClick={() => (connected ? resolve.mutate(i.instructionId) : void startSignIn())}
                              disabled={resolve.isPending || starting}
                            >
                              Check Epic &amp; resolve
                            </Button>
                          )}
                          {i.history.length > 0 && (
                            <Button size="small" onClick={() => setHistoryFor(historyFor === i.instructionId ? null : i.instructionId)}>
                              History
                            </Button>
                          )}
                        </Box>
                      </ListItem>
                      <Collapse in={historyFor === i.instructionId} unmountOnExit>
                        <Box sx={{ px: 2, pb: 1 }}>
                          {i.history
                            .slice()
                            .reverse()
                            .map((h) => (
                              <Typography key={h.id} variant="caption" display="block" color="text.secondary">
                                {fmtDate(h.createdAt, true)} · version {h.instructionVersion} ·{' '}
                                {h.status === 'done' ? 'Sent' : h.status === 'pending' ? 'Pending' : 'Failed'}
                                {h.byMe ? ' · by you' : ''}
                                {h.failureReason ? ` · ${h.failureReason}` : ''}
                              </Typography>
                            ))}
                        </Box>
                      </Collapse>
                    </Box>
                  );
                })}
              </List>
            )}

            {/* Read-back */}
            <Accordion
              expanded={notesOpen}
              onChange={(_, open) => setNotesOpen(open)}
              disableGutters
              elevation={0}
              sx={{ border: 1, borderColor: 'divider', borderRadius: 1, '&:before': { display: 'none' } }}
            >
              <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                  Epic notes
                </Typography>
              </AccordionSummary>
              <AccordionDetails>
                {notesOpen && connected ? (
                  <EpicNotesList patientId={patientId} onView={setViewNote} onError={onEpicError} />
                ) : !connected ? (
                  <Button size="small" onClick={() => void startSignIn()} disabled={starting}>
                    Sign in to Epic to see notes
                  </Button>
                ) : null}
              </AccordionDetails>
            </Accordion>
          </>
        )}
      </CardContent>

      {linkOpen && (
        <LinkDialog
          patientId={patientId}
          onClose={() => setLinkOpen(false)}
          onLinked={() => {
            setLinkOpen(false);
            refreshSummary();
          }}
          onError={onEpicError}
        />
      )}
      {sendFor && (
        <SendDialog
          patientId={patientId}
          instruction={sendFor}
          onClose={() => setSendFor(null)}
          onDone={() => {
            setSendFor(null);
            refreshSummary();
            void queryClient.invalidateQueries({ queryKey: ['epic-notes', patientId] });
          }}
          onError={(err) => {
            refreshSummary();
            onEpicError(err);
          }}
        />
      )}
      {viewNote && <NoteDialog patientId={patientId} note={viewNote} onClose={() => setViewNote(null)} onError={onEpicError} />}
    </Card>
  );
};

// ---------------------------------------------------------------- dialogs and sections

function LinkDialog(props: { patientId: string; onClose: () => void; onLinked: () => void; onError: (e: unknown) => void }) {
  const { patientId, onClose, onLinked, onError } = props;
  const [selected, setSelected] = useState('');
  const { data: candidates, isLoading, error } = useQuery({
    queryKey: ['epic-candidates', patientId],
    queryFn: () => epicClinicianService.getCandidates(patientId),
    retry: false,
    gcTime: 0,
  });
  const link = useMutation({
    mutationFn: () => epicClinicianService.link(patientId, selected),
    onSuccess: () => {
      toast.success('Linked to Epic record');
      onLinked();
    },
    onError,
  });
  useEffect(() => {
    if (error && isEpicSignInRequired(error)) {
      onError(error);
      onClose();
    }
  }, [error, onError, onClose]);

  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Link Epic record</DialogTitle>
      <DialogContent dividers>
        {isLoading ? (
          <CircularProgress size={24} />
        ) : error ? (
          <Alert severity="error">{epicErrorMessage(error)}</Alert>
        ) : !candidates?.length ? (
          <Alert severity="info">
            No Epic patient matches this patient&apos;s name and date of birth. Check the profile details and try again.
          </Alert>
        ) : (
          <>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              Matches by name and date of birth. Confirm the right person.
            </Typography>
            <RadioGroup value={selected} onChange={(e) => setSelected(e.target.value)}>
              {candidates.map((c) => (
                <FormControlLabel
                  key={c.epicPatientId}
                  value={c.epicPatientId}
                  control={<Radio />}
                  label={
                    <Box sx={{ py: 0.5 }}>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {c.name} {c.viaMyChart && <Chip size="small" color="success" label="Via patient's MyChart" sx={{ ml: 1 }} />}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {[c.birthDate && `DOB ${c.birthDate}`, c.gender, ...c.identifiers.map((i) => `${i.label} ${i.value}`)]
                          .filter(Boolean)
                          .join(' · ')}
                      </Typography>
                    </Box>
                  }
                />
              ))}
            </RadioGroup>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={!selected || link.isPending} onClick={() => link.mutate()}>
          {link.isPending ? 'Linking…' : 'Link'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function SendDialog(props: {
  patientId: string;
  instruction: EpicSummaryInstruction;
  onClose: () => void;
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const { patientId, instruction, onClose, onDone, onError } = props;
  const [encounterId, setEncounterId] = useState(instruction.lastEncounterId ?? '');
  const encounters = useQuery({
    queryKey: ['epic-encounters', patientId],
    queryFn: () => epicClinicianService.getEncounters(patientId),
    retry: false,
  });
  const preview = useQuery({
    queryKey: ['epic-note-preview', instruction.instructionId],
    queryFn: () => epicClinicianService.previewNote(instruction.instructionId),
    retry: false,
    gcTime: 0,
  });
  const send = useMutation({
    mutationFn: () => epicClinicianService.sendNote(instruction.instructionId, encounterId),
    onSuccess: () => {
      toast.success('Sent to the Epic chart');
      onDone();
    },
    onError,
  });
  const list = useMemo(() => encounters.data ?? [], [encounters.data]);
  useEffect(() => {
    // Default to the most recent visit (or the visit of the last failed attempt, set above).
    const first = list[0];
    if (!encounterId && first) setEncounterId(first.id);
  }, [encounterId, list]);
  useEffect(() => {
    const err = encounters.error ?? preview.error;
    if (err && isEpicSignInRequired(err)) {
      onError(err);
      onClose();
    }
  }, [encounters.error, preview.error, onError, onClose]);

  return (
    <Dialog open onClose={() => !send.isPending && onClose()} maxWidth="md" fullWidth>
      <DialogTitle>Send to Epic: {instruction.title}</DialogTitle>
      <DialogContent dividers>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
          Visit
        </Typography>
        {encounters.isLoading ? (
          <CircularProgress size={24} />
        ) : encounters.error ? (
          <Alert severity="error">{epicErrorMessage(encounters.error)}</Alert>
        ) : !list.length ? (
          <Alert severity="warning">No visits found in Epic for this patient. A note must be attached to a visit.</Alert>
        ) : (
          <RadioGroup value={encounterId} onChange={(e) => setEncounterId(e.target.value)} sx={{ mb: 2 }}>
            {list.map((v) => (
              <FormControlLabel
                key={v.id}
                value={v.id}
                control={<Radio size="small" />}
                label={
                  <Typography variant="body2">
                    {fmtDate(v.date)} · {v.type ?? 'Visit'}
                    {v.status ? ` · ${v.status}` : ''}
                  </Typography>
                }
              />
            ))}
          </RadioGroup>
        )}
        <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1 }}>
          Note preview
        </Typography>
        {preview.isLoading ? (
          <CircularProgress size={24} />
        ) : preview.error ? (
          <Alert severity="error">{epicErrorMessage(preview.error)}</Alert>
        ) : (
          <Box
            component="pre"
            sx={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, bgcolor: 'action.hover', p: 1.5, borderRadius: 1, m: 0 }}
          >
            {preview.data}
          </Box>
        )}
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
          Epic doesn&apos;t allow changing or removing this note after it&apos;s sent. Later changes need an addendum in Epic.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={send.isPending}>
          Cancel
        </Button>
        <Button variant="contained" disabled={!encounterId || !preview.data || send.isPending} onClick={() => send.mutate()}>
          {send.isPending ? 'Sending…' : 'Send to Epic'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function EpicNotesList(props: { patientId: string; onView: (n: EpicNoteSummary) => void; onError: (e: unknown) => void }) {
  const { patientId, onView, onError } = props;
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['epic-notes', patientId],
    queryFn: () => epicClinicianService.getNotes(patientId),
    retry: false,
  });
  useEffect(() => {
    if (error && isEpicSignInRequired(error)) onError(error);
  }, [error, onError]);
  if (error && isEpicSignInRequired(error)) return null;
  if (isLoading) return <CircularProgress size={24} />;
  if (error) return <Alert severity="error">{epicErrorMessage(error)}</Alert>;
  return (
    <Box>
      <Button size="small" onClick={() => void refetch()} disabled={isFetching} sx={{ mb: 1 }}>
        {isFetching ? 'Refreshing…' : 'Refresh'}
      </Button>
      {!data?.length ? (
        <Typography variant="body2" color="text.secondary">
          No clinical notes in Epic for this patient.
        </Typography>
      ) : (
        <List dense disablePadding>
          {data.map((n) => (
            <ListItem
              key={n.id}
              divider
              secondaryAction={
                <Button size="small" onClick={() => onView(n)}>
                  View
                </Button>
              }
            >
              <ListItemText
                primary={
                  <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ textDecoration: n.status === 'entered-in-error' ? 'line-through' : undefined }}>{n.type}</span>
                    {n.fromClearCare && <Chip size="small" color="primary" variant="outlined" label="From ClearCare+" />}
                  </Box>
                }
                secondary={[fmtDate(n.date, true), n.author, n.docStatus].filter(Boolean).join(' · ')}
                primaryTypographyProps={{ variant: 'body2' }}
                secondaryTypographyProps={{ variant: 'caption' }}
              />
            </ListItem>
          ))}
        </List>
      )}
    </Box>
  );
}

function NoteDialog(props: { patientId: string; note: EpicNoteSummary; onClose: () => void; onError: (e: unknown) => void }) {
  const { patientId, note, onClose, onError } = props;
  const { data, isLoading, error } = useQuery({
    queryKey: ['epic-note-text', patientId, note.id],
    queryFn: () => epicClinicianService.getNoteText(patientId, note.id),
    retry: false,
    gcTime: 0,
  });
  useEffect(() => {
    if (error && isEpicSignInRequired(error)) {
      onError(error);
      onClose();
    }
  }, [error, onError, onClose]);
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>
        {note.type} · {fmtDate(note.date, true)}
      </DialogTitle>
      <DialogContent dividers>
        {isLoading ? (
          <CircularProgress size={24} />
        ) : error ? (
          <Alert severity="error">{epicErrorMessage(error)}</Alert>
        ) : data?.text == null ? (
          <Alert severity="info">{data?.reason ?? 'Open the note in Epic to view it.'}</Alert>
        ) : (
          // Plain text only; never rendered as HTML.
          <Box component="pre" sx={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14, m: 0 }}>
            {data.text}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}

export default EpicChartCard;
