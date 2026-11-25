/**
 * Pure helpers for Epic clinical notes: building the note text from a care instruction, the FHIR
 * DocumentReference to create, and turning Epic's HTML rendering of a note back into plain text.
 */
import { createHash } from 'crypto';

/** Decrypted care instruction fields used in the note (shape returned by InstructionsService.getInstruction). */
export interface NoteInstruction {
  title?: string;
  type?: string;
  priority?: string;
  content?: string;
  assignedDate?: string | Date;
  expirationDate?: string | Date | null;
  providerName?: string;
  medicationDetails?: unknown;
  lifestyleDetails?: unknown;
  followUpDetails?: unknown;
  warningDetails?: unknown;
}

/** Non-PHI line at the end of every note; lets an interrupted send be matched to the note it created. */
export const REFERENCE_PREFIX = 'ClearCare+ reference: ';

const TYPE_LABELS: Record<string, string> = {
  medication: 'Medication',
  lifestyle: 'Lifestyle',
  'follow-up': 'Follow-up',
  warning: 'Warning signs',
};

const DETAIL_SECTIONS: Array<{ key: keyof NoteInstruction; heading: string; labels: Record<string, string> }> = [
  {
    key: 'medicationDetails',
    heading: 'Medication',
    labels: {
      name: 'Name',
      dosage: 'Dosage',
      unit: 'Unit',
      frequency: 'Frequency',
      duration: 'Duration',
      specialInstructions: 'Special instructions',
      sideEffects: 'Side effects',
      refillInformation: 'Refills',
    },
  },
  {
    key: 'lifestyleDetails',
    heading: 'Lifestyle',
    labels: {
      category: 'Category',
      instructions: 'Instructions',
      goals: 'Goals',
      milestones: 'Milestones',
      trackingRequirements: 'Tracking',
    },
  },
  {
    key: 'followUpDetails',
    heading: 'Follow-up',
    labels: {
      appointmentType: 'Appointment',
      timeframe: 'Timeframe',
      contactInformation: 'Contact',
      preparationInstructions: 'Preparation',
    },
  },
  {
    key: 'warningDetails',
    heading: 'Warning signs',
    labels: { symptoms: 'Symptoms', whenToSeekCare: 'When to seek care', emergencyContacts: 'Emergency contacts' },
  },
];

function formatDate(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function formatValue(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(formatValue).filter(Boolean).join('; ');
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        const s = formatValue(v);
        return s ? `${k}: ${s}` : '';
      })
      .filter(Boolean)
      .join(', ');
  }
  return String(value as string | number | boolean).trim();
}

/**
 * Note body (without the reference line) and its hash. The hash is what decides whether the note in
 * Epic still matches the instruction, so only content that appears in the note affects it.
 */
export function buildNoteBody(instruction: NoteInstruction): { body: string; hash: string } {
  const lines: string[] = ['ClearCare+ care instruction', ''];
  if (instruction.title) lines.push(`Title: ${instruction.title}`);
  const typeLabel = instruction.type ? (TYPE_LABELS[instruction.type] ?? instruction.type) : null;
  const meta = [typeLabel && `Type: ${typeLabel}`, instruction.priority && `Priority: ${instruction.priority}`].filter(
    Boolean,
  );
  if (meta.length) lines.push(meta.join(' | '));
  const assigned = formatDate(instruction.assignedDate);
  const expires = formatDate(instruction.expirationDate);
  if (assigned) lines.push(`Assigned: ${assigned}${expires ? ` (until ${expires})` : ''}`);
  if (instruction.providerName) lines.push(`Provider: ${instruction.providerName}`);

  if (instruction.content?.trim()) {
    lines.push('', 'Instructions:', instruction.content.trim());
  }

  for (const section of DETAIL_SECTIONS) {
    const details = instruction[section.key];
    if (!details || typeof details !== 'object') continue;
    const entries = Object.entries(details as Record<string, unknown>)
      .map(([k, v]) => [section.labels[k] ?? k, formatValue(v)] as const)
      .filter(([, v]) => v);
    if (!entries.length) continue;
    lines.push('', `${section.heading}:`);
    for (const [label, value] of entries) lines.push(`- ${label}: ${value}`);
  }

  const body = lines.join('\n');
  return { body, hash: createHash('sha256').update(body).digest('hex') };
}

/** Full note text sent to Epic: body plus the reference line for this push. */
export function withReference(body: string, exportId: string): string {
  return `${body}\n\n${REFERENCE_PREFIX}${exportId}`;
}

export function buildDocumentReference(input: {
  text: string;
  epicPatientId: string;
  encounterId: string;
  loinc: string;
  docStatus: 'final' | 'preliminary';
}): Record<string, unknown> {
  return {
    resourceType: 'DocumentReference',
    status: 'current',
    docStatus: input.docStatus,
    type: { coding: [{ system: 'http://loinc.org', code: input.loinc }] },
    category: [
      {
        coding: [
          {
            system: 'http://hl7.org/fhir/us/core/CodeSystem/us-core-documentreference-category',
            code: 'clinical-note',
          },
        ],
      },
    ],
    subject: { reference: `Patient/${input.epicPatientId}` },
    content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(input.text, 'utf8').toString('base64') } }],
    context: { encounter: [{ reference: `Encounter/${input.encounterId}` }] },
  };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Plain text from Epic's HTML rendering of a note. The result is never rendered as HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ent: string) => {
      if (ent[0] === '#') {
        const code = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[ent.toLowerCase()] ?? m;
    })
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
