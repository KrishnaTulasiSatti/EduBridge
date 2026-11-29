import { KeyRound } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { KEY_PIN_LABELS, type KeyPinState, type LogWitnessDTO, type TrustedKeyDTO } from '@edubridge/shared';
import { EmptyState, PageHeader, Skeleton } from '@/components/dashboard/widgets';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Field, Textarea } from '@/components/ui/input';
import { api, getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/student';

const pinTone: Record<KeyPinState, BadgeTone> = { TRUSTED: 'success', NEW_KEY: 'warning', CHANGED: 'danger', BLOCKED: 'neutral' };

export function KeyPinBadge({ state }: { state: KeyPinState }) {
  return <Badge tone={pinTone[state]}>{KEY_PIN_LABELS[state]}</Badge>;
}

/** Model B: EduBridge's view of EduVault's public log. */
function LogWitnessCard() {
  const [w, setW] = useState<LogWitnessDTO | null>(null);
  const [busy, setBusy] = useState<'check' | 'reset' | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    api.get<LogWitnessDTO>('/eduvault-log').then((r) => setW(r.data)).catch(() => setW({}));
  }, []);

  const run = async (what: 'check' | 'reset') => {
    setBusy(what);
    try {
      const { data } = await api.post<LogWitnessDTO>(`/eduvault-log/${what}`);
      setW(data);
      if (what === 'check') toast[data.alarm ? 'error' : 'success'](data.alarm ? 'The log check found a problem' : 'EduVault’s log is consistent');
      else toast.success('Witness reset');
      setConfirmReset(false);
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="mb-6">
      <CardHeader
        title="EduVault public log"
        description="Every key certificate and marksheet is recorded in an append-only log. EduBridge checks that its history is never changed."
        action={
          <Button size="sm" variant="secondary" loading={busy === 'check'} onClick={() => run('check')}>
            Check now
          </Button>
        }
      />
      <CardBody>
        {!w ? (
          <Skeleton className="h-12" />
        ) : w.alarm ? (
          <Alert tone="danger" title="EduVault showed a different history">
            {w.alarm.detail} Seen on {formatDate(w.alarm.at, true)}. Marksheets go to review until this is resolved. Contact the EduVault
            administrator before resetting.
            <div className="mt-3">
              <Button size="sm" variant="danger" onClick={() => setConfirmReset(true)}>
                Reset witness
              </Button>
            </div>
          </Alert>
        ) : w.treeSize === undefined ? (
          <p className="text-sm text-muted-foreground">Not checked yet. It is checked on the next EduVault import, or with Check now.</p>
        ) : (
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-[13px] text-muted-foreground">Entries</dt>
              <dd className="mt-0.5 font-medium">{w.treeSize}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-[13px] text-muted-foreground">Root hash</dt>
              <dd className="mt-0.5 break-all font-mono text-[12.5px]">{w.rootHash}</dd>
            </div>
            <div>
              <dt className="text-[13px] text-muted-foreground">Last checked</dt>
              <dd className="mt-0.5">{formatDate(w.checkedAt, true)}</dd>
            </div>
          </dl>
        )}
      </CardBody>
      <Dialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Reset the log witness?"
        description="EduBridge will accept EduVault’s current log as the new starting point. Do this only after the cause is understood. The alarm stays in the audit log."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy === 'reset'} onClick={() => run('reset')}>
              Reset
            </Button>
          </>
        }
      />
    </Card>
  );
}

const reasonText: Record<TrustedKeyDTO['reason'], string> = {
  FIRST_KEY: 'First key seen for this college',
  NEW_KEY: 'The college started using another key',
  KEY_CHANGED: 'A different public key appeared under a key ID EduBridge already knew',
};

export default function CollegeKeysPage() {
  const [data, setData] = useState<{ items: TrustedKeyDTO[]; rootConfigured: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ key: TrustedKeyDTO; to: 'TRUSTED' | 'BLOCKED' } | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api
      .get<{ items: TrustedKeyDTO[]; rootConfigured: boolean }>('/trusted-keys')
      .then((r) => setData(r.data))
      .catch((e) => setError(getErrorMessage(e)));
  }, []);
  useEffect(load, [load]);

  const decide = async () => {
    if (!deciding) return;
    setBusy(true);
    try {
      const { data: res } = await api.patch<{ key: TrustedKeyDTO }>(`/trusted-keys/${deciding.key.id}`, { status: deciding.to, note: note.trim() || undefined });
      setData((d) => d && { ...d, items: d.items.map((k) => (k.id === res.key.id ? res.key : k)) });
      toast.success(deciding.to === 'TRUSTED' ? 'Key approved' : 'Key blocked');
      setDeciding(null);
      setNote('');
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const waiting = data?.items.filter((k) => k.status === 'PENDING').length ?? 0;

  return (
    <>
      <PageHeader
        title="College keys"
        description="EduBridge remembers the signing key of each college. A new or changed key is held here until you approve it, even when EduVault has certified it."
      />
      {error && <Alert tone="danger" className="mb-6">{error}</Alert>}
      {data && !data.rootConfigured && (
        <Alert tone="warning" className="mb-6" title="EduVault import is switched off">
          Set EDUVAULT_ROOT_PUBLIC_KEY in the EduBridge API settings. Type it from the EduVault administrator’s own record, not from EduVault’s server.
        </Alert>
      )}
      {waiting > 0 && (
        <Alert tone="warning" className="mb-6" title={`${waiting} key${waiting > 1 ? 's' : ''} waiting for your decision`}>
          Before approving, call the college on a number from its official website and confirm the fingerprint. Marksheets signed with a
          waiting key go to manual review.
        </Alert>
      )}

      <LogWitnessCard />

      <Card>
        {!data ? (
          <div className="p-5">
            <Skeleton className="h-32" />
          </div>
        ) : data.items.length === 0 ? (
          <EmptyState icon={KeyRound} title="No college keys yet" text="A college’s key is saved here the first time a student imports a marksheet it signed." className="py-12" />
        ) : (
          <ul className="divide-y divide-border">
            {data.items.map((k) => (
              <li key={k.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:px-6">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[15px] font-medium">{k.institutionName}</span>
                    <span className="text-[13px] text-subtle">{k.institutionCode}</span>
                    <KeyPinBadge state={k.state} />
                    {k.custody === 'EDUVAULT' && <Badge>Older EduVault-held key</Badge>}
                  </div>
                  <p className="mt-1 break-all font-mono text-[13px] tracking-wide">{k.fingerprint}</p>
                  <p className="mt-0.5 text-[13px] text-muted-foreground">
                    {k.keyId} · {reasonText[k.reason]} · first seen {formatDate(k.firstSeenAt)} · {k.documents} marksheet{k.documents === 1 ? '' : 's'}
                    {k.certificateValidTo && ` · certified until ${formatDate(k.certificateValidTo)}`}
                  </p>
                  {k.decidedAt && (
                    <p className="mt-0.5 text-[13px] text-subtle">
                      {k.status === 'TRUSTED' ? 'Approved' : 'Blocked'} by {k.decidedBy ?? 'an admin'} on {formatDate(k.decidedAt)}
                      {k.note ? ` · ${k.note}` : ''}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  {k.status !== 'TRUSTED' && (
                    <Button size="sm" variant="secondary" onClick={() => setDeciding({ key: k, to: 'TRUSTED' })}>
                      Approve
                    </Button>
                  )}
                  {k.status !== 'BLOCKED' && (
                    <Button size="sm" variant="ghost" className="text-danger hover:text-danger" onClick={() => setDeciding({ key: k, to: 'BLOCKED' })}>
                      Block
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Dialog
        open={!!deciding}
        onClose={() => setDeciding(null)}
        title={deciding?.to === 'TRUSTED' ? 'Approve this key?' : 'Block this key?'}
        description={
          deciding?.to === 'TRUSTED'
            ? 'New marksheets signed with it can be verified automatically. Marksheets already imported keep their result; reviewers decide those.'
            : 'Marksheets signed with it will be rejected. Use this if the college says the key is not theirs.'
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeciding(null)}>
              Cancel
            </Button>
            <Button variant={deciding?.to === 'BLOCKED' ? 'danger' : 'primary'} loading={busy} onClick={decide}>
              {deciding?.to === 'TRUSTED' ? 'Approve' : 'Block'}
            </Button>
          </>
        }
      >
        {deciding && (
          <div className="space-y-4">
            <p className="rounded-lg bg-sunken px-4 py-3 font-mono text-[15px] tracking-wide">{deciding.key.fingerprint}</p>
            <Field label="Note" htmlFor="key-note" optional hint="For example “Confirmed by phone with the exam cell”">
              <Textarea id="key-note" value={note} onChange={(e) => setNote(e.target.value)} className="min-h-16" maxLength={300} />
            </Field>
          </div>
        )}
      </Dialog>
    </>
  );
}
