import { FileKey2, KeyRound, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { KeyFile } from '@eduvault/shared';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { useAuth } from '@/context/AuthContext';
import { journalKey } from '@/lib/journal';
import { KeyFileError, fingerprintOf, forgetKey, openKeyFile, rememberKey, useOpenedKey } from '@/lib/keyfile';
import { cn } from '@/lib/utils';

/**
 * Opens a password-protected key file in the browser. The private key stays in this tab's memory
 * and is never uploaded. `expectedPublicKey`, when given, must match the key in the file.
 */
export function KeyFileUnlock({
  purpose,
  expectedPublicKey,
  mismatchMessage = 'This key file is not the one expected here.',
  className,
}: {
  purpose: KeyFile['purpose'];
  expectedPublicKey?: string;
  mismatchMessage?: string;
  className?: string;
}) {
  const opened = useOpenedKey(purpose);
  const { user } = useAuth();
  const [fileText, setFileText] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fingerprint, setFingerprint] = useState('');
  const input = useRef<HTMLInputElement>(null);

  const wrongKey = !!opened && !!expectedPublicKey && opened.publicKey !== expectedPublicKey;

  useEffect(() => {
    if (opened) void fingerprintOf(opened.publicKey).then(setFingerprint);
  }, [opened]);

  const choose = async (f?: File) => {
    setError(null);
    if (!f) return;
    if (f.size > 20_000) {
      setError('This is not an EduVault key file.');
      return;
    }
    setFileName(f.name);
    setFileText(await f.text());
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!fileText) return;
    setBusy(true);
    setError(null);
    try {
      const { file, secretKey } = await openKeyFile(fileText, password, purpose);
      if (expectedPublicKey && file.publicKey !== expectedPublicKey) {
        secretKey.fill(0);
        throw new KeyFileError(mismatchMessage);
      }
      rememberKey(purpose, { keyId: file.keyId, label: file.label, publicKey: file.publicKey, secretKey });
      // The log monitor recognises keys whose files this computer has opened.
      if (purpose === 'INSTITUTION' && user?.institution) journalKey(user.institution.id, file.keyId, file.publicKey);
      setPassword('');
      setFileText(null);
    } catch (err) {
      setError(err instanceof KeyFileError ? err.message : 'The key file could not be opened.');
    } finally {
      setBusy(false);
    }
  };

  if (opened && !wrongKey) {
    return (
      <div className={cn('flex items-start gap-3 rounded-lg border border-border bg-sunken/50 px-4 py-3', className)}>
        <KeyRound className="mt-0.5 size-4 shrink-0 text-success" />
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium">{opened.label} is open</p>
          <p className="mt-0.5 break-all font-mono text-[12.5px] text-muted-foreground">
            {opened.keyId} · {fingerprint}
          </p>
          <p className="mt-1 text-[13px] text-subtle">It stays in this tab only, until you sign out or close the tab.</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => forgetKey(purpose)}>
          Close key
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className={cn('space-y-3', className)}>
      {wrongKey && (
        <Alert tone="warning">
          {mismatchMessage}{' '}
          <button type="button" className="cursor-pointer underline" onClick={() => forgetKey(purpose)}>
            Close it
          </button>
        </Alert>
      )}
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        className="sr-only"
        onChange={(e) => {
          void choose(e.target.files?.[0]);
          e.target.value = '';
        }}
        aria-label={purpose === 'ROOT' ? 'Root key file' : 'Key file'}
      />
      {fileText ? (
        <div className="flex items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-sm">
          <FileKey2 className="size-4 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate">{fileName}</span>
          <button type="button" className="grid size-7 cursor-pointer place-items-center rounded-md text-subtle hover:bg-sunken" onClick={() => setFileText(null)} aria-label="Remove file">
            <X className="size-4" />
          </button>
        </div>
      ) : (
        <Button type="button" variant="secondary" onClick={() => input.current?.click()}>
          <FileKey2 /> Choose {purpose === 'ROOT' ? 'root key file' : 'key file'}
        </Button>
      )}
      {fileText && (
        <>
          <Field label="Key file password" htmlFor={`kf-${purpose}`}>
            <Input id={`kf-${purpose}`} type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
          </Field>
          <Button type="submit" loading={busy} disabled={!password}>
            Open key
          </Button>
        </>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
    </form>
  );
}
