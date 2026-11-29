import { ListTree } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { LOG_ENTRY_LABELS, type AnchorsResponse, type LogEntryDTO, type SignedTreeHead } from '@eduvault/shared';
import { EmptyState, PageHeader, Skeleton } from '@/components/dashboard/widgets';
import { Logo, SimulationNotice } from '@/components/brand/Logo';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { fingerprintOf } from '@/lib/keyfile';
import { vaultApi } from '@/lib/vault';

const PAGE = 50;
const tone: Record<LogEntryDTO['data']['type'], BadgeTone> = {
  KEY_CERTIFIED: 'success',
  KEY_RETIRED: 'neutral',
  MARKSHEET_ISSUED: 'primary',
  MARKSHEET_REVOKED: 'danger',
};

function describe(e: LogEntryDTO) {
  const d = e.data;
  switch (d.type) {
    case 'KEY_CERTIFIED':
      return `${d.keyId}${d.custody === 'EDUVAULT' ? ' (older EduVault-held key)' : ''}`;
    case 'KEY_RETIRED':
      return `${d.keyId} · retired ${formatDate(d.retiredAt)}`;
    case 'MARKSHEET_ISSUED':
      return `${d.documentId} · signed with ${d.keyId}`;
    case 'MARKSHEET_REVOKED':
      return d.documentId;
  }
}

/**
 * The public transparency log: every key certificate, key retirement, issued and revoked marksheet,
 * in order. It holds IDs and hashes only, no student details.
 */
export default function PublicLogPage({ standalone = false }: { standalone?: boolean }) {
  const [head, setHead] = useState<SignedTreeHead | null>(null);
  const [items, setItems] = useState<LogEntryDTO[]>([]);
  const [from, setFrom] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fp, setFp] = useState('');
  const [anchors, setAnchors] = useState<AnchorsResponse | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        void vaultApi.logAnchors().then(setAnchors, () => setAnchors({ chain: null, items: [] }));
        const h = await vaultApi.logHead();
        setHead(h);
        setFp(await fingerprintOf(h.logPublicKey));
        const start = Math.max(0, h.head.treeSize - PAGE);
        setItems((await vaultApi.logEntries(start, PAGE)).items.reverse());
        setFrom(start);
      } catch (e) {
        setError(getErrorMessage(e));
      }
    })();
  }, []);

  const older = async () => {
    setLoading(true);
    try {
      const start = Math.max(0, from - PAGE);
      const page = await vaultApi.logEntries(start, from - start);
      setItems((list) => [...list, ...page.items.reverse()]);
      setFrom(start);
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const body = (
    <>
      <PageHeader
        title="Public log"
        description="An append-only record of every key certificate and every issued or revoked marksheet. Entries can be added but never changed, and services such as EduBridge check that."
      />
      {error && <Alert tone="danger" className="mb-6">{error}</Alert>}

      <Card className="mb-6">
        <CardHeader title="Current signed tree head" />
        <CardBody>
          {!head ? (
            <Skeleton className="h-16" />
          ) : (
            <dl className="grid gap-4 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-[13px] text-muted-foreground">Entries</dt>
                <dd className="mt-0.5 text-[17px] font-medium">{head.head.treeSize}</dd>
              </div>
              <div className="sm:col-span-3">
                <dt className="text-[13px] text-muted-foreground">Root hash (SHA-256 Merkle tree)</dt>
                <dd className="mt-0.5 break-all font-mono text-[12.5px]">{head.head.rootHash}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-muted-foreground">Signed</dt>
                <dd className="mt-0.5">{formatDate(head.head.timestamp, true)}</dd>
              </div>
              <div className="sm:col-span-3">
                <dt className="text-[13px] text-muted-foreground">Log key fingerprint</dt>
                <dd className="mt-0.5 font-mono text-[12.5px]">{fp}</dd>
              </div>
            </dl>
          )}
        </CardBody>
      </Card>

      {anchors?.chain && (
        <Card className="mb-6">
          <CardHeader
            title="Blockchain anchors"
            description={`Every few minutes the log’s size and root are written to a smart contract on ${anchors.chain.name}. Anchors can never be changed, and their time is set by the chain.`}
          />
          <CardBody className="space-y-3">
            <p className="break-all font-mono text-[12.5px] text-muted-foreground">
              Contract{' '}
              {anchors.chain.explorerUrl ? (
                <a className="text-primary-ink hover:underline" href={`${anchors.chain.explorerUrl}/address/${anchors.chain.contract}`} target="_blank" rel="noreferrer">
                  {anchors.chain.contract}
                </a>
              ) : (
                anchors.chain.contract
              )}
            </p>
            {anchors.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">No anchors yet. The first one is made a few minutes after the log has entries.</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {anchors.items.slice(0, 10).map((a) => (
                  <li key={a.index} className="flex flex-col gap-1 px-4 py-2.5 text-[13px] sm:flex-row sm:items-center sm:gap-4">
                    <span className="w-24 shrink-0 font-mono text-subtle">Anchor {a.index}</span>
                    <span className="shrink-0">{a.treeSize} entries</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-subtle" title={a.rootHash}>
                      {a.rootHash}
                    </span>
                    {anchors.chain?.explorerUrl ? (
                      <a className="shrink-0 font-mono text-primary-ink hover:underline" href={`${anchors.chain.explorerUrl}/tx/${a.txHash}`} target="_blank" rel="noreferrer">
                        {a.txHash.slice(0, 10)}…
                      </a>
                    ) : (
                      <span className="shrink-0 font-mono text-subtle">{a.txHash.slice(0, 10)}…</span>
                    )}
                    <span className="shrink-0 text-muted-foreground">{formatDate(a.timestamp, true)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader title="Entries" description="Newest first. No names or marks are stored here, only IDs and hashes." />
        {!head ? (
          <CardBody>
            <Skeleton className="h-32" />
          </CardBody>
        ) : items.length === 0 ? (
          <EmptyState icon={ListTree} title="The log is empty" className="py-12" />
        ) : (
          <>
            <ul className="divide-y divide-border">
              {items.map((e) => (
                <li key={e.index} className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-center sm:gap-4 sm:px-6">
                  <span className="w-14 shrink-0 font-mono text-[13px] text-subtle">#{e.index}</span>
                  <Badge tone={tone[e.data.type]} className="w-fit">
                    {LOG_ENTRY_LABELS[e.data.type]}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{describe(e)}</span>
                  <span className="shrink-0 font-mono text-[12px] text-subtle" title={e.leafHash}>
                    {e.leafHash.slice(0, 12)}…
                  </span>
                  <span className="shrink-0 text-[13px] text-muted-foreground">{formatDate(e.createdAt, true)}</span>
                </li>
              ))}
            </ul>
            {from > 0 && (
              <div className="border-t border-border px-5 py-3 sm:px-6">
                <Button size="sm" variant="ghost" loading={loading} onClick={older}>
                  Show older entries
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );

  if (!standalone) return body;
  return (
    <div className="min-h-dvh">
      <header className="mx-auto flex h-16 max-w-5xl items-center justify-between px-6">
        <Logo />
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <Link to="/" className="text-sm text-muted-foreground hover:text-foreground">
            Home
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 pb-16 pt-6">
        <SimulationNotice className="mb-6" />
        {body}
      </main>
    </div>
  );
}
