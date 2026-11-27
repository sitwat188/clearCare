// MyChart POC: SMART on FHIR standalone launch (public client + PKCE).
// Node 18+. Run: node --env-file=.env mychart-poc.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

// Open the full URL in the default browser. Copying a long link from a terminal often cuts it
// where the line wraps, which Epic rejects with "The request is invalid" (error=4).
function openInBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return true;
  } catch { return false; }
}

const clean = (v) => (v || '').trim().replace(/^["']|["']$/g, '');
// Patients-audience app (MyChart login).
const CLIENT_ID = clean(process.env.EPIC_PATIENT_CLIENT_ID);
const REDIRECT_URI = clean(process.env.EPIC_REDIRECT_URI) || 'http://localhost:3000/callback';
const FHIR_BASE = clean(process.env.EPIC_FHIR_BASE) || 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4';
const AUTHORIZE_URL = 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/authorize';
const TOKEN_URL = 'https://fhir.epic.com/interconnect-fhir-oauth/oauth2/token';

if (!CLIENT_ID || CLIENT_ID.startsWith('PASTE_')) { console.error('Set EPIC_PATIENT_CLIENT_ID in .env to the MyChart app non-production client ID'); process.exit(1); }

// PKCE pair and state: new for every login, never reused.
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const state = crypto.randomBytes(16).toString('base64url');

const authUrl = AUTHORIZE_URL + '?' + new URLSearchParams({
  response_type: 'code',
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT_URI,
  scope: 'openid fhirUser',
  state,
  aud: FHIR_BASE,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString().replace(/\+/g, '%20');

const callback = new URL(REDIRECT_URI);
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, callback.origin);
  if (url.pathname !== callback.pathname) { res.writeHead(404).end(); return; }
  server.close();

  const error = url.searchParams.get('error');
  if (error) {
    res.end('Epic returned an error. See the terminal.');
    console.error('Epic error:', error, url.searchParams.get('error_description') || '');
    return;
  }
  if (url.searchParams.get('state') !== state) {
    res.end('State mismatch. Run the script again and use the new link.');
    return;
  }
  res.end('Signed in. You can close this tab and return to the terminal.');

  try {
    const token = await exchangeCode(url.searchParams.get('code'));
    await readPatientData(token);
  } catch (err) {
    console.error(err.message);
  }
});

server.listen(Number(callback.port || 80), () => {
  fs.writeFileSync('login-url.txt', authUrl + '\n');
  console.log('Callback server listening on', REDIRECT_URI);
  if (openInBrowser(authUrl)) console.log('Opened the MyChart login in your default browser.');
  console.log('If it did not open, copy the whole line from login-url.txt. Do not copy the link from this terminal.');
});

async function exchangeCode(code) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token exchange failed (HTTP ${res.status}): ${JSON.stringify(body)}`);
  console.log('Token OK. Patient:', body.patient);
  console.log('Scopes granted:', body.scope);
  console.log('Expires in:', body.expires_in, 'seconds');
  return body;
}

async function readPatientData(token) {
  const id = token.patient;
  const queries = {
    patient: `Patient/${id}`,
    labs: `Observation?patient=${id}&category=laboratory`,
    vitals: `Observation?patient=${id}&category=vital-signs`,
    conditions: `Condition?patient=${id}`,
    medications: `MedicationRequest?patient=${id}`,
    allergies: `AllergyIntolerance?patient=${id}`,
    encounters: `Encounter?patient=${id}`,
  };
  fs.mkdirSync('epic-output', { recursive: true });

  for (const [name, query] of Object.entries(queries)) {
    const records = [];
    const notes = [];
    let next = `${FHIR_BASE}/${query}`;
    let status = 0;

    while (next) {
      const res = await fetch(next, {
        headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/fhir+json' },
      });
      status = res.status;
      if (!res.ok) { notes.push((await res.text()).slice(0, 300)); break; }
      const body = await res.json();
      if (body.resourceType !== 'Bundle') { records.push(body); break; }
      for (const entry of body.entry || []) {
        if (entry.resource?.resourceType === 'OperationOutcome') {
          for (const issue of entry.resource.issue || []) notes.push(issue.details?.text || issue.diagnostics || issue.code);
        } else if (entry.resource) {
          records.push(entry.resource);
        }
      }
      next = body.link?.find((l) => l.relation === 'next')?.url;
    }

    fs.writeFileSync(`epic-output/${name}.json`, JSON.stringify(records, null, 2));
    console.log(`${name.padEnd(12)} HTTP ${status}  ${records.length} record(s)`);
    for (const note of notes) console.log('   Epic says:', note);
  }
  console.log('\nSaved to ./epic-output/');
}
