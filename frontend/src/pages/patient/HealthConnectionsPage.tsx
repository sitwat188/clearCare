/**
 * Patient Health Connections (Fasten Connect)
 * List connections, connect new, remove
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import EpicRecordsConnect from '../../components/bitsol-connect/EpicRecordsConnect';
import {
  Typography,
  Box,
  CircularProgress,
  Card,
  CardContent,
  Button,
  Alert,
  List,
  ListItem,
  ListItemText,
  IconButton,
  Chip,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Link,
  Tabs,
  Tab,
  TextField,
  InputAdornment,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Paper,
} from '@mui/material';
import SearchIcon from '@mui/icons-material/Search';
import RefreshIcon from '@mui/icons-material/Refresh';
import {
  Link as LinkIcon,
  Delete as DeleteIcon,
  Sync as SyncIcon,
  LocalHospital as HealthIcon,
  CloudDownload as MedplumIcon,
} from '@mui/icons-material';
import { format } from 'date-fns';
import { toast } from 'react-toastify';
import PageHeader from '../../components/common/PageHeader';
import { HIDE_BUILT_IN_EPIC } from '../../config/features';
import { healthConnectionsService } from '../../services/healthConnectionsService';
import type {
  HealthAllergy,
  HealthCondition,
  HealthConnection,
  HealthConnectionSource,
  HealthEncounter,
  HealthImmunization,
  HealthMedication,
  HealthNote,
  HealthObservation,
} from '../../types/health-connections.types';
import { isUserFacingExportFailure } from '../../types/health-connections.types';

const observationCategoryLabel = (cat: string | undefined): string => {
  if (!cat) return 'Other';
  const c = cat.toLowerCase();
  if (c === 'laboratory' || c === 'lab') return 'Labs';
  if (c === 'vital-signs' || c === 'vitals') return 'Vitals';
  if (c === 'social-history') return 'Social history';
  return cat;
};

type HealthDataTab =
  | 'observations'
  | 'medications'
  | 'conditions'
  | 'allergies'
  | 'immunizations'
  | 'encounters'
  | 'notes';

/** Value with unit, without repeating the unit when the stored value already includes it (e.g. "98.6 F"). */
const observationValueLabel = (value: string | undefined, unit: string | undefined): string => {
  if (!value) return '—';
  if (!unit || value.trim().endsWith(unit.trim())) return value;
  return `${value} ${unit}`;
};

const formatDate = (iso: string | undefined): string => (iso ? format(new Date(iso), 'MMM d, yyyy') : '—');

const filterBySearch = <T,>(items: T[], getSearchText: (item: T) => string, search: string): T[] => {
  if (!search.trim()) return items;
  const q = search.trim().toLowerCase();
  return items.filter((item) => getSearchText(item).toLowerCase().includes(q));
};

/** Newest first; records without a date go last. Returns a new array. */
const sortByDateDesc = <T,>(items: T[], getDate: (item: T) => string | undefined): T[] => {
  const time = (item: T) => {
    const d = getDate(item);
    const t = d ? new Date(d).getTime() : NaN;
    return Number.isNaN(t) ? -Infinity : t;
  };
  return [...items].sort((a, b) => time(b) - time(a));
};

const sourceTypeLabel = (source: HealthConnectionSource | undefined): string => {
  if (source === 'epic') return 'Epic MyChart';
  if (source === 'medplum') return 'Medplum';
  return 'Fasten';
};

const connectionName = (c: { sourceName?: string }): string => c.sourceName ?? 'Health record';

type SourcedRecord = { id: string; connectionId: string; sourceName?: string };

interface ColumnDef<T> {
  header: string;
  render: (item: T) => ReactNode;
}

interface SourceGroup<T> {
  key: string;
  name: string;
  connection?: HealthConnection;
  items: T[];
}

/** Groups records by the connection they came from, in the order connections are listed. */
const groupBySource = <T extends SourcedRecord>(items: T[], connections: HealthConnection[]): SourceGroup<T>[] => {
  const byConnection = new Map<string, T[]>();
  for (const item of items) {
    const list = byConnection.get(item.connectionId);
    if (list) list.push(item);
    else byConnection.set(item.connectionId, [item]);
  }
  const groups: SourceGroup<T>[] = connections
    .filter((c) => byConnection.has(c.id))
    .map((c) => ({ key: c.id, name: connectionName(c), connection: c, items: byConnection.get(c.id)! }));
  // Records whose connection is no longer in the list (e.g. removed while the data query was cached).
  for (const [id, list] of byConnection) {
    if (!connections.some((c) => c.id === id)) groups.push({ key: id, name: connectionName(list[0] ?? {}), items: list });
  }
  return groups;
};

const statusChip = (label: string | undefined, color: 'success' | 'warning' | 'error' | 'default') =>
  label ? (
    <Chip label={label} size="small" color={color} variant="outlined" sx={{ height: 20, fontSize: '0.7rem' }} />
  ) : (
    '—'
  );

const OBSERVATION_COLUMNS: ColumnDef<HealthObservation>[] = [
  { header: 'Name', render: (o) => o.display || o.code || '—' },
  { header: 'Category', render: (o) => observationCategoryLabel(o.category) },
  { header: 'Value', render: (o) => observationValueLabel(o.value, o.unit) },
  { header: 'Date', render: (o) => formatDate(o.effectiveAt) },
];

const MEDICATION_COLUMNS: ColumnDef<HealthMedication>[] = [
  { header: 'Name', render: (m) => m.name || '—' },
  { header: 'Dosage', render: (m) => m.dosage ?? '—' },
  {
    header: 'Status',
    render: (m) => statusChip(m.status, m.status?.toLowerCase() === 'active' ? 'success' : 'default'),
  },
  { header: 'Prescribed', render: (m) => formatDate(m.prescribedAt) },
];

const CONDITION_COLUMNS: ColumnDef<HealthCondition>[] = [
  { header: 'Condition', render: (c) => c.display || c.code || '—' },
  {
    header: 'Status',
    render: (c) => statusChip(c.clinicalStatus, c.clinicalStatus?.toLowerCase() === 'active' ? 'warning' : 'default'),
  },
  { header: 'Onset', render: (c) => formatDate(c.onsetAt) },
];

const ALLERGY_COLUMNS: ColumnDef<HealthAllergy>[] = [
  { header: 'Substance', render: (a) => a.substance || a.code || '—' },
  { header: 'Reaction', render: (a) => a.reaction || '—' },
  {
    header: 'Criticality',
    render: (a) => statusChip(a.criticality, a.criticality?.toLowerCase() === 'high' ? 'error' : 'default'),
  },
  { header: 'Status', render: (a) => a.clinicalStatus || '—' },
  { header: 'Recorded', render: (a) => formatDate(a.recordedAt) },
];

const IMMUNIZATION_COLUMNS: ColumnDef<HealthImmunization>[] = [
  { header: 'Vaccine', render: (i) => i.vaccine || i.code || '—' },
  { header: 'Date', render: (i) => formatDate(i.occurrenceAt) },
  { header: 'Dose', render: (i) => i.doseNumber || '—' },
  { header: 'Status', render: (i) => i.status || '—' },
];

const ENCOUNTER_COLUMNS: ColumnDef<HealthEncounter>[] = [
  { header: 'Reason / Type', render: (e) => e.reasonText || e.serviceType || e.type || 'Visit' },
  { header: 'Start', render: (e) => formatDate(e.periodStart) },
  { header: 'End', render: (e) => formatDate(e.periodEnd) },
];

const RecordTable = <T extends SourcedRecord>({ items, columns }: { items: T[]; columns: ColumnDef<T>[] }) => (
  <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 1, maxHeight: 440 }}>
    <Table size="small" stickyHeader>
      <TableHead>
        <TableRow>
          {columns.map((col) => (
            <TableCell key={col.header} sx={{ fontWeight: 600 }}>
              {col.header}
            </TableCell>
          ))}
        </TableRow>
      </TableHead>
      <TableBody>
        {items.map((item) => (
          <TableRow key={item.id} hover>
            {columns.map((col) => (
              <TableCell key={col.header}>{col.render(item)}</TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  </TableContainer>
);

/**
 * One table per connection, each under a header naming where the records came from.
 * With a single source selected, the header is skipped and only its table is shown.
 */
const RecordsBySource = <T extends SourcedRecord>({
  items,
  columns,
  connections,
  grouped,
  emptyText,
}: {
  items: T[];
  columns: ColumnDef<T>[];
  connections: HealthConnection[];
  grouped: boolean;
  emptyText: string;
}) => {
  if (items.length === 0) {
    return (
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
        <Typography variant="body2" color="text.secondary">
          {emptyText}
        </Typography>
      </Paper>
    );
  }
  if (!grouped) return <RecordTable items={items} columns={columns} />;
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {groupBySource(items, connections).map((group) => (
        <Box key={group.key}>
          <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, mb: 1 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
              {group.name}
            </Typography>
            {group.connection && (
              <Chip label={sourceTypeLabel(group.connection.source)} size="small" variant="outlined" />
            )}
            <Typography variant="body2" color="text.secondary">
              {group.items.length} record{group.items.length === 1 ? '' : 's'}
              {group.connection?.lastSyncedAt && ` · Last synced ${formatDate(group.connection.lastSyncedAt)}`}
            </Typography>
          </Box>
          <RecordTable items={group.items} columns={columns} />
        </Box>
      ))}
    </Box>
  );
};

const HealthConnectionsPage = () => {
  const queryClient = useQueryClient();
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectSuccess, setConnectSuccess] = useState<string | null>(null);
  const [connectInfo, setConnectInfo] = useState<string | null>(null);
  const [openStitch, setOpenStitch] = useState(false);
  const [openEpicConsent, setOpenEpicConsent] = useState(false);
  const [epicStarting, setEpicStarting] = useState(false);
  const stitchWrapperRef = useRef<HTMLDivElement | null>(null);
  const [healthDataTab, setHealthDataTab] = useState<HealthDataTab>('observations');
  const [openNote, setOpenNote] = useState<HealthNote | null>(null);
  const [healthDataSearch, setHealthDataSearch] = useState('');
  const [healthDataConnectionId, setHealthDataConnectionId] = useState<string>('');
  const hasSetDefaultSourceRef = useRef(false);

  const fastenPublicId = useMemo(() => import.meta.env.VITE_FASTEN_PUBLIC_ID as string | undefined, []);

  const { data: allConnections, isLoading } = useQuery({
    queryKey: ['health-connections-me'],
    queryFn: () => healthConnectionsService.listMyConnections(),
  });
  // VITE_HIDE_BUILT_IN_EPIC: leave out connections made with the app's own Epic integration.
  const connections = useMemo(
    () => (allConnections ?? []).filter((c) => !HIDE_BUILT_IN_EPIC || c.source !== 'epic'),
    [allConnections],
  );

  const removeMutation = useMutation({
    mutationFn: (orgConnectionId: string) => healthConnectionsService.removeConnection(orgConnectionId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
      queryClient.invalidateQueries({ queryKey: ['health-data-me'] });
    },
  });

  const syncMutation = useMutation({
    mutationFn: (orgConnectionId: string) => healthConnectionsService.requestExport(orgConnectionId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
      queryClient.invalidateQueries({ queryKey: ['health-data-me'] });
    },
  });

  const addConnectionMutation = useMutation({
    mutationFn: ({ orgConnectionId, sourceName }: { orgConnectionId: string; sourceName?: string }) =>
      healthConnectionsService.addConnection(orgConnectionId, sourceName),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
      queryClient.invalidateQueries({ queryKey: ['health-data-me'] });
    },
  });

  /** Medplum: the backend reads this patient's linked Medplum record and replaces previously imported Medplum data. */
  const importMedplumMutation = useMutation({
    mutationFn: () => healthConnectionsService.importFromMedplum(),
    onMutate: () => {
      setConnectError(null);
      setConnectSuccess(null);
      setConnectInfo(null);
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
      queryClient.invalidateQueries({ queryKey: ['health-data-me'] });
      const total = Object.values(result.counts).reduce((sum, n) => sum + n, 0);
      const notes = [
        result.unavailable.length ? `Not available from Medplum: ${result.unavailable.join(', ')}.` : '',
        result.partial.length ? `Only the most recent records were imported for: ${result.partial.join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (total === 0) {
        setConnectInfo(`No clinical records were found in Medplum.${notes ? ` ${notes}` : ''}`);
      } else {
        setConnectSuccess(
          `Imported ${total} record${total === 1 ? '' : 's'} from Medplum.${notes ? ` ${notes}` : ''}`,
        );
      }
    },
    onError: (err: unknown) => {
      // A failed import marks the connection; refresh so its status chip is current.
      queryClient.invalidateQueries({ queryKey: ['health-connections-me'] });
      const response = (err as { response?: { data?: { message?: unknown } } })?.response;
      const apiMessage = typeof response?.data?.message === 'string' ? response.data.message : '';
      setConnectError(apiMessage || 'Could not import from Medplum. Please try again.');
    },
  });

  const { data: healthData, isLoading: healthDataLoading, refetch: refetchHealthData, isRefetching: healthDataRefetching } = useQuery({
    queryKey: ['health-data-me'],
    queryFn: () => healthConnectionsService.getMyHealthData(),
    enabled: connections.length > 0,
    refetchInterval: false,
  });

  const hasAnyHealthData =
    healthData &&
    (healthData.observations.length > 0 ||
      healthData.medications.length > 0 ||
      healthData.conditions.length > 0 ||
      healthData.encounters.length > 0 ||
      healthData.allergies.length > 0 ||
      healthData.immunizations.length > 0 ||
      healthData.notes.length > 0);
  const showHealthDataLoading = healthDataLoading || healthDataRefetching;

  useEffect(() => {
    if (connections.length === 0) {
      hasSetDefaultSourceRef.current = false;
      setHealthDataConnectionId('');
      return;
    }
    if (!hasSetDefaultSourceRef.current) {
      hasSetDefaultSourceRef.current = true;
      setHealthDataConnectionId('');
      return;
    }
    if (healthDataConnectionId && !connections.some((c) => c.id === healthDataConnectionId)) {
      setHealthDataConnectionId('');
    }
  }, [connections, healthDataConnectionId]);

  const filteredObservations = useMemo(() => {
    if (!healthData?.observations) return [];
    let list = healthData.observations;
    if (healthDataConnectionId) list = list.filter((o) => o.connectionId === healthDataConnectionId);
    const matched = filterBySearch(list, (o) => [o.display, o.code, o.value].filter(Boolean).join(' '), healthDataSearch);
    return sortByDateDesc(matched, (o) => o.effectiveAt);
  }, [healthData?.observations, healthDataConnectionId, healthDataSearch]);

  const filteredMedications = useMemo(() => {
    if (!healthData?.medications) return [];
    let list = healthData.medications;
    if (healthDataConnectionId) list = list.filter((m) => m.connectionId === healthDataConnectionId);
    const matched = filterBySearch(list, (m) => [m.name, m.dosage].filter(Boolean).join(' '), healthDataSearch);
    return sortByDateDesc(matched, (m) => m.prescribedAt);
  }, [healthData?.medications, healthDataConnectionId, healthDataSearch]);

  const filteredConditions = useMemo(() => {
    if (!healthData?.conditions) return [];
    let list = healthData.conditions;
    if (healthDataConnectionId) list = list.filter((c) => c.connectionId === healthDataConnectionId);
    const matched = filterBySearch(list, (c) => [c.display, c.code].filter(Boolean).join(' '), healthDataSearch);
    return sortByDateDesc(matched, (c) => c.onsetAt);
  }, [healthData?.conditions, healthDataConnectionId, healthDataSearch]);

  const filteredEncounters = useMemo(() => {
    if (!healthData?.encounters) return [];
    let list = healthData.encounters;
    if (healthDataConnectionId) list = list.filter((e) => e.connectionId === healthDataConnectionId);
    const matched = filterBySearch(
      list,
      (e) => [e.reasonText, e.serviceType, e.type].filter(Boolean).join(' '),
      healthDataSearch,
    );
    return sortByDateDesc(matched, (e) => e.periodStart);
  }, [healthData?.encounters, healthDataConnectionId, healthDataSearch]);

  const filteredAllergies = useMemo(() => {
    if (!healthData?.allergies) return [];
    let list = healthData.allergies;
    if (healthDataConnectionId) list = list.filter((a) => a.connectionId === healthDataConnectionId);
    const matched = filterBySearch(list, (a) => [a.substance, a.code, a.reaction].filter(Boolean).join(' '), healthDataSearch);
    return sortByDateDesc(matched, (a) => a.recordedAt);
  }, [healthData?.allergies, healthDataConnectionId, healthDataSearch]);

  const filteredImmunizations = useMemo(() => {
    if (!healthData?.immunizations) return [];
    let list = healthData.immunizations;
    if (healthDataConnectionId) list = list.filter((i) => i.connectionId === healthDataConnectionId);
    const matched = filterBySearch(list, (i) => [i.vaccine, i.code].filter(Boolean).join(' '), healthDataSearch);
    return sortByDateDesc(matched, (i) => i.occurrenceAt);
  }, [healthData?.immunizations, healthDataConnectionId, healthDataSearch]);

  const filteredNotes = useMemo(() => {
    if (!healthData?.notes) return [];
    let list = healthData.notes;
    if (healthDataConnectionId) list = list.filter((n) => n.connectionId === healthDataConnectionId);
    const matched = filterBySearch(
      list,
      (n) => [n.title, n.noteType, n.author, n.text].filter(Boolean).join(' '),
      healthDataSearch,
    );
    return sortByDateDesc(matched, (n) => n.recordedAt);
  }, [healthData?.notes, healthDataConnectionId, healthDataSearch]);

  const noteColumns = useMemo<ColumnDef<HealthNote>[]>(
    () => [
      { header: 'Date', render: (n) => formatDate(n.recordedAt) },
      {
        header: 'Note',
        render: (n) => (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <span>{n.title || n.noteType || 'Clinical note'}</span>
            {n.fromClearCare && <Chip label="From your care team" size="small" color="primary" variant="outlined" />}
          </Box>
        ),
      },
      { header: 'Author', render: (n) => n.author || '—' },
      {
        header: '',
        render: (n) => (
          <Button size="small" onClick={() => setOpenNote(n)}>
            View
          </Button>
        ),
      },
    ],
    [],
  );

  /** Total records per connection across all categories, for the source chips. */
  const recordCountByConnection = useMemo(() => {
    const counts = new Map<string, number>();
    if (!healthData) return counts;
    const all: SourcedRecord[] = [
      ...healthData.observations,
      ...healthData.medications,
      ...healthData.conditions,
      ...healthData.allergies,
      ...healthData.immunizations,
      ...healthData.encounters,
      ...healthData.notes,
    ];
    for (const r of all) counts.set(r.connectionId, (counts.get(r.connectionId) ?? 0) + 1);
    return counts;
  }, [healthData]);
  const totalRecordCount = useMemo(
    () => [...recordCountByConnection.values()].reduce((sum, n) => sum + n, 0),
    [recordCountByConnection],
  );
  const groupBySourceView = !healthDataConnectionId;

  /** Epic MyChart: get the sign-in URL and leave in the same tab (the login session is per tab). */
  const startEpicSignIn = async () => {
    setConnectError(null);
    setEpicStarting(true);
    try {
      const url = await healthConnectionsService.getEpicAuthorizeUrl();
      window.location.assign(url);
    } catch (err: unknown) {
      setEpicStarting(false);
      setOpenEpicConsent(false);
      const response = (err as { response?: { data?: { message?: unknown } } })?.response;
      const apiMessage = typeof response?.data?.message === 'string' ? response.data.message : '';
      setConnectError(apiMessage || 'Could not start MyChart sign-in. Please try again.');
    }
  };

  const handleConnectEpic = () => {
    setConnectError(null);
    setOpenEpicConsent(true);
  };

  const handleConnect = () => {
    setConnectError(null);
    if (!fastenPublicId?.trim()) {
      setConnectError('Fasten is not configured (missing VITE_FASTEN_PUBLIC_ID).');
      return;
    }
    setOpenStitch(true);
  };

  const handleRemove = (conn: HealthConnection) => {
    if (window.confirm(`Remove connection "${conn.sourceName || 'Health record'}"?`)) {
      removeMutation.mutate(conn.orgConnectionId);
    }
  };

  // When Stitch modal is open, attach eventBus listener to fasten-stitch-element. Fasten: event.detail.data is JSON string.
  useEffect(() => {
    if (!openStitch) return;

    const sendToBackend = (orgConnectionId: string, sourceName?: string) => {
      addConnectionMutation.mutate(
        { orgConnectionId, sourceName },
        {
          onSuccess: (data) => {
            setOpenStitch(false);
            setConnectError(null);
            if (data?.ehiExport) {
              setConnectSuccess('Connected. Medical record export has been requested; you will be notified when it is ready.');
              setTimeout(() => setConnectSuccess(null), 8000);
            }
          },
          onError: (err: unknown) => {
            const anyErr = err as Record<string, unknown>;
            const response = anyErr?.response as { status?: number; data?: { message?: string } } | undefined;
            const status = response?.status;
            const data = response?.data;
            const apiMessage =
              (data && typeof data === 'object' && typeof (data as { message?: string }).message === 'string'
                ? (data as { message: string }).message
                : null) ?? (typeof anyErr?.message === 'string' ? anyErr.message : '');
            const isAlreadyConnected = status === 409 || (typeof apiMessage === 'string' && apiMessage.toLowerCase().includes('already connected'));
            if (isAlreadyConnected) {
              setOpenStitch(false);
              setConnectError(null);
              const msg = typeof apiMessage === 'string' && apiMessage.trim() ? apiMessage : 'This organization is already connected.';
              setConnectInfo(msg);
              toast.info(msg);
              setTimeout(() => setConnectInfo(null), 6000);
            } else {
              setConnectError(apiMessage || 'Failed to save connection. Please try again.');
            }
          },
        },
      );
    };

    const onEventBus = (event: Event) => {
      const raw = (event as CustomEvent<{ data?: string }>)?.detail?.data;
      if (raw === undefined) return;
      let parsed: { event_type?: string; data?: { org_connection_id?: string; endpoint_id?: string } | unknown[] };
      try {
        parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch {
        return;
      }
      const eventType = parsed?.event_type;
      const data = parsed?.data;

      if (eventType === 'patient.connection_success') {
        const d = data as { org_connection_id?: string; endpoint_id?: string } | undefined;
        const id = d?.org_connection_id;
        if (id) sendToBackend(id, d?.endpoint_id);
        return;
      }
      if (eventType === 'widget.complete') {
        const arr = Array.isArray(data) ? data : data ? [data] : [];
        const first = arr[0] as { org_connection_id?: string; endpoint_id?: string } | undefined;
        const id = first?.org_connection_id;
        if (id) sendToBackend(id, first?.endpoint_id);
        else setOpenStitch(false);
        return;
      }
      if (eventType === 'patient.connection_failed') {
        const d = (data as { error_description?: string; error?: string }) ?? {};
        setConnectError(d.error_description || d.error || 'Connection failed. Please try again.');
      }
    };

    let cleanup: (() => void) | undefined;
    const tryAttach = () => {
      const wrapper = stitchWrapperRef.current;
      const el = wrapper?.querySelector('fasten-stitch-element');
      if (el && !cleanup) {
        el.addEventListener('eventBus', onEventBus);
        cleanup = () => el.removeEventListener('eventBus', onEventBus);
      }
    };
    tryAttach();
    const t1 = setTimeout(tryAttach, 100);
    const t2 = setTimeout(tryAttach, 500);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      cleanup?.();
    };
  }, [openStitch, addConnectionMutation]);

  if (isLoading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', p: 4 }}>
        <CircularProgress />
      </Box>
    );
  }

  return (
    <Box>
      <PageHeader
        title="Health connections"
        subtitle="Connect your health records from hospitals and clinics to share with your care team"
      />

      {/* Bitsol Connect: MyChart connection. This page's address is the Epic redirect URI. */}
      <Card sx={{ mb: 3 }}>
        <CardContent>
          <EpicRecordsConnect />
        </CardContent>
      </Card>

      {connectError && (
        <Alert severity="warning" onClose={() => setConnectError(null)} sx={{ mb: 2 }}>
          {connectError}
        </Alert>
      )}
      {connectSuccess && (
        <Alert severity="success" onClose={() => setConnectSuccess(null)} sx={{ mb: 2 }}>
          {connectSuccess}
        </Alert>
      )}
      {connectInfo && (
        <Alert severity="info" onClose={() => setConnectInfo(null)} sx={{ mb: 2 }}>
          {connectInfo}
        </Alert>
      )}

      <Card sx={{ mb: 3 }}>
        <CardContent>
          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              Your connected sources
            </Typography>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
              {!HIDE_BUILT_IN_EPIC && (
                <Button variant="outlined" startIcon={<HealthIcon />} onClick={handleConnectEpic} disabled={epicStarting}>
                  Connect Epic MyChart
                </Button>
              )}
              <Button
                variant="outlined"
                startIcon={importMedplumMutation.isPending ? <CircularProgress size={16} /> : <MedplumIcon />}
                onClick={() => importMedplumMutation.mutate()}
                disabled={importMedplumMutation.isPending}
              >
                {importMedplumMutation.isPending ? 'Importing…' : 'Import from Medplum'}
              </Button>
              <Button
                variant="contained"
                startIcon={<LinkIcon />}
                onClick={handleConnect}
                disabled={addConnectionMutation.isPending}
              >
                Connect a health record
              </Button>
            </Box>
          </Box>
        </CardContent>
      </Card>

      <Alert severity="info" sx={{ mb: 3 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 0.5 }}>
          Testing without real patient credentials?
        </Typography>
        <Typography variant="body2" component="span">
          Each health system uses its own login. To try the flow without a real account, use Fasten&apos;s{' '}
          <Link
            href="https://docs.connect.fastenhealth.com/guides/test-patient-credentials"
            target="_blank"
            rel="noopener noreferrer"
          >
            test patient credentials
          </Link>
          {' '}(e.g. Epic: fhircamila / epicepic1, Cerner: nancysmart / Cerner01). Your Fasten app must be in test mode.
        </Typography>
      </Alert>

      {connections.length === 0 ? (
        <Card>
          <CardContent>
            <Box sx={{ textAlign: 'center', py: 4, px: 2 }}>
              <HealthIcon sx={{ fontSize: 48, color: 'primary.main', mb: 2 }} />
              <Typography variant="h6" sx={{ fontWeight: 600, mb: 1 }}>
                No health connections yet
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Connect your hospital or clinic to share your health records with your provider.
              </Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, justifyContent: 'center' }}>
                {!HIDE_BUILT_IN_EPIC && (
                  <Button variant="outlined" startIcon={<HealthIcon />} onClick={handleConnectEpic} disabled={epicStarting}>
                    Connect Epic MyChart
                  </Button>
                )}
                <Button
                  variant="outlined"
                  startIcon={importMedplumMutation.isPending ? <CircularProgress size={16} /> : <MedplumIcon />}
                  onClick={() => importMedplumMutation.mutate()}
                  disabled={importMedplumMutation.isPending}
                >
                  {importMedplumMutation.isPending ? 'Importing…' : 'Import from Medplum'}
                </Button>
                <Button
                  variant="contained"
                  startIcon={<LinkIcon />}
                  onClick={handleConnect}
                  disabled={addConnectionMutation.isPending}
                >
                  Connect a health record
                </Button>
              </Box>
            </Box>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <List disablePadding>
            {connections.map((conn) => (
              <ListItem
                key={conn.id}
                divider
                sx={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  py: 2,
                  gap: 1.5,
                }}
              >
                <ListItemText
                  primary={conn.sourceName ?? 'Health record'}
                  secondary={
                    <>
                      Connected {format(new Date(conn.connectedAt), 'MMM d, yyyy')}
                      {conn.lastSyncedAt && (
                        <> · Last synced {format(new Date(conn.lastSyncedAt), 'MMM d, yyyy')}</>
                      )}
                      {isUserFacingExportFailure(conn.lastExportFailureReason) && (
                        <Typography component="span" variant="caption" color="error" display="block" sx={{ mt: 0.5 }}>
                          {conn.source === 'medplum' ? 'Import failed' : 'Export failed'}: {conn.lastExportFailureReason}
                        </Typography>
                      )}
                    </>
                  }
                  primaryTypographyProps={{ fontWeight: 600 }}
                  sx={{ flex: '1 1 auto', minWidth: 0 }}
                />
                <Box
                  sx={{
                    flex: '0 0 auto',
                    width: { xs: '100%', sm: 'auto' },
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    mt: { xs: 1, sm: 0 },
                  }}
                >
                  {conn.source === 'epic' && <Chip label="Epic MyChart" size="small" variant="outlined" />}
                  {conn.source === 'medplum' && <Chip label="Medplum" size="small" variant="outlined" />}
                  {isUserFacingExportFailure(conn.lastExportFailureReason) ? (
                    <Chip
                      label={conn.source === 'medplum' ? 'Import failed' : 'Export failed'}
                      size="small"
                      color="error"
                    />
                  ) : conn.lastSyncedAt ? (
                    <Chip label="Synced" size="small" color="success" />
                  ) : (
                    <Chip label="Connected" size="small" color="success" />
                  )}
                  <IconButton
                    aria-label="Sync"
                    onClick={() => {
                      // Epic has no stored token: refreshing means signing in to MyChart again.
                      if (conn.source === 'epic') void startEpicSignIn();
                      // Medplum: refreshing means importing again (no Fasten export).
                      else if (conn.source === 'medplum') importMedplumMutation.mutate();
                      else syncMutation.mutate(conn.orgConnectionId);
                    }}
                    disabled={
                      conn.source === 'epic'
                        ? epicStarting
                        : conn.source === 'medplum'
                          ? importMedplumMutation.isPending
                          : syncMutation.isPending
                    }
                    color="primary"
                    size="small"
                    title={
                      conn.source === 'epic'
                        ? 'Sign in to MyChart to refresh'
                        : conn.source === 'medplum'
                          ? 'Import from Medplum again'
                          : 'Sync data from this source'
                    }
                  >
                    <SyncIcon />
                  </IconButton>
                  <IconButton
                    edge="end"
                    aria-label="Remove"
                    onClick={() => handleRemove(conn)}
                    disabled={removeMutation.isPending}
                    color="error"
                    size="small"
                  >
                    <DeleteIcon />
                  </IconButton>
                </Box>
              </ListItem>
            ))}
          </List>
        </Card>
      )}

      {connections.length > 0 && (
        <Card sx={{ mt: 3 }}>
          <CardContent>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 2 }}>
              <Typography variant="h6" sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
                <HealthIcon fontSize="small" />
                Data from your connections
              </Typography>
              <Button
                size="small"
                startIcon={<RefreshIcon />}
                onClick={() => refetchHealthData()}
                disabled={showHealthDataLoading}
              >
                Refresh
              </Button>
            </Box>
            {(showHealthDataLoading) ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, py: 4 }}>
                <CircularProgress size={32} />
                <Typography variant="body2" color="text.secondary" textAlign="center">
                  Loading your health data…
                </Typography>
              </Box>
            ) : healthData && hasAnyHealthData ? (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center' }}>
                  <TextField
                    size="small"
                    placeholder="Search…"
                    value={healthDataSearch}
                    onChange={(e) => setHealthDataSearch(e.target.value)}
                    InputProps={{
                      startAdornment: (
                        <InputAdornment position="start">
                          <SearchIcon fontSize="small" />
                        </InputAdornment>
                      ),
                    }}
                    sx={{ minWidth: 200 }}
                  />
                </Box>
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }}>
                  <Typography variant="body2" color="text.secondary" sx={{ mr: 0.5 }}>
                    Source:
                  </Typography>
                  <Chip
                    label={`All sources (${totalRecordCount})`}
                    color={groupBySourceView ? 'primary' : 'default'}
                    variant={groupBySourceView ? 'filled' : 'outlined'}
                    onClick={() => setHealthDataConnectionId('')}
                  />
                  {connections.map((c) => {
                    const selected = healthDataConnectionId === c.id;
                    return (
                      <Chip
                        key={c.id}
                        label={`${connectionName(c)} (${recordCountByConnection.get(c.id) ?? 0})`}
                        color={selected ? 'primary' : 'default'}
                        variant={selected ? 'filled' : 'outlined'}
                        onClick={() => setHealthDataConnectionId(c.id)}
                        title={sourceTypeLabel(c.source)}
                      />
                    );
                  })}
                </Box>
                <Tabs
                  value={healthDataTab}
                  onChange={(_, v) => setHealthDataTab(v as HealthDataTab)}
                  sx={{ borderBottom: 1, borderColor: 'divider', mb: 1 }}
                >
                  <Tab label={`Labs & Vitals (${filteredObservations.length})`} value="observations" />
                  <Tab label={`Medications (${filteredMedications.length})`} value="medications" />
                  <Tab label={`Conditions (${filteredConditions.length})`} value="conditions" />
                  <Tab label={`Allergies (${filteredAllergies.length})`} value="allergies" />
                  <Tab label={`Immunizations (${filteredImmunizations.length})`} value="immunizations" />
                  <Tab label={`Encounters (${filteredEncounters.length})`} value="encounters" />
                  <Tab label={`Notes (${filteredNotes.length})`} value="notes" />
                </Tabs>
                {healthDataTab === 'observations' && (
                  <RecordsBySource
                    items={filteredObservations}
                    columns={OBSERVATION_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No labs or vitals recorded."
                  />
                )}
                {healthDataTab === 'medications' && (
                  <RecordsBySource
                    items={filteredMedications}
                    columns={MEDICATION_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No medications recorded."
                  />
                )}
                {healthDataTab === 'conditions' && (
                  <RecordsBySource
                    items={filteredConditions}
                    columns={CONDITION_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No conditions recorded."
                  />
                )}
                {healthDataTab === 'allergies' && (
                  <RecordsBySource
                    items={filteredAllergies}
                    columns={ALLERGY_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No allergies recorded."
                  />
                )}
                {healthDataTab === 'immunizations' && (
                  <RecordsBySource
                    items={filteredImmunizations}
                    columns={IMMUNIZATION_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No immunizations recorded."
                  />
                )}
                {healthDataTab === 'encounters' && (
                  <RecordsBySource
                    items={filteredEncounters}
                    columns={ENCOUNTER_COLUMNS}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No visits recorded."
                  />
                )}
                {healthDataTab === 'notes' && (
                  <RecordsBySource
                    items={filteredNotes}
                    columns={noteColumns}
                    connections={connections}
                    grouped={groupBySourceView}
                    emptyText="No clinical notes shared with you yet."
                  />
                )}
              </Box>
            ) : (
              <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
                <Typography variant="body2" color="text.secondary">
                  {connections.every((c) => c.source === 'medplum')
                    ? 'No clinical records were found in Medplum. Ask your care team to add your records in Medplum, then import again.'
                    : 'No health data imported yet. After you connect a source, we request your records; data will appear here once the export is ready (usually 1–2 minutes).'}
                </Typography>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<RefreshIcon />}
                  onClick={() => refetchHealthData()}
                  disabled={showHealthDataLoading}
                >
                  {showHealthDataLoading ? 'Checking…' : 'Refresh to check for new data'}
                </Button>
              </Box>
            )}
          </CardContent>
        </Card>
      )}

      <Dialog
        open={openEpicConsent}
        onClose={() => !epicStarting && setOpenEpicConsent(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Connect Epic MyChart</DialogTitle>
        <DialogContent dividers>
          <Typography variant="body2" sx={{ mb: 1.5 }}>
            You&apos;ll sign in to MyChart on Epic&apos;s site and approve access. We&apos;ll then import a copy of your:
          </Typography>
          <Typography variant="body2" component="ul" sx={{ mt: 0, mb: 1.5, pl: 3 }}>
            <li>Labs and vitals</li>
            <li>Medications, conditions and allergies</li>
            <li>Immunizations and visits</li>
            <li>Clinical notes, such as care instructions from your care team</li>
          </Typography>
          <Typography variant="body2" sx={{ mb: 1.5 }}>
            Your assigned care team in ClearCare+ will be able to see these records. You can remove the connection at
            any time; its imported records are deleted with it.
          </Typography>
          <Typography variant="body2" color="text.secondary">
            To refresh the records later, use the sync button and sign in to MyChart again.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpenEpicConsent(false)} disabled={epicStarting}>
            Cancel
          </Button>
          <Button variant="contained" onClick={() => void startEpicSignIn()} disabled={epicStarting}>
            {epicStarting ? 'Opening MyChart…' : 'Continue to MyChart'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={openStitch} onClose={() => setOpenStitch(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Connect a health record</DialogTitle>
        <DialogContent dividers>
          {!fastenPublicId ? (
            <Alert severity="warning">Missing VITE_FASTEN_PUBLIC_ID.</Alert>
          ) : (
            <Box ref={stitchWrapperRef}>
              <fasten-stitch-element public-id={fastenPublicId} />
            </Box>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpenStitch(false)}>Close</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!openNote} onClose={() => setOpenNote(null)} maxWidth="md" fullWidth>
        <DialogTitle>{openNote?.title || openNote?.noteType || 'Clinical note'}</DialogTitle>
        <DialogContent dividers>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
            {[formatDate(openNote?.recordedAt), openNote?.author, openNote?.sourceName && `From ${openNote.sourceName}`]
              .filter(Boolean)
              .join(' · ')}
          </Typography>
          {openNote?.text ? (
            <Typography variant="body2" component="div" sx={{ whiteSpace: 'pre-wrap' }}>
              {openNote.text}
            </Typography>
          ) : (
            <Alert severity="info">This note can&apos;t be shown here. You can read it in MyChart.</Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpenNote(null)}>Close</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default HealthConnectionsPage;
