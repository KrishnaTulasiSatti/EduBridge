import { BadgeCheck, KeyRound } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { KEY_VALIDITY_YEARS, type AdminKeyDTO, type KeyCertificatePayload } from '@eduvault/shared';
import { EmptyState, PageHeader, Skeleton } from '@/components/dashboard/widgets';
import { KeyFileUnlock } from '@/components/keys/KeyFileUnlock';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/input';
import { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { fingerprintOf, signRecord, useOpenedKey } from '@/lib/keyfile';
import { useLoad, vaultApi } from '@/lib/vault';
import { KeyStatusBadge } from '../issuer/SigningKeyPage';

const DAY = 24 * 3600 * 1000;

/** Fingerprints are worked out here from the key being certified, not taken from the server. */
function useFingerprints(keys?: AdminKeyDTO[]) {
  const [map, setMap] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!keys) return;
    void Promise.all(keys.map(async (k) => [k.keyId, await fingerprintOf(k.publicKey)] as const)).then((e) => setMap(Object.fromEntries(e)));
  }, [keys]);
  return map;
}

function KeyRow({ k, fp, action }: { k: AdminKeyDTO; fp?: string; action?: ReactNode }) {
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:px-6">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium">{k.institution.name}</span>
          <span className="text-[13px] text-subtle">{k.institution.code}</span>
          <KeyStatusBadge status={k.status} />
        </div>
        <p className="mt-1 break-all font-mono text-[13px] tracking-wide">{fp || '…'}</p>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          {k.keyId} · created {formatDate(k.createdAt)}
          {k.validTo && ` · certified until ${formatDate(k.validTo)}`}
          {k.retiredAt && ` · retired ${formatDate(k.retiredAt)}`}
        </p>
      </div>
      {action}
    </li>
  );
}

export default function KeyCertificatesPage() {
  const { data, setData, error } = useLoad(vaultApi.adminKeys);
  const root = useOpenedKey('ROOT');
  const fps = useFingerprints(data?.items);
  const [certifying, setCertifying] = useState<AdminKeyDTO | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const items = data?.items ?? [];
  const waiting = items.filter((k) => k.status === 'AWAITING_CERTIFICATE' && k.institution.status === 'ACTIVE');
  const legacy = items.filter((k) => k.custody === 'EDUVAULT' && !k.certificate);
  const certified = items.filter((k) => k.certificate);
  const rootReady = !!root && root.publicKey === data?.root.publicKey;

  const open = (k: AdminKeyDTO) => {
    setCertifying(k);
    setConfirmed(false);
    setDialogError(null);
  };

  const certify = async () => {
    if (!certifying || !root || !data?.root.rootKeyId) return;
    const k = certifying;
    setBusy(true);
    setDialogError(null);
    try {
      const legacyKey = k.custody === 'EDUVAULT';
      const now = new Date();
      // A new key is certified for KEY_VALIDITY_YEARS. An older EduVault-held key only for the time it was in use.
      const validFrom = legacyKey ? new Date(k.createdAt) : now;
      const validTo = legacyKey ? new Date(k.retiredAt ?? now) : new Date(now.getTime() + KEY_VALIDITY_YEARS * 365 * DAY);
      const payload: KeyCertificatePayload = {
        schema: 'eduvault.key-certificate/v1',
        rootKeyId: data.root.rootKeyId,
        institution: { institutionId: k.institution.institutionId, code: k.institution.code, name: k.institution.name, university: k.institution.university },
        keyId: k.keyId,
        algorithm: 'Ed25519',
        publicKey: k.publicKey,
        custody: k.custody,
        validFrom: validFrom.toISOString(),
        validTo: validTo.toISOString(),
        certifiedAt: now.toISOString(),
      };
      const updated = await vaultApi.certifyKey(k.institution.institutionId, k.keyId, { payload, signature: await signRecord(payload, root.secretKey) });
      setData((d) => d && { ...d, items: d.items.map((x) => (x.keyId === k.keyId ? updated : x.institution.institutionId === k.institution.institutionId && x.status === 'ACTIVE' && !legacyKey ? { ...x, status: 'RETIRED' } : x)) });
      toast.success(`Key certified for ${k.institution.name}`);
      setCertifying(null);
    } catch (e) {
      setDialogError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const certifyButton = (k: AdminKeyDTO) => (
    <Button size="sm" variant="secondary" disabled={!rootReady} onClick={() => open(k)}>
      <BadgeCheck /> Certify
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Key certificates"
        description="Each college makes its own signing key. You certify it with the root key, which you keep offline. Partners such as EduBridge trust only certified keys."
      />
      {error && <Alert tone="danger" className="mb-6">{error}</Alert>}
      {data && !data.root.configured && (
        <Alert tone="warning" className="mb-6" title="The root key is not set up">
          On the computer that runs EduVault, run <span className="font-mono text-[13px]">npm run root-key</span>, then restart the EduVault API.
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          <Card>
            <CardHeader title="Waiting for a certificate" description="Before certifying, confirm the fingerprint with the college by phone." />
            {!data ? (
              <CardBody>
                <Skeleton className="h-24" />
              </CardBody>
            ) : waiting.length === 0 ? (
              <EmptyState icon={KeyRound} title="No keys waiting" text="New college keys appear here after the college creates them." className="py-10" />
            ) : (
              <ul className="divide-y divide-border">
                {waiting.map((k) => (
                  <KeyRow key={k.keyId} k={k} fp={fps[k.keyId]} action={certifyButton(k)} />
                ))}
              </ul>
            )}
          </Card>

          {legacy.length > 0 && (
            <Card>
              <CardHeader
                title="Older keys held by EduVault"
                description="These keys were made on the server before colleges held their own. They no longer sign. Certify them so marksheets they signed earlier can still be checked."
              />
              <ul className="divide-y divide-border">
                {legacy.map((k) => (
                  <KeyRow key={k.keyId} k={k} fp={fps[k.keyId]} action={certifyButton(k)} />
                ))}
              </ul>
            </Card>
          )}

          <Card>
            <CardHeader title="Certified keys" />
            {!data ? (
              <CardBody>
                <Skeleton className="h-24" />
              </CardBody>
            ) : certified.length === 0 ? (
              <EmptyState icon={BadgeCheck} title="No certified keys yet" className="py-10" />
            ) : (
              <ul className="divide-y divide-border">
                {certified.map((k) => (
                  <KeyRow key={k.keyId} k={k} fp={fps[k.keyId]} />
                ))}
              </ul>
            )}
          </Card>
        </div>

        <Card className="h-fit">
          <CardHeader title="Root key" />
          <CardBody className="space-y-4">
            {data?.root.configured && (
              <div>
                <p className="text-[13px] text-muted-foreground">This server expects the root key</p>
                <p className="mt-1 font-mono text-[13px] tracking-wide">{data.root.fingerprint}</p>
                <p className="mt-0.5 font-mono text-[12px] text-subtle">{data.root.rootKeyId}</p>
              </div>
            )}
            <KeyFileUnlock
              purpose="ROOT"
              expectedPublicKey={data?.root.publicKey}
              mismatchMessage="This root key file does not match the root key this server uses."
            />
            <p className="text-[13px] leading-relaxed text-subtle">
              The root key file is opened in this browser only. Close it when you finish, and keep the file offline, for example on a USB drive.
            </p>
          </CardBody>
        </Card>
      </div>

      <Dialog
        open={!!certifying}
        onClose={() => setCertifying(null)}
        title={`Certify the key of ${certifying?.institution.name ?? ''}?`}
        description="Call the college on a number from its official website, not from this page. Ask them to read the fingerprint on their Signing key page."
        footer={
          <>
            <Button variant="ghost" onClick={() => setCertifying(null)}>
              Cancel
            </Button>
            <Button loading={busy} disabled={!confirmed} onClick={certify}>
              Sign certificate
            </Button>
          </>
        }
      >
        {certifying && (
          <div className="space-y-4">
            <p className="rounded-lg bg-sunken px-4 py-3 font-mono text-[16px] tracking-wide">{fps[certifying.keyId]}</p>
            {certifying.contact && (
              <p className="text-sm text-muted-foreground">
                Contact on record: {certifying.contact.name}
                {certifying.contact.designation ? `, ${certifying.contact.designation}` : ''}
                {certifying.institution.website ? ` · ${certifying.institution.website}` : ''}
              </p>
            )}
            {certifying.custody === 'EDUVAULT' ? (
              <Alert tone="info">This older key is certified only for the dates it was in use. It cannot sign anything new.</Alert>
            ) : (
              <p className="text-sm text-muted-foreground">The certificate is valid for {KEY_VALIDITY_YEARS} years from today.</p>
            )}
            <Checkbox
              id="fp-confirmed"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              label={certifying.custody === 'EDUVAULT' ? 'I checked this key against EduVault’s earlier records' : 'The college read out this exact fingerprint'}
            />
            {dialogError && <Alert tone="danger">{dialogError}</Alert>}
          </div>
        )}
      </Dialog>
    </>
  );
}
