/**
 * The college's own journal, kept in this browser only: the public keys of the key files it has
 * created or opened, and the marksheets it has signed. The log monitor compares the public log with it,
 * so a key or marksheet under the college's name that the college never made stands out.
 *
 * It holds no secrets (public keys and hashes only). Staff on several computers can export it on one
 * and import it on another.
 */

export interface Journal {
  format: 'eduvault.issuer-journal/v1';
  institutionId: string;
  keys: { keyId: string; publicKey: string; addedAt: string }[];
  documents: { documentId: string; documentHash: string; signedAt: string }[];
}

const KEY = (institutionId: string) => `ev-journal:${institutionId}`;

export function readJournal(institutionId: string): Journal {
  try {
    const raw = localStorage.getItem(KEY(institutionId));
    if (raw) {
      const j = JSON.parse(raw) as Journal;
      if (j.format === 'eduvault.issuer-journal/v1' && j.institutionId === institutionId) return j;
    }
  } catch {
    /* storage unavailable or damaged: start empty */
  }
  return { format: 'eduvault.issuer-journal/v1', institutionId, keys: [], documents: [] };
}

function write(j: Journal) {
  try {
    localStorage.setItem(KEY(j.institutionId), JSON.stringify(j));
  } catch {
    /* storage unavailable */
  }
}

export function journalKey(institutionId: string, keyId: string, publicKey: string) {
  const j = readJournal(institutionId);
  if (!j.keys.some((k) => k.publicKey === publicKey)) {
    j.keys.push({ keyId, publicKey, addedAt: new Date().toISOString() });
    write(j);
  }
}

export function journalDocument(institutionId: string, documentId: string, documentHash: string) {
  const j = readJournal(institutionId);
  if (!j.documents.some((d) => d.documentHash === documentHash)) {
    j.documents.push({ documentId, documentHash, signedAt: new Date().toISOString() });
    write(j);
  }
}

/** Adds another computer's journal to this one. Returns how many new items were added. */
export function importJournal(institutionId: string, text: string) {
  const other = JSON.parse(text) as Journal;
  if (other.format !== 'eduvault.issuer-journal/v1') throw new Error('This is not an EduVault journal file.');
  if (other.institutionId !== institutionId) throw new Error('This journal belongs to a different institution.');
  const j = readJournal(institutionId);
  let added = 0;
  for (const k of other.keys ?? []) if (!j.keys.some((x) => x.publicKey === k.publicKey)) (j.keys.push(k), added++);
  for (const d of other.documents ?? []) if (!j.documents.some((x) => x.documentHash === d.documentHash)) (j.documents.push(d), added++);
  write(j);
  return added;
}

export function downloadJournal(institutionId: string) {
  const j = readJournal(institutionId);
  const url = URL.createObjectURL(new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `eduvault-journal-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
