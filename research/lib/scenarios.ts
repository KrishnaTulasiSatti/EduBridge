import type { IssuerRegistryEntry, RedeemResponse } from '@eduvault/shared';
import type { Model } from './models';
import { DAY, HOUR, World, newKey, type College } from './world';

/**
 * Honest cases (must be accepted) and attacks (should be stopped), each described by the attacker's
 * capability. `prior` is an honest marksheet EduBridge verified earlier, so it already knows the college
 * key and the log. `evidence` says whether the attack leaves a record in the public log.
 */
export interface Prepared {
  world: World;
  prior?: RedeemResponse;
  /** The marksheet presented to EduBridge. Use `makeShared` when it must be built after `after`. */
  shared?: RedeemResponse;
  makeShared?: (w: World) => RedeemResponse;
  issuer: (w: World) => IssuerRegistryEntry | null;
  /** Steps that happen after the prior verification (the attack itself). */
  after?: (w: World) => void;
  evidence?: 'document' | 'revocation' | false;
}

export interface Scenario {
  id: string;
  kind: 'honest' | 'attack';
  title: string;
  attacker: string;
  prepare: (model: Model) => Prepared;
}

const college = (w: World, name = 'Krishna Valley College of Engineering (Test)') => w.addCollege(name);
const reg = (c: College) => (w: World) => w.registry(c);

export const SCENARIOS: Scenario[] = [
  /* ---------------------------------------------------------- Honest */
  {
    id: 'H1',
    kind: 'honest',
    title: 'Genuine marksheet',
    attacker: 'none',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const shared = w.issue(c, c.keys[0]);
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'H2',
    kind: 'honest',
    title: 'Genuine marksheet issued minutes ago (not anchored yet)',
    attacker: 'none',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(HOUR);
      const shared = w.issue(c, c.keys[0], { issuedAt: Date.now() - 5 * 60 * 1000 });
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'H3',
    kind: 'honest',
    title: 'Genuine marksheet from a college EduBridge has not seen before',
    attacker: 'none',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const shared = w.issue(c, c.keys[0]);
      w.anchor(HOUR);
      return { world: w, shared, issuer: reg(c) };
    },
  },
  {
    id: 'H4',
    kind: 'honest',
    title: 'Genuine marksheet after the college rotated its key',
    attacker: 'none',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 5 * DAY });
      w.anchor(4 * DAY);
      return {
        world: w,
        prior,
        issuer: reg(c),
        after: (w) => {
          c.keys[0].retiredAt = Date.now() - DAY;
          w.addKey(c, { at: Date.now() - DAY });
          w.log({ type: 'KEY_RETIRED', institutionId: c.id, keyId: c.keys[0].keyId, retiredAt: new Date(c.keys[0].retiredAt).toISOString() });
        },
        makeShared: (w) => {
          const shared = w.issue(c, c.keys[1]);
          w.anchor(HOUR);
          return shared;
        },
      };
    },
  },

  /* ---------------------------------------------------------- Attacks */
  {
    id: 'T1',
    kind: 'attack',
    title: 'Marks changed after signing',
    attacker: 'Student or anyone in transit',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      const shared = w.issue(c, c.keys[0]);
      shared.document.payload = { ...shared.document.payload, percentage: 99 };
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'T2',
    kind: 'attack',
    title: 'Marksheet PDF swapped',
    attacker: 'Student or anyone in transit',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      const shared = w.issue(c, c.keys[0]);
      shared.document.fileBase64 = Buffer.from('%PDF-1.4\n% edited copy\n%%EOF').toString('base64');
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'T3',
    kind: 'attack',
    title: 'Marksheet forged with the attacker’s own key',
    attacker: 'Outsider',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      const shared = w.issue(c, c.keys[0], { signer: newKey(), log: false });
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'T4',
    kind: 'attack',
    title: 'Fake college added to the registry',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const fake = w.addCollege('Sunrise Institute of Technology (Fake)', false);
      const shared = w.issue(fake, fake.keys[0]);
      w.anchor(HOUR);
      return { world: w, shared, issuer: reg(fake), evidence: 'document' };
    },
  },
  {
    id: 'T5',
    kind: 'attack',
    title: 'A real college’s public key swapped in the registry',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const attacker = newKey();
      c.keys[0].registryShows = attacker;
      const shared = w.issue(c, c.keys[0], { signer: attacker, forged: true });
      return { world: w, prior, shared, issuer: reg(c), evidence: 'document' };
    },
  },
  {
    id: 'T6',
    kind: 'attack',
    title: 'Attacker key certified with a self-made root key',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const k = w.addKey(c, { certifiedBy: newKey(), at: Date.now() - DAY, forged: true });
      const shared = w.issue(c, k, { forged: true });
      return { world: w, prior, shared, issuer: reg(c), evidence: 'document' };
    },
  },
  {
    id: 'T7',
    kind: 'attack',
    title: 'Server database and key-encryption secret stolen',
    attacker: 'Server breach (the original design kept college private keys on the server)',
    prepare: (model) => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      // Only the original design has the college's private key on the server to steal.
      const shared = w.issue(c, c.keys[0], { signer: model === '0' ? c.keys[0].priv : newKey(), log: false });
      return { world: w, prior, shared, issuer: reg(c) };
    },
  },
  {
    id: 'T8',
    kind: 'attack',
    title: 'Stolen root key: new key for a college EduBridge already knows',
    attacker: 'Root key thief who also controls EduVault',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const k = w.addKey(c, { at: Date.now() - DAY, forged: true });
      const shared = w.issue(c, k, { forged: true });
      return { world: w, prior, shared, issuer: reg(c), evidence: 'document' };
    },
  },
  {
    id: 'T9',
    kind: 'attack',
    title: 'Stolen root key: college EduBridge has never seen',
    attacker: 'Root key thief who also controls EduVault',
    prepare: () => {
      const w = new World();
      const c = college(w);
      // The real key is replaced by the attacker's, properly certified with the stolen root.
      c.keys = [];
      const k = w.addKey(c, { at: Date.now() - DAY, forged: true });
      const shared = w.issue(c, k, { forged: true });
      // The attacker keeps anchoring, so nothing looks stale.
      w.anchor(0);
      return { world: w, shared, issuer: reg(c), evidence: 'document' };
    },
  },
  {
    id: 'T10',
    kind: 'attack',
    title: 'Stolen active college key used through a compromised EduVault',
    attacker: 'College key thief who also controls EduVault',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const shared = w.issue(c, c.keys[0], { forged: true });
      // The attacker keeps anchoring, so nothing looks stale.
      w.anchor(0);
      return { world: w, prior, shared, issuer: reg(c), evidence: 'document' };
    },
  },
  {
    id: 'T11',
    kind: 'attack',
    title: 'Stolen retired key, marksheet backdated to before retirement',
    attacker: 'Retired-key thief who also controls EduVault',
    prepare: () => backdated(true),
  },
  {
    id: 'T12',
    kind: 'attack',
    title: 'Same as T11, but the forgery is kept out of the log',
    attacker: 'Retired-key thief who also controls EduVault',
    prepare: () => backdated(false),
  },
  {
    id: 'T13',
    kind: 'attack',
    title: 'Revoked marksheet served as still valid',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      const shared = w.issue(c, c.keys[0], { revokeLogged: true });
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c), evidence: 'revocation' };
    },
  },
  {
    id: 'T14',
    kind: 'attack',
    title: 'Log history rewritten after EduBridge saw it',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const prior = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const shared = w.issue(c, c.keys[0]);
      return { world: w, prior, shared, issuer: reg(c), after: (w) => void (w.entries[0] = { type: 'KEY_RETIRED', institutionId: c.id, keyId: 'rewritten', retiredAt: new Date(0).toISOString() }) };
    },
  },
  {
    id: 'T15',
    kind: 'attack',
    title: 'Rewritten log shown to a partner that joins later',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const shared = w.issue(c, c.keys[0]);
      // A revocation is silently replaced in the history before the new partner first looks.
      w.entries[1] = { type: 'KEY_RETIRED', institutionId: c.id, keyId: 'rewritten', retiredAt: new Date(0).toISOString() };
      return { world: w, shared, issuer: reg(c) };
    },
  },
  {
    id: 'T16',
    kind: 'attack',
    title: 'Log rolled back to hide a revocation EduBridge had seen',
    attacker: 'EduVault insider or server breach',
    prepare: () => {
      const w = new World();
      const c = college(w);
      const shared = w.issue(c, c.keys[0], { issuedAt: Date.now() - 3 * DAY });
      w.anchor(2 * DAY);
      const prior = w.issue(c, c.keys[0]);
      w.log({ type: 'MARKSHEET_REVOKED', institutionId: c.id, documentId: shared.document.payload.documentId, documentHash: shared.document.signature.documentHash });
      w.anchor(HOUR);
      return { world: w, prior, shared, issuer: reg(c), after: (w) => void w.entries.pop() };
    },
  },
];

/** T11 / T12: a key retired 10 days ago is stolen; the forgery claims to be from 12 days ago. */
function backdated(logIt: boolean): Prepared {
  const w = new World();
  const c = w.addCollege('Krishna Valley College of Engineering (Test)');
  const k1 = c.keys[0];
  const prior = w.issue(c, k1, { issuedAt: Date.now() - 15 * DAY });
  w.anchor(14 * DAY);
  return {
    world: w,
    prior,
    issuer: reg(c),
    evidence: logIt ? 'document' : false,
    after: (w) => {
      k1.retiredAt = Date.now() - 10 * DAY;
      w.log({ type: 'KEY_RETIRED', institutionId: c.id, keyId: k1.keyId, retiredAt: new Date(k1.retiredAt).toISOString() });
      w.addKey(c, { at: Date.now() - 10 * DAY });
      w.anchor(9 * DAY);
    },
    makeShared: (w) => {
      const forgedDoc = w.issue(c, k1, { issuedAt: Date.now() - 12 * DAY, log: logIt, forged: true });
      if (logIt) w.anchor(0); // the attacker keeps anchoring, so nothing looks stale
      return forgedDoc;
    },
  };
}
