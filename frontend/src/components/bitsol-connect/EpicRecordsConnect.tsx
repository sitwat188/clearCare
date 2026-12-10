import type { ReactNode } from 'react';
import { ConnectPanel, ConnectProvider, PatientReadings, type RequestFn } from '@bitsol-ai/connect-react';
import '@bitsol-ai/connect-react/styles.css';
import { getAccessToken, refreshAccessToken } from '../../services/api';

const CONNECT_API_URL = import.meta.env.VITE_CONNECT_API_URL as string;

// Adds clearCare+'s own login token to every Connect call.
const request: RequestFn = (path, init) => {
  const token = getAccessToken();
  return fetch(`${CONNECT_API_URL}${path}`, {
    ...init,
    credentials: 'omit',
    headers: { ...(init.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
};

// Token expired or missing: renew it; Connect then retries the call once.
const renewToken = async () => (await refreshAccessToken()) !== null;

/** Wraps any Bitsol Connect component (patient panel, ClinicianSignIn, ClinicianPanel…) with clearCare+'s login. */
export function BitsolConnectProvider({ children }: { children: ReactNode }) {
  return (
    <ConnectProvider basePath="/connect" mode="spa" request={request} onNotSignedIn={renewToken}>
      {children}
    </ConnectProvider>
  );
}

/** The patient's Epic MyChart connection, their records, and their readings into the Epic chart. */
export default function EpicRecordsConnect() {
  return (
    <BitsolConnectProvider>
      <ConnectPanel showRecords />
      <PatientReadings />
    </BitsolConnectProvider>
  );
}
