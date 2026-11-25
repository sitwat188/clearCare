import {
  REFERENCE_PREFIX,
  buildDocumentReference,
  buildNoteBody,
  htmlToText,
  withReference,
} from './epic-note.builder';

describe('epic-note.builder', () => {
  const instruction = {
    title: 'Wound care',
    type: 'medication',
    priority: 'high',
    content: 'Keep the wound dry for 48 hours.',
    assignedDate: '2026-11-20T10:00:00.000Z',
    providerName: 'Dr. Ada Smith',
    medicationDetails: {
      name: 'Cephalexin',
      dosage: '500',
      unit: 'mg',
      frequency: 'every 6 hours',
      sideEffects: ['nausea', 'rash'],
    },
  };

  it('builds a readable note with type-specific details', () => {
    const { body } = buildNoteBody(instruction);
    expect(body).toContain('Title: Wound care');
    expect(body).toContain('Type: Medication | Priority: high');
    expect(body).toContain('Assigned: 2026-11-20');
    expect(body).toContain('Provider: Dr. Ada Smith');
    expect(body).toContain('Instructions:\nKeep the wound dry for 48 hours.');
    expect(body).toContain('- Name: Cephalexin');
    expect(body).toContain('- Side effects: nausea; rash');
  });

  it('hashes only note content: same content, same hash; changed content, new hash', () => {
    const a = buildNoteBody(instruction);
    const b = buildNoteBody({ ...instruction });
    const c = buildNoteBody({ ...instruction, content: 'Keep the wound dry for 72 hours.' });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
  });

  it('ignores fields that are not part of the note (e.g. status), so a status change is not "out of date"', () => {
    const a = buildNoteBody(instruction);
    const b = buildNoteBody({ ...instruction, ...({ status: 'completed' } as object) });
    expect(a.hash).toBe(b.hash);
  });

  it('appends the reference line and builds a DocumentReference', () => {
    const text = withReference('Body', 'export-1');
    expect(text.endsWith(`${REFERENCE_PREFIX}export-1`)).toBe(true);
    const doc = buildDocumentReference({
      text,
      epicPatientId: 'P1',
      encounterId: 'E1',
      loinc: '11506-3',
      docStatus: 'final',
    });
    expect(doc).toMatchObject({
      resourceType: 'DocumentReference',
      docStatus: 'final',
      subject: { reference: 'Patient/P1' },
      context: { encounter: [{ reference: 'Encounter/E1' }] },
    });
    const data = (doc.content as Array<{ attachment: { data: string; contentType: string } }>)[0].attachment;
    expect(data.contentType).toBe('text/plain');
    expect(Buffer.from(data.data, 'base64').toString('utf8')).toBe(text);
  });

  it('converts Epic HTML back to plain text without keeping markup', () => {
    const html =
      '<html><head><style>p{}</style></head><body><p>Line one &amp; two</p><div>Line&nbsp;three<br/>four</div>' +
      '<script>alert(1)</script>ClearCare+ reference: abc</body></html>';
    const text = htmlToText(html);
    expect(text).toBe('Line one & two\nLine three\nfour\nClearCare+ reference: abc');
    expect(text).not.toMatch(/[<>]/);
  });
});
