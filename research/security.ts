import { performance } from 'node:perf_hooks';
import { MODELS, MODEL_NAMES, collegeMonitorAlerts, connect, forget, inPublicLog, useModules, verifyAs, type Model, type Status } from './lib/models';
import { SCENARIOS, type Scenario } from './lib/scenarios';

/**
 * Experiment 1: which design stops which attack. Every scenario is run against every design with a
 * fresh simulated EduVault and a fresh EduBridge memory, using EduBridge's real verification code.
 */

export type Outcome =
  | 'Accepted'
  | 'False alarm'
  | 'Blocked'
  | 'Flagged'
  | 'Detected by college monitor'
  | 'Accepted, publicly logged'
  | 'Undetected'
  | 'Error';

export interface SecurityRow {
  id: string;
  kind: Scenario['kind'];
  title: string;
  attacker: string;
  model: Model;
  status: Status;
  outcome: Outcome;
  note?: string;
  calls: number;
  ms: number;
  /** The college's log monitor raised an alert (also checked for honest cases: false alarms). */
  monitorAlert: boolean;
}

function classify(s: Scenario, status: Status, evident: boolean, monitor: boolean): Outcome {
  if (status === 'SERVICE_UNAVAILABLE') return 'Error';
  if (s.kind === 'honest') return status === 'VERIFIED' && !monitor ? 'Accepted' : 'False alarm';
  if (status === 'REJECTED') return 'Blocked';
  if (status === 'REVIEW_REQUIRED') return 'Flagged';
  if (monitor) return 'Detected by college monitor';
  return evident ? 'Accepted, publicly logged' : 'Undetected';
}

async function loadModules() {
  process.env.NODE_ENV = 'test';
  const [verify, trusted, witness, chain, vault, mirror, db] = await Promise.all([
    import('../apps/edubridge-api/src/modules/eduvault/verify'),
    import('../apps/edubridge-api/src/modules/eduvault/trustedKeys'),
    import('../apps/edubridge-api/src/modules/eduvault/witness'),
    import('../apps/edubridge-api/src/modules/eduvault/chain'),
    import('../apps/edubridge-api/src/modules/eduvault/vaultClient'),
    import('../apps/edubridge-api/src/modules/eduvault/mirror'),
    import('../apps/edubridge-api/src/config/db'),
  ]);
  useModules({ verify, trusted, witness, chain, vault, mirror });
  return db;
}

async function runOne(s: Scenario, model: Model): Promise<SecurityRow> {
  await forget();
  const p = s.prepare(model);
  const w = p.world;
  connect(w);
  if (p.prior) await verifyAs(model, w, p.prior, p.issuer(w));
  p.after?.(w);
  const shared = p.makeShared ? p.makeShared(w) : p.shared!;
  w.calls = 1; // the registry lookup every design makes
  const t = performance.now();
  const v = await verifyAs(model, w, shared, p.issuer(w));
  const ms = performance.now() - t;
  // Public evidence only exists in designs that have a public log.
  const evident = (model === 'B' || model === 'C') && !!p.evidence && inPublicLog(w, shared, p.evidence === 'revocation');
  const monitorAlert = collegeMonitorAlerts(model, w, shared.document.payload.issuer.institutionId);
  return {
    id: s.id,
    kind: s.kind,
    title: s.title,
    attacker: s.attacker,
    model,
    status: v.status,
    outcome: classify(s, v.status, evident, monitorAlert),
    note: v.note,
    calls: w.calls,
    ms,
    monitorAlert,
  };
}

export async function runSecurity(repeats = 30) {
  const db = await loadModules();
  await db.connectDB('');
  const rows: SecurityRow[] = [];
  for (const s of SCENARIOS) for (const model of MODELS) rows.push(await runOne(s, model));

  // Verification time and network calls on the honest path, repeated for stable numbers.
  const timing: { model: Model; name: string; medianMs: number; p95Ms: number; calls: number }[] = [];
  const h1 = SCENARIOS.find((s) => s.id === 'H1')!;
  for (const model of MODELS) {
    const samples: number[] = [];
    let calls = 0;
    for (let i = 0; i < repeats; i++) {
      const r = await runOne(h1, model);
      samples.push(r.ms);
      calls = r.calls;
    }
    samples.sort((a, b) => a - b);
    timing.push({ model, name: MODEL_NAMES[model], medianMs: samples[Math.floor(samples.length / 2)], p95Ms: samples[Math.floor(samples.length * 0.95)], calls });
  }
  await db.disconnectDB();
  return { rows, timing };
}
