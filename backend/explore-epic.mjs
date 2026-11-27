// explore-epic.mjs  (v2 - with diagnostics)
// Explore the Epic FHIR sandbox with a SMART on FHIR standalone provider login.
// Requires Node 18+ (Node 20.6+ for --env-file). No npm packages needed.
//
// Usage (Git Bash / macOS / Linux):
//   node --env-file=.env explore-epic.mjs            # normal run (scope + PKCE)
//   MINIMAL=1 node --env-file=.env explore-epic.mjs  # diagnostic: bare-minimum authorize request
//   WRITE=1 node --env-file=.env explore-epic.mjs    # also write a test care instruction to the chart
// PowerShell:
//   $env:MINIMAL="1"; node --env-file=.env explore-epic.mjs
//
// .env:
//   EPIC_CLIENT_ID=your-NON-PRODUCTION-client-id
//   REDIRECT_URI=http://localhost:3000/callback      (optional; must EXACTLY match an Endpoint URI on the app)
//   EPIC_CLIENT_SECRET=...                           (only if "Is Confidential Client" is ticked)

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

// Open the full URL in the default browser. Clicking a link in the terminal is unreliable:
// when the terminal wraps a long URL, only the first line is opened and Epic rejects it.
function openInBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return true;
  } catch { return false; }
}

// Trim + strip quotes: a stray space, quote or Windows \r in .env silently breaks the client ID.
const clean = (v) => (v || '').trim().replace(/^["']|["']$/g, '').trim();

// Clinician-audience app (Hyperspace login), used for the write-back test.
const CLIENT_ID = clean(process.env.EPIC_CLINICIAN_CLIENT_ID) || clean(process.env.EPIC_CLIENT_ID);
const CLIENT_SECRET = clean(process.env.EPIC_CLIENT_SECRET);
const REDIRECT_URI = clean(process.env.EPIC_REDIRECT_URI) || clean(process.env.REDIRECT_URI) || 'http://localhost:3000/callback';
const MINIMAL = process.env.MINIMAL === '1';
const WRITE = process.env.WRITE === '1';
const FAMILY = clean(process.env.PATIENT_FAMILY) || 'Lopez';
const GIVEN = clean(process.env.PATIENT_GIVEN) || 'Camila';
const BIRTHDATE = clean(process.env.PATIENT_BIRTHDATE) || '1987-09-12'; // Camila Lopez in the Epic sandbox
const PATIENT_ID = clean(process.env.PATIENT_ID); // skip the search and use this FHIR Patient ID directly

// Epic sandbox endpoints, fixed. (Discovery without an Epic-Client-ID header
// can hand back different endpoints, so the script no longer relies on it.)
const FHIR_BASE = clean(process.env.EPIC_FHIR_BASE) || 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';
const AUTHORIZE_URL = 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/authorize';
const TOKEN_URL = 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/token';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function preflight() {
  console.log('--- Preflight checks ---');
  console.log('Node version:      ', process.version);
  if (!CLIENT_ID) {
    console.error('EPIC_CLINICIAN_CLIENT_ID is empty. Run with --env-file=.env or set it in the shell.');
    process.exit(1);
  }
  const looksLikeGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(CLIENT_ID);
  console.log('Client ID:         ', `${CLIENT_ID.slice(0, 4)}...${CLIENT_ID.slice(-4)} (length ${CLIENT_ID.length})`,
    looksLikeGuid ? 'format OK' : 'WARNING: not the usual 36-char GUID format, re-copy it');
  console.log('Redirect URI sent: ', REDIRECT_URI, '<- must match an Endpoint URI on the app character for character');
  console.log('aud sent:          ', FHIR_BASE);
  console.log('Mode:              ', MINIMAL ? 'MINIMAL (no scope, no PKCE)' : 'normal (scope + PKCE)');
  console.log('Confidential:      ', CLIENT_SECRET ? 'yes (secret set)' : 'no (public client)');
  if (!/^http:\/\//.test(REDIRECT_URI)) {
    console.log('WARNING: this script runs a plain http server; an https redirect URI will not reach it.');
  }
}

async function main() {
  preflight();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  const params = {
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state,
    aud: FHIR_BASE,
  };
  if (!MINIMAL) {
    params.scope = 'openid fhirUser';
    params.code_challenge = challenge;
    params.code_challenge_method = 'S256';
  }
  // Encode spaces as %20 rather than "+", which some OAuth servers do not decode as a space.
  const authUrl = `${AUTHORIZE_URL}?${new URLSearchParams(params).toString().replace(/\+/g, '%20')}`;

  const redirect = new URL(REDIRECT_URI);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `${redirect.protocol}//${redirect.host}`);
    if (url.pathname !== redirect.pathname) { res.writeHead(404).end(); return; }

    if (url.searchParams.get('error')) {
      const msg = `${url.searchParams.get('error')} - ${url.searchParams.get('error_description') || ''}`;
      res.end(`Epic returned an error: ${msg}`);
      console.error('\nEpic returned an error to the callback:', msg);
      server.close();
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.end('State mismatch (old login link?). Rerun the script and use the new URL.');
      server.close();
      return;
    }

    res.end('Logged in. You can close this tab and return to the terminal.');
    server.close();
    console.log('\nAuthorize step PASSED - Epic accepted the client and redirect URI.');

    try {
      const token = await exchangeCode(url.searchParams.get('code'), MINIMAL ? null : verifier);
      await explore(token);
    } catch (err) {
      console.error(err.message || err);
    }
  });

  server.on('error', (err) => {
    console.error(`Could not start the callback server on port ${redirect.port || 80}:`, err.message);
    process.exit(1);
  });

  server.listen(Number(redirect.port || 80), () => {
    console.log(`\nCallback server listening on ${redirect.protocol}//${redirect.host}${redirect.pathname}`);
    fs.writeFileSync('epic-login-url.txt', authUrl + '\n');
    console.log(`\nLogin URL length: ${authUrl.length} characters (saved in full to epic-login-url.txt)`);
    if (process.env.NO_OPEN !== '1' && openInBrowser(authUrl)) {
      console.log('Opened the login page in your default browser.');
    }
    console.log('If it did not open, do NOT click the link below - copy the whole URL from epic-login-url.txt instead.\n');
    console.log(authUrl, '\n');
  });
}

async function exchangeCode(code, verifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
  });
  if (verifier) body.set('code_verifier', verifier);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (CLIENT_SECRET) {
    headers.Authorization = 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  }
  const res = await fetch(TOKEN_URL, { method: 'POST', headers, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`Token exchange failed (HTTP ${res.status}): ${text}`);
  const json = JSON.parse(text);
  console.log('Token step PASSED. Scopes granted:', json.scope);
  if (json.patient) console.log('Patient in launch context:', json.patient);
  return json;
}

async function fhir(token, path, options = {}) {
  const res = await fetch(`${FHIR_BASE}/${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: 'application/fhir+json',
      ...(options.body ? { 'Content-Type': 'application/fhir+json' } : {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  return { status: res.status, location: res.headers.get('location'), headers: res.headers, json, text };
}

async function explore(token) {
  let patientId = PATIENT_ID || token.patient;
  if (!patientId) {
    const q = `family=${encodeURIComponent(FAMILY)}&given=${encodeURIComponent(GIVEN)}&birthdate=${encodeURIComponent(BIRTHDATE)}`;
    const r = await fhir(token, `Patient?${q}`);
    console.log(`\nPatient search (${q}) -> HTTP ${r.status}`);
    if (r.status >= 400) console.log(r.text.slice(0, 500));
    const entries = r.json?.entry || [];
    patientId = entries.find((e) => e.resource?.resourceType === 'Patient')?.resource?.id;
    // Epic returns HTTP 200 with an OperationOutcome when a search is rejected or finds nothing; show why.
    for (const e of entries.filter((x) => x.resource?.resourceType === 'OperationOutcome')) {
      for (const i of e.resource.issue || []) {
        console.log(`  Epic says: [${i.severity}] ${i.code} - ${i.details?.text || i.diagnostics || ''}`);
      }
    }
    if (!entries.length) console.log('  Raw response:', r.text.slice(0, 500));
  }
  if (!patientId) { console.log('No patient found. Set PATIENT_ID, or PATIENT_FAMILY/PATIENT_GIVEN/PATIENT_BIRTHDATE for another sandbox patient.'); return; }
  console.log('Patient ID:', patientId);

  const enc = await fhir(token, `Encounter?patient=${patientId}`);
  const encounters = (enc.json?.entry || []).filter((e) => e.resource?.resourceType === 'Encounter');
  console.log(`\nEncounters -> HTTP ${enc.status}, found ${encounters.length}`);
  const encounterId = encounters[0]?.resource?.id;
  if (encounterId) console.log('Using encounter:', encounterId);

  const docs = await fhir(token, `DocumentReference?patient=${patientId}&category=clinical-note`);
  const docCount = (docs.json?.entry || []).filter((e) => e.resource?.resourceType === 'DocumentReference').length;
  console.log(`\nExisting clinical notes -> HTTP ${docs.status}, found ${docCount}`);
  if (docs.status >= 400) console.log('  Response:', docs.text.slice(0, 500) || '(empty body)', '\n  WWW-Authenticate:', docs.headers?.get?.('www-authenticate') || '(none)');

  if (!WRITE) { console.log('\nRead-only run finished. Re-run with WRITE=1 to test write-back.'); return; }
  if (!encounterId) { console.log('\nEpic expects an encounter for a clinical note; none found, skipping write.'); return; }

  const instruction = 'ClearCare+ test care instruction: keep the wound dry for 48 hours, change the dressing daily, and return if fever exceeds 38C.';
  const note = {
    resourceType: 'DocumentReference',
    docStatus: 'final',
    type: { coding: [{ system: 'http://loinc.org', code: '11506-3', display: 'Progress note' }] },
    subject: { reference: `Patient/${patientId}` },
    content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(instruction).toString('base64') } }],
    context: { encounter: [{ reference: `Encounter/${encounterId}` }] },
  };

  const created = await fhir(token, 'DocumentReference', { method: 'POST', body: JSON.stringify(note) });
  console.log(`\nDocumentReference.Create -> HTTP ${created.status}`);
  if (created.location) console.log('Created at:', created.location);
  if (created.status >= 400) console.log('Response:', created.text);
}

main().catch((err) => { console.error(err); process.exit(1); });
