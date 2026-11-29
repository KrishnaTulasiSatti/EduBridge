import { sha256 } from '@noble/hashes/sha2.js';
import * as ed from '@noble/ed25519';
import { Contract, JsonRpcProvider } from 'ethers';
import { Check, Download, RefreshCw, ShieldAlert, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ANCHOR_ABI, auditLog, canonicalJson, type LogAudit, type LogEntryData, type SignedTreeHead } from '@eduvault/shared';
import { EmptyState, PageHeader, Skeleton } from '@/components/dashboard/widgets';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { useAuth } from '@/context/AuthContext';
import { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { downloadJournal, importJournal, journalDocument, readJournal } from '@/lib/journal';
import { fromB64url } from '@/lib/keyfile';
import { vaultApi } from '@/lib/vault';
import sepolia from '../../../../chain/deployments/sepolia.json';

/**
 * The college's own check of the public log, run entirely in this browser:
 *  1. the signed tree head is checked with the log key;
 *  2. every entry is downloaded and the tree is rebuilt here, so the server cannot show entries that
 *     differ from what it signed;
 *  3. the newest anchor is read directly from the blockchain, so the server cannot show the college a
 *     different log from the one it shows verifiers;
 *  4. keys and marksheets under the college's name are compared with this computer's journal.
 */

const H = (d: Uint8Array) => sha256(d);
const RPC = import.meta.env.VITE_CHAIN_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
const CONTRACT = import.meta.env.VITE_ANCHOR_CONTRACT || sepolia.address;

interface Result {
  head: SignedTreeHead;
  headSigned: boolean;
  anchor?: { treeSize: number; rootHash: string; timestamp: string; ageMinutes: number };
  chainError?: string;
  audit: LogAudit;
  entries: number;
  checkedAt: string;
}

async function fetchAllEntries(total: number) {
  const out: LogEntryData[] = [];
  while (out.length < total) {
    const page = await vaultApi.logEntries(out.length, 200);
    if (!page.items.length) break;
    out.push(...page.items.map((e) => e.data));
  }
  return out;
}

async function readAnchor() {
  const c = new Contract(CONTRACT, ANCHOR_ABI, new JsonRpcProvider(RPC, undefined, { staticNetwork: true }));
  const n = Number(await c.anchorCount());
  if (!n) return undefined;
  const a = await c.latest();
  const ts = Number(a.timestamp) * 1000;
  return { treeSize: Number(a.treeSize), rootHash: String(a.rootHash).replace(/^0x/, ''), timestamp: new Date(ts).toISOString(), ageMinutes: (Date.now() - ts) / 60000 };
}

function Row({ ok, label, children }: { ok: boolean | null; label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 py-2.5">
      <span className="mt-0.5 shrink-0">
        {ok === null ? <span className="block size-4 rounded-full border border-border-strong" /> : ok ? <Check className="size-4 text-success" /> : <X className="size-4 text-danger" />}
      </span>
      <div className="min-w-0 text-sm">
        <p className="font-medium">{label}</p>
        <div className="mt-0.5 text-[13px] text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

export default function LogMonitorPage() {
  const { user } = useAuth();
  const institutionId = user!.institution!.id;
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const run = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const head = await vaultApi.logHead();
      const digest = sha256(new TextEncoder().encode(canonicalJson(head.head)));
      let headSigned = false;
      try {
        headSigned = await ed.verifyAsync(fromB64url(head.signature.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')), digest, fromB64url(head.logPublicKey));
      } catch {
        headSigned = false;
      }
      const entries = await fetchAllEntries(head.head.treeSize);
      let anchor: Result['anchor'];
      let chainError: string | undefined;
      try {
        anchor = await readAnchor();
      } catch (e) {
        chainError = (e as Error).message.slice(0, 120);
      }
      const journal = readJournal(institutionId);
      const audit = auditLog(
        {
          entries,
          head: head.head,
          anchor,
          institutionId,
          knownPublicKeys: journal.keys.map((k) => k.publicKey),
          knownDocumentHashes: journal.documents.map((d) => d.documentHash),
        },
        H,
      );
      setResult({ head, headSigned, anchor, chainError, audit, entries: entries.length, checkedAt: new Date().toISOString() });
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [institutionId]);

  useEffect(() => {
    void run();
  }, [run]);

  const confirmMine = (documentId: string, documentHash: string) => {
    journalDocument(institutionId, documentId, documentHash);
    toast.success('Added to this computer’s journal');
    void run();
  };

  const onImport = async (f?: File) => {
    if (!f) return;
    try {
      const added = importJournal(institutionId, await f.text());
      toast.success(added ? `Added ${added} item(s) from the other computer` : 'Nothing new in that journal');
      void run();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const a = result?.audit;
  const integrityOk = !!result && result.headSigned && !!a?.entriesMatchHead;
  const anchorOk = a?.anchor === 'MATCH';
  // A log that grew long after the newest anchor may be hiding entries from this view.
  const stale = !!result?.anchor && result.head.head.treeSize > result.anchor.treeSize && result.anchor.ageMinutes > 90;
  const alerts = (a?.unknownKeys ?? 0) + (a?.unknownDocuments ?? 0);

  return (
    <>
      <PageHeader
        title="Log monitor"
        description="Checks the public log from this computer: that it is complete and matches the blockchain, and that every key and marksheet under your institution’s name is one you made."
        actions={
          <Button variant="secondary" loading={busy} onClick={() => void run()}>
            <RefreshCw /> Check again
          </Button>
        }
      />
      {error && <Alert tone="danger" className="mb-6">{error}</Alert>}
      {result && alerts > 0 && (
        <Alert tone="danger" className="mb-6" title="Items under your name that this computer did not make">
          If your institution did not create them, retire your signing key on the Signing key page and contact the EduVault
          administrator and EduBridge at once. If another computer of yours made them, import that computer’s journal below.
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_1.3fr]">
        <div className="space-y-6">
          <Card>
            <CardHeader title="Log integrity" description={result ? `Checked ${formatDate(result.checkedAt, true)}` : undefined} />
            <CardBody className="divide-y divide-border py-2">
              {!result ? (
                <Skeleton className="my-3 h-24" />
              ) : (
                <>
                  <Row ok={result.headSigned} label="Signed tree head">
                    {result.head.head.treeSize} entries, signed by the log key
                  </Row>
                  <Row ok={a!.entriesMatchHead} label="Entries rebuild the signed root">
                    {result.entries} entries downloaded and hashed in this browser
                  </Row>
                  <Row
                    ok={result.chainError ? null : a!.anchor === 'NONE' ? null : anchorOk && !stale}
                    label="Matches the blockchain"
                  >
                    {result.chainError
                      ? `The blockchain could not be read: ${result.chainError}`
                      : !result.anchor
                        ? 'No anchor on the blockchain yet.'
                        : anchorOk
                          ? `Contains the newest anchor (${result.anchor.treeSize} entries, ${formatDate(result.anchor.timestamp, true)})${stale ? ' — but nothing was anchored for a long time while the log grew' : ''}.`
                          : a!.anchor === 'BEHIND'
                            ? 'The log shown here is SMALLER than the anchored one. Entries are hidden from you.'
                            : 'The log shown here DIFFERS from the one anchored on the blockchain.'}
                  </Row>
                </>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="This computer’s journal" description="Keys and marksheets made here are recorded automatically. No secrets are stored." />
            <CardBody className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {readJournal(institutionId).keys.length} key(s) and {readJournal(institutionId).documents.length} marksheet(s) recorded.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => downloadJournal(institutionId)}>
                  <Download /> Export
                </Button>
                <Button size="sm" variant="secondary" onClick={() => fileInput.current?.click()}>
                  <Upload /> Import from another computer
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,application/json"
                  className="sr-only"
                  aria-label="Journal file"
                  onChange={(e) => {
                    void onImport(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </div>
            </CardBody>
          </Card>
        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader title="Signing keys certified for your institution" />
            {!a ? (
              <CardBody>
                <Skeleton className="h-16" />
              </CardBody>
            ) : a.keys.length === 0 ? (
              <EmptyState icon={ShieldAlert} title="No keys in the log yet" className="py-8" />
            ) : (
              <ul className="divide-y divide-border">
                {a.keys.map((k) => (
                  <li key={k.index} className="flex items-center gap-3 px-5 py-3 sm:px-6">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[13px]">{k.keyId}</span>
                      <span className="block text-[13px] text-muted-foreground">
                        Log entry #{k.index}
                        {k.retiredAt ? ` · retired ${formatDate(k.retiredAt)}` : ''}
                      </span>
                    </span>
                    {k.known ? <Badge tone="success">Your key file</Badge> : <Badge tone="danger">Not recognised</Badge>}
                  </li>
                ))}
              </ul>
            )}
            <CardBody className="border-t border-border py-3 text-[13px] text-subtle">
              A key is recognised once its key file has been created or opened on this computer.
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Marksheets issued under your name" />
            {!a ? (
              <CardBody>
                <Skeleton className="h-24" />
              </CardBody>
            ) : a.issued.length === 0 ? (
              <EmptyState icon={ShieldAlert} title="No marksheets in the log yet" className="py-8" />
            ) : (
              <ul className="max-h-[420px] divide-y divide-border overflow-y-auto scrollbar-soft">
                {[...a.issued].reverse().map((d) => (
                  <li key={d.index} className="flex flex-wrap items-center gap-3 px-5 py-3 sm:px-6">
                    <span className="min-w-0 flex-1">
                      <span className="block font-mono text-[13px]">{d.documentId}</span>
                      <span className="block text-[13px] text-muted-foreground">
                        Signed with {d.keyId}
                        {d.revoked ? ' · revoked' : ''}
                      </span>
                    </span>
                    {d.known ? (
                      <Badge tone="success">Signed on this computer</Badge>
                    ) : (
                      <>
                        <Badge tone="danger">Not in this journal</Badge>
                        <Button size="sm" variant="ghost" onClick={() => confirmMine(d.documentId, d.documentHash)}>
                          It is ours
                        </Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
