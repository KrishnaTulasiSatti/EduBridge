import { Download, KeyRound } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { SIGNING_KEY_STATUS_LABELS, keyRegistrationMessage, type InstitutionKeyDTO, type KeyFile, type SigningKeyStatus } from '@eduvault/shared';
import { DefinitionList, EmptyState, PageHeader, Skeleton } from '@/components/dashboard/widgets';
import { KeyFileUnlock } from '@/components/keys/KeyFileUnlock';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Checkbox, Field, Input, Textarea } from '@/components/ui/input';
import { useAuth } from '@/context/AuthContext';
import { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { journalKey } from '@/lib/journal';
import { createKeyFile, downloadKeyFile, fingerprintOf, generateKeyPair, rememberKey, signText, useOpenedKey } from '@/lib/keyfile';
import { useLoad, vaultApi } from '@/lib/vault';

const statusTone: Record<SigningKeyStatus, BadgeTone> = { ACTIVE: 'success', AWAITING_CERTIFICATE: 'warning', RETIRED: 'neutral' };

export function KeyStatusBadge({ status }: { status: SigningKeyStatus }) {
  return <Badge tone={statusTone[status]}>{SIGNING_KEY_STATUS_LABELS[status]}</Badge>;
}

/** Fingerprint worked out in this browser from the public key, so it does not depend on what the server says. */
function useFingerprint(publicKey?: string) {
  const [fp, setFp] = useState('');
  useEffect(() => {
    if (publicKey) void fingerprintOf(publicKey).then(setFp);
  }, [publicKey]);
  return fp;
}

function Fingerprint({ publicKey }: { publicKey: string }) {
  const fp = useFingerprint(publicKey);
  return <span className="font-mono text-[13px] tracking-wide">{fp || '…'}</span>;
}

function CreateKey({ replacing, onCreated }: { replacing?: InstitutionKeyDTO; onCreated: () => void }) {
  const { user } = useAuth();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ file: KeyFile; fingerprint: string } | null>(null);

  const tooShort = password.length > 0 && password.length < 12;
  const mismatch = again.length > 0 && again !== password;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { secretKey, publicKey } = await generateKeyPair();
      // Proves to EduVault that this browser holds the private key, without sending it.
      const proof = await signText(keyRegistrationMessage(user!.institution!.id, publicKey), secretKey);
      const key = await vaultApi.registerKey(publicKey, proof);
      const label = `${user!.institution!.name} signing key`;
      const file = await createKeyFile(secretKey, { purpose: 'INSTITUTION', keyId: key.keyId, label, publicKey }, password);
      downloadKeyFile(file);
      journalKey(user!.institution!.id, key.keyId, publicKey);
      rememberKey('INSTITUTION', { keyId: key.keyId, label, publicKey, secretKey });
      setCreated({ file, fingerprint: await fingerprintOf(publicKey) });
      setPassword('');
      setAgain('');
      onCreated();
    } catch (err) {
      setError(getErrorMessage(err, 'The key could not be created. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <div className="space-y-4">
        <Alert tone="success" title="Key created and saved">
          Your browser downloaded <span className="font-mono text-[13px]">{created.file.keyId}.eduvault-key.json</span>. Keep it with the
          password somewhere safe, and keep a second copy. EduVault cannot recover it.
        </Alert>
        <div className="rounded-lg border border-border px-4 py-3">
          <p className="text-[13px] text-muted-foreground">Fingerprint to read to the EduVault administrator</p>
          <p className="mt-1 font-mono text-[15px] tracking-wide">{created.fingerprint}</p>
        </div>
        <Button variant="secondary" onClick={() => downloadKeyFile(created.file)}>
          <Download /> Download the key file again
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-muted-foreground">
        <li>The key is made in this browser. Only its public half is sent to EduVault.</li>
        <li>The private half is saved as a file locked with the password you choose here.</li>
        <li>You open that file each time you issue marksheets. Without it, nobody can sign for your institution, not even EduVault.</li>
      </ul>
      {replacing && (
        <Alert tone="warning">
          {replacing.status === 'AWAITING_CERTIFICATE'
            ? 'This replaces your key that is still waiting for its certificate.'
            : 'Your current key keeps working until the new key is certified. Then it is retired automatically.'}
        </Alert>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Key file password" htmlFor="kp" hint="At least 12 characters" error={tooShort ? 'Use at least 12 characters' : undefined}>
          <Input id="kp" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label="Type it again" htmlFor="kp2" error={mismatch ? 'The passwords do not match' : undefined}>
          <Input id="kp2" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </Field>
      </div>
      <Checkbox
        checked={understood}
        onChange={(e) => setUnderstood(e.target.checked)}
        label="I understand EduVault cannot recover a lost key file or password"
        description="If they are lost, create a new key and ask for it to be certified again."
      />
      {error && <Alert tone="danger">{error}</Alert>}
      <Button type="submit" loading={busy} disabled={password.length < 12 || again !== password || !understood}>
        <KeyRound /> Create key and download file
      </Button>
    </form>
  );
}

export default function SigningKeyPage() {
  const { user } = useAuth();
  const { data: keys, setData, error, reload } = useLoad(vaultApi.signingKeys);
  const opened = useOpenedKey('INSTITUTION');
  const [retiring, setRetiring] = useState<InstitutionKeyDTO | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const canWrite = user?.institution?.status === 'ACTIVE';

  const active = keys?.find((k) => k.status === 'ACTIVE');
  const awaiting = keys?.find((k) => k.status === 'AWAITING_CERTIFICATE');
  const current = awaiting ?? active;
  const older = keys?.filter((k) => k.status === 'RETIRED') ?? [];
  const currentFp = useFingerprint(current?.publicKey);

  const retire = async () => {
    if (!retiring) return;
    setBusy(true);
    try {
      setData(await vaultApi.retireKey(retiring.keyId, reason.trim()));
      toast.success('Key retired');
      setRetiring(null);
      setReason('');
    } catch (e) {
      toast.error(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Signing key"
        description="Your institution signs marksheets with its own key. EduVault never has the private key, so it cannot sign for you."
      />
      {error && <Alert tone="danger" className="mb-6">{error}</Alert>}

      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
        <div className="space-y-6">
          {active && (
            <Card>
              <CardHeader title="Key in use" action={<KeyStatusBadge status="ACTIVE" />} />
              <CardBody>
                <DefinitionList
                  className="sm:grid-cols-1"
                  items={[
                    ['Key ID', <span className="font-mono text-[13px]">{active.keyId}</span>],
                    ['Fingerprint', <Fingerprint publicKey={active.publicKey} />],
                    ['Certified until', active.validTo ? formatDate(active.validTo) : undefined],
                    ['Created', formatDate(active.createdAt)],
                  ]}
                />
                {canWrite && (
                  <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-border pt-4">
                    <Button variant="danger" size="sm" onClick={() => setRetiring(active)}>
                      Retire this key
                    </Button>
                    <p className="text-[13px] text-subtle">Do this if the key file or password may be lost or stolen.</p>
                  </div>
                )}
              </CardBody>
            </Card>
          )}

          {awaiting && (
            <Card>
              <CardHeader title={active ? 'New key' : 'Your key'} action={<KeyStatusBadge status="AWAITING_CERTIFICATE" />} />
              <CardBody>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  The EduVault administrator will call your institution to confirm this fingerprint, then certify the key. Read it out
                  exactly as shown.
                </p>
                <p className="mt-3 rounded-lg bg-sunken px-4 py-3 font-mono text-[16px] tracking-wide">{currentFp || '…'}</p>
                {opened && opened.keyId === awaiting.keyId && <p className="mt-2 text-[13px] text-success">Matches the key file open in this tab.</p>}
                <p className="mt-3 font-mono text-[13px] text-subtle">{awaiting.keyId}</p>
              </CardBody>
            </Card>
          )}

          {canWrite && (
            <Card>
              <CardHeader
                title={current ? 'Create a new key' : 'Create your signing key'}
                description={current ? 'For example every two years, or if the old key file is lost.' : 'You need a key before you can issue marksheets.'}
              />
              <CardBody>
                <CreateKey replacing={current} onCreated={() => void reload()} />
              </CardBody>
            </Card>
          )}
          {!canWrite && <Alert tone="warning">Your institution must be active before it can create a signing key.</Alert>}
        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader title="Open your key file" description="Needed to issue marksheets. You can also open it here to check it." />
            <CardBody>
              <KeyFileUnlock
                purpose="INSTITUTION"
                expectedPublicKey={active?.publicKey ?? awaiting?.publicKey}
                mismatchMessage="This key file does not match your institution’s current key."
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Earlier keys" />
            {!keys ? (
              <CardBody>
                <Skeleton className="h-20" />
              </CardBody>
            ) : older.length === 0 ? (
              <EmptyState icon={KeyRound} title="No earlier keys" text="Retired keys are listed here. Marksheets they signed stay valid." className="py-8" />
            ) : (
              <ul className="divide-y divide-border">
                {older.map((k) => (
                  <li key={k.keyId} className="px-5 py-3 sm:px-6">
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate font-mono text-[13px]">{k.keyId}</span>
                      <KeyStatusBadge status={k.status} />
                    </div>
                    <p className="mt-1 text-[13px] text-muted-foreground">
                      {k.custody === 'EDUVAULT' ? 'Older key held by EduVault. ' : ''}
                      Retired {formatDate(k.retiredAt)}
                      {k.retiredReason ? ` · ${k.retiredReason}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <Dialog
        open={!!retiring}
        onClose={() => setRetiring(null)}
        title="Retire this key?"
        description="It stops signing at once. Marksheets it signed before now stay valid. You will need a new certified key to issue again."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRetiring(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} disabled={reason.trim().length < 5} onClick={retire}>
              Retire key
            </Button>
          </>
        }
      >
        <Field label="Reason" htmlFor="retire-reason" hint="For example “Key file lost”">
          <Textarea id="retire-reason" value={reason} onChange={(e) => setReason(e.target.value)} className="min-h-20" maxLength={300} />
        </Field>
      </Dialog>
    </>
  );
}
