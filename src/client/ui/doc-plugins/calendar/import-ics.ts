/**
 * .ics → Calendar importer (the calendar plugin's DocImporter). Loaded on
 * demand, so the ICS parser stays out of the main chunk.
 */
import { createDoc } from '../../worker-api';
import { icsToEvent } from './ics-parser';
import type { ImportProgress } from '../types';

/** Parse an .ics file into a new Calendar document; resolves to its id. */
export async function importIcsFile(file: File, onProgress: (status: ImportProgress) => void): Promise<string> {
  onProgress({ label: 'Reading .ics file...', progress: 0 });
  const text = await file.text();
  onProgress({ label: 'Parsing events...', progress: 30 });
  await new Promise(r => setTimeout(r, 0));
  const parsed = icsToEvent(text);
  onProgress({ label: 'Saving calendar...', progress: 80 });
  await new Promise(r => setTimeout(r, 0));
  const calName = file.name.replace(/\.ics$/i, '') || 'Imported';
  const events: Record<string, any> = {};
  for (const { uid, event } of parsed) events[uid] = event;
  const { docId } = await createDoc({ '@type': 'Calendar', name: calName, events }, { type: 'Calendar', name: calName });
  return docId;
}
