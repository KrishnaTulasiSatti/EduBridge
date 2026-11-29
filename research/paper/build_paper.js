/* Builds the IEEE-style paper as Word. Run: npm install docx (in any folder), then node research/paper/build_paper.js */
const fs = require('fs');
const path = require('path');
const {
  AlignmentType, BorderStyle, Document, ImageRun, LevelFormat, Packer, Paragraph, SectionType,
  ShadingType, Table, TableCell, TableRow, TextRun, VerticalAlign, WidthType,
} = require('docx');

const REPO = 'c:/Users/krish/OneDrive/Desktop/EduBridge';
const FIG = path.join(REPO, 'research/results/figures');
const OUT_DIR = path.join(REPO, 'research/paper');
fs.mkdirSync(OUT_DIR, { recursive: true });

const FONT = 'Times New Roman';
const BODY = 20; // 10 pt
const SMALL = 16; // 8 pt
const COL = 5040; // 3.5 in in DXA
const PAGE = { size: { width: 12240, height: 15840 }, margin: { top: 1080, bottom: 1440, left: 900, right: 900 } };

/* ------------------------------------------------------------ inline markup */
// **bold**, *italic*, _{sub}, ^{sup}
function runs(text, base = {}) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|_\{[^}]+\}|\^\{[^}]+\})/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(new TextRun({ text: text.slice(last, m.index), font: FONT, ...base }));
    const t = m[0];
    if (t.startsWith('**')) out.push(new TextRun({ text: t.slice(2, -2), bold: true, font: FONT, ...base }));
    else if (t.startsWith('*')) out.push(new TextRun({ text: t.slice(1, -1), italics: true, font: FONT, ...base }));
    else if (t.startsWith('_{')) out.push(new TextRun({ text: t.slice(2, -1), subScript: true, font: FONT, ...base }));
    else out.push(new TextRun({ text: t.slice(2, -1), superScript: true, font: FONT, ...base }));
    last = m.index + t.length;
  }
  if (last < text.length) out.push(new TextRun({ text: text.slice(last), font: FONT, ...base }));
  return out;
}

const P = (text, o = {}) =>
  new Paragraph({
    children: runs(text, { size: o.size ?? BODY }),
    alignment: o.align ?? AlignmentType.JUSTIFIED,
    indent: o.noIndent ? undefined : { firstLine: 202 },
    spacing: { before: o.before ?? 0, after: o.after ?? 0, line: 228 },
    keepNext: o.keepNext,
  });

const H1 = (roman, title) =>
  new Paragraph({
    children: [new TextRun({ text: `${roman}. `, font: FONT, size: BODY }), new TextRun({ text: title, font: FONT, size: BODY, smallCaps: true })],
    alignment: AlignmentType.CENTER,
    spacing: { before: 200, after: 80 },
    keepNext: true,
  });

const H2 = (letter, title) =>
  new Paragraph({
    children: [new TextRun({ text: `${letter}. ${title}`, font: FONT, size: BODY, italics: true })],
    spacing: { before: 100, after: 50 },
    keepNext: true,
  });

const EQ = (text, num) =>
  new Paragraph({
    children: [...runs(text, { size: BODY, italics: false }), ...(num ? [new TextRun({ text: `\t(${num})`, font: FONT, size: BODY })] : [])],
    alignment: AlignmentType.CENTER,
    spacing: { before: 60, after: 60 },
  });

const LIST = (items, ref = 'contrib') =>
  items.map(
    (t) =>
      new Paragraph({
        children: runs(t, { size: BODY }),
        numbering: { reference: ref, level: 0 },
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 20, line: 228 },
      }),
  );

/* ------------------------------------------------------------ figures */
function pngSize(file) {
  const b = fs.readFileSync(file);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function FIGURE(name, caption, widthIn) {
  const file = path.join(FIG, `${name}.png`);
  const { w, h } = pngSize(file);
  const wpx = Math.round(widthIn * 96);
  const hpx = Math.round((wpx * h) / w);
  return [
    new Paragraph({
      children: [new ImageRun({ type: 'png', data: fs.readFileSync(file), transformation: { width: wpx, height: hpx } })],
      alignment: AlignmentType.CENTER,
      spacing: { before: 100, after: 40 },
      keepNext: true,
    }),
    new Paragraph({ children: runs(caption, { size: SMALL }), alignment: AlignmentType.JUSTIFIED, spacing: { after: 140 } }),
  ];
}

/* ------------------------------------------------------------ tables */
const thin = { style: BorderStyle.SINGLE, size: 4, color: '000000' };
const BORDERS = { top: thin, bottom: thin, left: thin, right: thin, insideHorizontal: thin, insideVertical: thin };

function TABLE(roman, title, header, rows, widths, total = COL) {
  const sum = widths.reduce((a, b) => a + b, 0);
  const w = widths.map((x) => Math.round((x / sum) * total));
  w[w.length - 1] += total - w.reduce((a, b) => a + b, 0);
  const cell = (text, i, head, last = false) =>
    new TableCell({
      width: { size: w[i], type: WidthType.DXA },
      verticalAlign: VerticalAlign.CENTER,
      shading: head ? { type: ShadingType.CLEAR, fill: 'E7E6E6', color: 'auto' } : undefined,
      margins: { top: 25, bottom: 25, left: 55, right: 55 },
      children: [new Paragraph({ children: runs(String(text), { size: 15, bold: !!head }), alignment: i === 0 ? AlignmentType.LEFT : AlignmentType.CENTER, keepNext: !last })],
    });
  return [
    new Paragraph({ children: [new TextRun({ text: `TABLE ${roman}`, font: FONT, size: SMALL })], alignment: AlignmentType.CENTER, spacing: { before: 120 }, keepNext: true }),
    new Paragraph({ children: [new TextRun({ text: title, font: FONT, size: SMALL, smallCaps: true })], alignment: AlignmentType.CENTER, spacing: { after: 60 }, keepNext: true }),
    new Table({
      width: { size: total, type: WidthType.DXA },
      columnWidths: w,
      borders: BORDERS,
      rows: [
        new TableRow({ tableHeader: true, cantSplit: true, children: header.map((h, i) => cell(h, i, true)) }),
        ...rows.map((r, ri) => new TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, i, false, ri === rows.length - 1)) })),
      ],
    }),
    new Paragraph({ children: [], spacing: { after: 100 } }),
  ];
}

/* ------------------------------------------------------------ data */
const live = JSON.parse(fs.readFileSync(path.join(REPO, 'research/results/live.json'), 'utf8'));
const gas = JSON.parse(fs.readFileSync(path.join(REPO, 'research/results/gas.json'), 'utf8'));
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const e2e = Object.fromEntries(live.endToEnd.map((e) => [e.model, e]));
const reqMed = live.requests.map((r) => r.medianMs);
const reqRange = `${fmt(Math.min(...reqMed))}–${fmt(Math.max(...reqMed))}`;
const liveAnchorGas = live.anchors[0].gasUsed;

/* ============================================================ CONTENT */
const title = [
  new Paragraph({
    children: [new TextRun({ text: 'Removing the Single Point of Trust in Digital Academic Credential Verification: A Layered Comparison of Signatures, Transparency Logs, and Blockchain Anchoring', font: FONT, size: 44 })],
    alignment: AlignmentType.CENTER,
    spacing: { after: 240 },
  }),
  ...[
    ['[Author 1 Name], [Author 2 Name]', 22],
    ['Department of [Department Name]', 20],
    ['[College / University Name]', 20],
    ['[City], [State], India', 20],
    ['Email: [author1@example.edu], [author2@example.edu]', 20],
  ].map(([t, s], i) => new Paragraph({ children: [new TextRun({ text: t, font: FONT, size: s, bold: i === 0 })], alignment: AlignmentType.CENTER })),
  new Paragraph({ children: [], spacing: { after: 120 } }),
  ...[
    ['[Guide Name]', 22],
    ['[Designation], Department of [Department Name]', 20],
    ['[College / University Name], [City], India', 20],
    ['Email: [guide@example.edu]', 20],
  ].map(([t, s], i) => new Paragraph({ children: [new TextRun({ text: t, font: FONT, size: s, bold: i === 0 })], alignment: AlignmentType.CENTER })),
  new Paragraph({ children: [], spacing: { after: 240 } }),
];

const abstract = [
  new Paragraph({
    children: [
      new TextRun({ text: 'Abstract', font: FONT, size: 18, bold: true, italics: true }),
      new TextRun({
        text:
          `—Scholarship and admission platforms increasingly import academic records from digital document lockers instead of trusting uploaded scans. A signed record, however, is only as trustworthy as the registry that tells the verifier which keys are genuine. In a common design the locker both holds issuers' signing keys and publishes their public keys, so a single breach defeats every signature check. This paper studies how to remove that single point of trust in a working system: EduBridge, a student-sponsorship platform that imports marksheets from EduVault, a consent-based document locker. We build three cumulative designs: (A) issuer-held Ed25519 keys certified by an offline root key and pinned by the verifier; (B) A plus an RFC 6962 append-only Merkle log of key certificates, issuances and revocations, witnessed by the verifier; and (C) B plus periodic anchoring of the log root in an Ethereum smart contract, which adds a fork check for late-joining verifiers and a new backdating check. The verifier also keeps its own verified copy of the log, so it can prove that a record was revoked even when the locker hides it, and each college runs a monitor that compares the log, checked against the chain, with its own journal of keys and signed records. Against 16 attack scenarios executed with the platform's own verification code, the original design stops 3 attacks, Model A 8 and Model B 12; Model C stops 14 at import and alerts the affected college to the remaining 2, so no attack goes undetected. Over the public internet, verification takes a median of ${fmt(e2e.A.medianMs)} ms (A), ${fmt(e2e.B.medianMs)} ms (B) and ${fmt(e2e.C.medianMs)} ms (C). An anchor costs ${fmt(gas.anchorSteady)} gas on a local EVM and ${fmt(liveAnchorGas)} gas on the Ethereum Sepolia network, and at 100 marksheets per anchor it uses 96.7% less gas than storing each marksheet hash on chain. A sub-tree cache cuts Merkle proof generation at 100,000 entries from 1.8 s to 0.15 ms. The results suggest that signatures with a root PKI should be the default, that a transparency log adds auditability at low cost, and that blockchain anchoring is justified mainly against backdating and equivocation towards new verifiers.`,
        font: FONT,
        size: 18,
        bold: true,
      }),
    ],
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: 100 },
  }),
  new Paragraph({
    children: [
      new TextRun({ text: 'Index Terms', font: FONT, size: 18, bold: true, italics: true }),
      new TextRun({
        text: '—Academic credentials, digital signatures, Ed25519, public key infrastructure, certificate transparency, Merkle tree, blockchain anchoring, Ethereum, smart contract, verifiable records.',
        font: FONT,
        size: 18,
        bold: true,
        italics: true,
      }),
    ],
    alignment: AlignmentType.JUSTIFIED,
    spacing: { after: 120 },
  }),
];

const intro = [
  H1('I', 'Introduction'),
  P('Need-based scholarship and sponsorship programmes depend on documents: marksheets, income certificates and proof of enrolment. Scanned uploads are easy to edit and slow to check by hand. Government document lockers such as India\'s DigiLocker [1] let institutions issue records directly and let students share them with consent, and digital signatures let a receiving platform confirm that a shared record has not changed since it was issued.'),
  P('A signature, however, only proves that the record matches *some* key. The verifier must also learn which public key belongs to which issuer, and it usually learns this from the locker\'s own registry. When the locker also generates and stores the issuers\' private keys, as simple deployments often do, a single breach of the locker lets an attacker sign arbitrary records, add a fake institution or swap a real institution\'s key, and every signature check still passes. The same structural weakness has been exploited in the web PKI, most visibly in the DigiNotar compromise [21].'),
  P('Blockchain-based credential systems [2]–[5] are frequently proposed as the remedy. Publishing records on a chain has real costs in fees, latency, operational complexity and privacy, and existing work rarely shows *which* threats actually require a blockchain and which can be handled with conventional cryptography. This paper answers that question on a working, deployed system.'),
  P('EduBridge is a student-sponsorship platform; EduVault is a separate, consent-based academic document locker that EduBridge imports marksheets from. We remove EduVault as a single point of trust in three cumulative steps and measure what each step buys. Our contributions are:'),
  ...LIST([
    'A layered design that removes the locker as a single point of trust (Models A, B and C), each implemented in the platform and deployed, with Model C running on the public Ethereum Sepolia network.',
    'A backdating check that uses blockchain block time to reject records that were signed with a retired, possibly stolen, key but dated before its retirement — an attack that signatures and transparency logs alone cannot detect — and a stale-anchor rule that stops a compromised locker from simply ceasing to anchor.',
    'A verifier-side verified copy of the log that detects revocations and key retirements hidden by the locker, and an issuer-side log monitor that checks the log against the chain and against the college\'s own journal, so that forgeries made with valid stolen keys reach the college.',
    'A security evaluation of 4 honest cases and 16 attacks against the original design and Models A–C, executed with the platform\'s own verification code.',
    'Performance and cost measurements on a local machine and on the deployed system over the public internet, including real gas on Sepolia and a comparison with per-document on-chain storage.',
    'Engineering findings for practitioners: a sub-tree cache that makes log proofs logarithmic in practice, and a cost model for choosing the anchoring batch size.',
  ]),
  P('Section II reviews related work. Section III describes the system and threat model, and Section IV the architecture. Sections V–VII present Models A, B and C. Section VIII describes the implementation and experimental setup, Section IX the results, Section X the discussion, and Section XI concludes.', { before: 60 }),
];

const related = [
  H1('II', 'Related Work'),
  H2('A', 'Digital Credential Lockers and Verifiable Credentials'),
  P('DigiLocker [1] issues and stores documents for Indian citizens and shares them with requesting organisations. The W3C Verifiable Credentials data model [6] formalises the issuer–holder–verifier triangle with digital signatures. Both assume that the verifier can obtain authentic issuer keys; in practice this is done through a registry or a resolver that itself becomes a trust anchor. Our work keeps the locker-and-consent model but makes the key registry verifiable rather than trusted.'),
  H2('B', 'Blockchain-Based Academic Credentials'),
  P('Grech and Camilleri survey blockchain applications in education, including certificate verification [2]. EduCTX proposes a blockchain-based higher-education credit platform [3]. Blockcerts anchors credential hashes in transactions on public blockchains such as Bitcoin [14] and Ethereum [15], so that any verifier can check issuance [4], and the European Blockchain Services Infrastructure uses a permissioned ledger for cross-border diploma verification [5]. These systems typically write one record, or one batch, per issuance and place issuer identities on chain. Their cost grows with the number of documents, and placing per-document data on an immutable ledger raises questions under erasure rights such as those in India\'s Digital Personal Data Protection Act, 2023 [25].'),
  H2('C', 'Transparency Logs'),
  P('Haber and Stornetta introduced hash-linked timestamping [13], and Crosby and Wallach designed efficient tamper-evident logs [10]. Certificate Transparency (CT) [7]–[9] made misissuance by certificate authorities publicly detectable with an append-only Merkle tree, signed tree heads, and inclusion and consistency proofs. CONIKS applied the idea to end-user keys [11], and Sigstore to software signing [22]. Logs make misbehaviour *evident*, but they rely on monitors and gossip to prevent equivocation, where a log shows different histories to different parties.'),
  H2('D', 'Anchoring Logs in Blockchains'),
  P('Catena uses Bitcoin transactions to prevent equivocation of append-only logs [12], and Chainpoint anchors batched hashes in a blockchain [26]. Model C follows this line for credential verification and adds two elements that we did not find in prior credential systems: a backdating rule based on block time, and a quantitative comparison with per-document on-chain storage in the same deployment. Table I summarises the differences.'),
  ...TABLE('I', 'Approaches to Issuer-Key Trust Compared', ['Property', 'Central registry', 'Per-document chain [3], [4]', 'Transparency log [7], [11]', 'This work (C)'], [
    ['Issuer keeps its private key', 'Often no', 'Yes', 'n/a', 'Yes'],
    ['Registry key swap detected', 'No', 'Partly', 'Evident', 'Yes'],
    ['Rewritten history detected', 'No', 'Yes', 'With witness', 'Yes'],
    ['Late-joining verifier protected', 'No', 'Yes', 'No', 'Yes'],
    ['Backdating with retired key', 'No', 'Yes', 'No', 'Yes'],
    ['Hidden revocation detected', 'No', 'Yes', 'With monitor', 'Yes'],
    ['Issuer alerted to forgeries', 'No', 'No', 'With monitor', 'Yes'],
    ['On-chain writes per document', '0', '1', '0', '1/b'],
    ['Personal data on chain', '–', 'Hash per record', '–', 'Root hash only'],
  ], [2.2, 1.2, 1.4, 1.4, 1.2]),
];

const model = [
  H1('III', 'System and Threat Model'),
  H2('A', 'Actors and Workflow'),
  P('An *institution* (college) enrols students and issues a marksheet by uploading the PDF and entering its key details. EduVault freezes the details and the PDF\'s SHA-256 digest into a canonical JSON record, hashes it with SHA-256, and the record is signed with Ed25519 [16], [17]. A *student* activates an EduVault account with a one-time code. A *verifier* (EduBridge) requests a document; the student approves on EduVault; EduVault issues a single-use, 10-minute share code that EduBridge redeems server-to-server. EduBridge then checks the signature and compares name, roll number, institution and university with the application.'),
  H2('B', 'Original Design (Design 0)'),
  P('In the original design, approving an institution made EduVault generate its key pair, store the private key encrypted under one server-wide key, sign on the institution\'s behalf, and publish the public key in its registry. The verifier trusted whatever key the registry returned. EduVault was therefore a single point of trust for key custody, key distribution and history.'),
  H2('C', 'Attacker Capabilities'),
  P('Table II lists the attackers considered. The strongest attacker fully controls EduVault (database, server, registry, log and log signing key) and may also hold a stolen college or root key. We assume the attacker cannot break SHA-256 or Ed25519, cannot rewrite a public blockchain, and cannot change EduBridge\'s own configuration (its copy of the root public key and the chain address). The goal is that a forged, altered, revoked or backdated record is never silently accepted; where it cannot be prevented, it must leave public evidence.'),
  ...TABLE('II', 'Attacker Capabilities Considered', ['Attacker', 'Capability', 'Scenarios'], [
    ['Student / in transit', 'Edits the record or PDF', 'T1, T2'],
    ['Outsider', 'Signs with own key', 'T3'],
    ['EduVault insider / breach', 'Controls registry, store, log', 'T4–T7, T13–T16'],
    ['Root key thief + EduVault', 'Certifies any key', 'T8, T9'],
    ['College key thief + EduVault', 'Signs as that college', 'T10'],
    ['Retired-key thief + EduVault', 'Signs, dates in the past', 'T11, T12'],
  ], [1.7, 1.7, 1.1]),
  H1('IV', 'System Architecture'),
  P('Fig. 1 shows the architecture. Colleges create and keep their own keys (Model A). An offline root authority certifies college keys (Model A). EduVault keeps the registry, the consent flow and the append-only log (Model B), and periodically anchors the log root in a smart contract (Model C). EduBridge verifies each imported record against all three layers, using a root public key and chain address held in its own configuration.'),
];

const modelA = [
  H1('V', 'Model A: Issuer-Held Keys, Root Certificates and Pinning'),
  H2('A', 'Issuer-Held Keys and Two-Step Issuing'),
  P('Each college generates an Ed25519 key pair in its browser with an audited JavaScript implementation. The private key is saved as a password-protected file (PBKDF2-SHA-256 with 600,000 iterations [23] and AES-256-GCM [24]) and never leaves the college. EduVault receives only the public key together with a proof of possession: a signature over a message that binds the institution identifier to the key. Issuing takes two steps. EduVault freezes the record and returns its hash *h*; the browser signs *h*; EduVault verifies the signature against the college\'s certified active key before storing it. A prepared record expires after 10 minutes and is discarded if the draft changes. During migration, the old server-held private keys were deleted and their keys retired.'),
  H2('B', 'Offline Root Certificates'),
  P('An offline root key, created by a command-line tool and stored in a password-protected file, certifies college keys. After confirming the key fingerprint with the college by telephone, the administrator opens the root key file in the browser and signs a certificate over the SHA-256 hash *H* of the canonical certificate fields (the custody type is also included)'),
  EQ('*C* = Sign_{root}(*H*(*inst*, *keyId*, *pk*, *t*_{from}, *t*_{to}))', 1),
  P('similar in purpose to an X.509 certificate [18] but minimal. Certificates are valid for two years; certifying a new key retires the previous one. Retired keys keep their certificate so that earlier records still verify, and old server-held keys are certified only for the period they were in use. The verifier accepts a record only if the certificate is signed by its own copy of the root key, names the record\'s key and institution, and covers the record\'s issue time, which must not be later than the key\'s retirement. The record signature is then checked with the *certified* public key, not with the registry\'s copy, so a swapped registry key cannot pass.', { noIndent: true }),
  H2('C', 'Key Pinning'),
  P('Following trust-on-first-use [20] and HTTP key pinning [19], EduBridge stores each certified college key the first time it sees it. A new key, or a different public key under a known key identifier, is held for an administrator to approve or block, even when it carries a valid certificate. This catches a stolen root key used against a college the verifier already knows, at the cost of one approval for every honest key rotation.'),
];

const modelB = [
  H1('VI', 'Model B: Witnessed Transparency Log'),
  H2('A', 'Log Structure'),
  P('EduVault keeps an append-only Merkle tree in the style of RFC 6962 [7], [8]. Leaves record four event types: KEY_CERTIFIED (institution, key identifier, public key, custody, certificate signature), KEY_RETIRED, MARKSHEET_ISSUED (institution, key identifier, document identifier, record hash) and MARKSHEET_REVOKED. A leaf hash is SHA-256(0x00 || canon(*e*)) and an inner node SHA-256(0x01 || *l* || *r*). Leaves contain no names, marks or timestamps, so a verifier can rebuild them from data it already holds. Entries are immutable at the database layer, and events missing from the log are added at start-up. EduVault publishes a signed tree head (STH) — size *n*, root *r* and time — signed with a log key that cannot sign records or certificates.'),
  H2('B', 'Verifier as Witness'),
  P('EduBridge stores the last STH it accepted. On every import it (i) verifies the new STH with the log key it first saw; (ii) requires *n*_{new} ≥ *n*_{old}; (iii) verifies a consistency proof from the old tree to the new one; and (iv) verifies inclusion proofs for the key-certificate leaf and the record leaf. Any failure raises a persistent alarm, and records go to manual review until an administrator investigates and resets the witness.'),
  H2('C', 'Logarithmic Proof Generation'),
  P('Computing a proof by recomputing sub-tree roots costs O(*n*) hashes. In an append-only tree, however, every complete aligned sub-tree of size 2^{k} never changes once filled. EduVault therefore caches these roots and keeps a leaf-to-position map, so each proof needs about log_{2} *n* new hashes. The proofs are byte-for-byte identical to uncached ones; Section IX-B quantifies the effect.'),
  H2('D', 'Verified Copy of the Log'),
  P('Inclusion proofs show that a record *is* in the log, but nothing proves that a revocation is *not* there. EduBridge therefore keeps its own copy of the log, as CT monitors do [7]. After the witness checks, it downloads only the new entries, rebuilds each leaf from the entry data rather than trusting the server\'s hashes, and stores them only if all leaves rebuild the signed root. From this copy it answers two questions that EduVault\'s other answers cannot override: whether the record has a revocation entry, and whether its key was retired before the record\'s issue date. Either one rejects the record, and entries that do not rebuild the root raise an alarm.'),
];

const modelC = [
  H1('VII', 'Model C: Blockchain Anchoring'),
  H2('A', 'Anchor Contract'),
  P('A Solidity contract on an Ethereum-compatible chain [15] stores a list of anchors (*n*, *r*, *τ*), where *τ* is the block timestamp. Only an operator account may append, the tree size must strictly increase, and past anchors cannot be changed. Every Δ minutes, if the log has grown, EduVault anchors its current size and root, so one transaction covers every certificate, issue and revocation since the previous anchor. The operator key is a server secret, but it can only add anchors; an anchor that contradicts earlier history is detected by the checks below.'),
  H2('B', 'Fork Check and Backdating Check'),
  P('EduBridge reads anchors directly from the chain through its own RPC endpoint. *Fork check:* for the latest anchor (*n*_{a}, *r*_{a}), the current STH must satisfy *n* ≥ *n*_{a} and be consistent with *r*_{a}. Because anchors are public, this also protects a verifier that has no stored history. *Backdating check:* for a record with claimed issue time *t*, let *a*^{*} be the first anchor with'),
  EQ('*τ*(*a*^{*}) ≥ *t* + *g*,  with  *g* > Δ', 2),
  P('found by binary search in O(log *m*) contract reads for *m* anchors. The record\'s leaf must be in the tree of size *n*(*a*^{*}). If no such anchor exists yet, the record is recent and is accepted as pending. Model B cannot provide this guarantee: a compromised EduVault can append a forged record today with a past date, because log order is not time. Block time is not under EduVault\'s control. *Stale-anchor rule:* if the log has grown but the newest anchor is older than *g*, the record is sent to review, so EduVault cannot avoid the checks by no longer anchoring. EduVault anchors about a minute after the log changes and at most once per Δ, which keeps honest operation well inside *g*.', { noIndent: true }),
  H2('C', 'Issuer Log Monitor'),
  P('An attacker who controls EduVault *and* holds a valid key can produce records that every verifier check accepts. Only the college can tell that it did not make them. EduVault\'s website therefore offers each college a log monitor that runs in the college\'s browser. It checks the signed tree head, downloads all entries and rebuilds the root, reads the newest anchor *directly from the chain*, and compares every key certificate and record under the college\'s name with a local journal of the keys the college created or opened and the records it signed. Without anchors (Model B), a compromised EduVault could show the college a log without the forgeries — a split view. With anchors, the log shown to the college must contain the anchored history, and the stale-anchor rule forces the forgery into an anchor within *g*; the forgery is therefore either visible to the college or the log fails the chain comparison.'),
  H2('D', 'Privacy'),
  P('Only log roots are written on chain, and log leaves contain identifiers and hashes but no names or marks. Records themselves stay off chain and can be deleted, which keeps the design compatible with erasure obligations under the DPDP Act [25].'),
];

const impl = [
  H1('VIII', 'Implementation and Experimental Setup'),
  P('Table III lists the implementation. The platform has 195 automated tests, covering the APIs, the Merkle code and the college audit, the contract and the machine-learning service. The anchor contract is deployed on Ethereum Sepolia at 0x1Dd5…901a.'),
  ...TABLE('III', 'Implementation', ['Component', 'Technology'], [
    ['Web apps', 'React 18, TypeScript, Tailwind CSS (Vercel)'],
    ['APIs', 'Node.js 20, Express 5, MongoDB Atlas (Render)'],
    ['Signatures and hashing', 'Ed25519, SHA-256 (Node crypto); @noble/ed25519 in the browser'],
    ['Key files', 'Web Crypto PBKDF2-SHA-256, AES-256-GCM'],
    ['Transparency log', 'RFC 6962 Merkle tree, shared TypeScript package'],
    ['Smart contract', 'Solidity 0.8.24, Hardhat 2.30, ethers 6'],
    ['Public network', 'Ethereum Sepolia test network (chain 11155111)'],
    ['Tests', 'Vitest, Supertest, Hardhat tests (195 in total)'],
  ], [1.3, 3.2]),
  P('Four experiments were run. **E1 (security):** a simulated EduVault produces real Ed25519 signatures, certificates, Merkle proofs and anchors, and EduBridge\'s production verification modules are loaded directly with an in-memory database. Every scenario is run against every design on fresh state; where relevant, EduBridge first verifies an honest record so that it has history. An attacker who controls EduVault is assumed to keep anchoring, so that the stale-anchor rule does not reveal it. The college monitor is evaluated with the same shared audit function the website runs. Outcomes are *Blocked* (rejected), *Flagged* (sent to review), *Monitor alert* (accepted at import, but the college\'s monitor raises an alert), *Publicly logged* (accepted but recorded in the public log) or *Undetected*. **E2 (performance):** medians of 50 verifications and of 200–2,000 repetitions for primitives, on an Intel Core i7-1165G7 laptop with 16 GB RAM, Windows 11 and Node.js 20. **E3 (cost):** exact gas on a local EVM, against a baseline contract that stores every record hash. **E4 (live):** read-only measurements of the deployed system over the public internet (EduVault on Render, the public Sepolia RPC), 20 repetitions each, after a warm-up request to exclude cold starts.', { before: 60 }),
];

const resultsA = [
  H1('IX', 'Results and Discussion'),
  H2('A', 'Security'),
  P('Fig. 2 shows every scenario against every design, and Fig. 3 summarises the attacks. Design 0 stops only tampering by a student or outsider (T1–T3). Model A additionally blocks a swapped registry key, a self-made root and theft of the server database (T5–T7), and it flags a fake college and a new key certified with a stolen root for a known college (T4, T8). The attacks left to Model A all involve an attacker who controls EduVault and either holds valid keys or manipulates revocations and history.'),
  P('Model B flags rewritten history, rollback and forgeries kept out of the log (T12, T14, T16), and its verified copy of the log rejects a revoked record that EduVault presents as valid (T13). It turns T9, T10 and T11 into publicly logged events that an audit can find later, and it misses T15, where a rewritten log is shown to a verifier that joins later — the classic equivocation problem of transparency logs. Model C flags T15 through the fork check and T11 through the backdating check, so it stops 14 of the 16 attacks at import. The remaining two, T9 and T10, use genuinely valid keys, so no verifier check can reject them; under Model C the affected college\'s monitor raises an alert in both, because the log it is shown must contain the anchored forgery. No attack is undetected under Model C, and the monitor raised no alert in any honest case. All designs accept every genuine record. Models A–C send an honest key rotation (H4) to review, which is the operational price of pinning.'),
];
const resultsB = [
  H2('B', 'Performance'),
  P('Table IV shows that the cryptography is cheap: signing takes 0.05 ms and a full Model A certificate-and-signature check 0.25 ms. Fig. 4(a) shows EduBridge\'s own processing per verification, including its database look-ups and the verified log copy, with a zero-latency network: 0.5 ms for Design 0, 7.1 ms for A and about 17 ms for B and C. The number of network requests grows from 1 (Design 0 and A) to 5 (B) and 10 (C), and on a real network this, not computation, dominates.'),
  ...TABLE('IV', 'Cryptographic Operations (median, ms)', ['Operation', 'Median', '95th pct.'], [
    ['SHA-256 of a 300 KB PDF', '0.23', '0.39'],
    ['SHA-256 of the canonical record', '0.003', '0.005'],
    ['Ed25519 sign', '0.05', '0.11'],
    ['Ed25519 verify', '0.13', '0.37'],
    ['Model A check (certificate + record)', '0.25', '0.60'],
  ], [2.6, 0.9, 0.9]),
  P('Table V and Fig. 5 show how the log scales. Proof size grows with log_{2} *n*: an inclusion proof is 17 hashes (544 bytes) at 100,000 entries, and verification stays below 0.4 ms. Without the cache, generating a proof grows linearly to 1.81 s at 100,000 entries, which would make EduVault slow under load. With the sub-tree cache it stays at or below 0.15 ms at every size, a speed-up of up to 11,875×, and updating the tree head after an append takes 0.34 ms.'),
  ...TABLE('V', 'Merkle Proof Generation and Size', ['Entries', 'No cache (ms)', 'Cache (ms)', 'Verify (ms)', 'Proof size'], [
    ['100', '0.97', '0.013', '0.08', '7 / 224 B'],
    ['1,000', '16.7', '0.047', '0.11', '10 / 320 B'],
    ['10,000', '161', '0.034', '0.20', '14 / 448 B'],
    ['100,000', '1,810', '0.152', '0.31', '17 / 544 B'],
  ], [1.0, 1.1, 0.9, 0.9, 1.1]),
];
const resultsC = [
  H2('C', 'Blockchain Cost'),
  P(`Table VI lists the measured gas. One anchor costs ${fmt(gas.anchorSteady)} gas on the local EVM regardless of how many records it covers, while storing each record hash costs ${fmt(gas.naivePerDocument)} gas per transaction or about ${fmt(gas.naiveBatch['500'].perDocument)} gas per record in large batches. With *b* records per anchor the cost per record is`),
  EQ('*G*_{record} = *G*_{anchor} / *b*', 3),
  P(`so anchoring becomes cheaper than batched per-record storage once *b* exceeds about ${(gas.anchorSteady / gas.naiveBatch['500'].perDocument).toFixed(1)} on the same network, saves 96.7% at *b* = 100 and 99.7% at *b* = 1,000 (Fig. 6). Revocations and key changes cost nothing extra because they are log entries, whereas the baseline pays ${fmt(gas.naiveRevoke)} gas per revocation. Anchoring cost is also bounded in time: at one anchor every 5 minutes it never exceeds 288 anchors per day, however many records are issued. On Sepolia, the same bytecode used ${fmt(live.deployment.gasUsed)} gas to deploy and ${fmt(liveAnchorGas)} gas for its first anchor, against ${fmt(gas.anchorDeploy)} and ${fmt(gas.anchorFirst)} locally. We attribute this to the public network's current charges for creating new state, so practitioners should measure gas on the target network. Batching matters even more there: at 100 records per anchor the measured Sepolia cost is about ${fmt(liveAnchorGas / 100)} gas per record.`, { noIndent: true }),
  ...TABLE('VI', 'Gas Measurements', ['Item', 'Local EVM', 'Sepolia'], [
    ['Deploy anchor contract', fmt(gas.anchorDeploy), fmt(live.deployment.gasUsed)],
    ['One anchor (first)', fmt(gas.anchorFirst), fmt(liveAnchorGas)],
    ['One anchor (later)', fmt(gas.anchorSteady), '–'],
    ['Baseline: one record per tx', fmt(gas.naivePerDocument), '–'],
    ['Baseline: batch of 100, per record', fmt(gas.naiveBatch['100'].perDocument), '–'],
    ['Baseline: revoke one record', fmt(gas.naiveRevoke), '–'],
    ['Anchoring, b = 100, per record', fmt(gas.anchorSteady / 100), fmt(liveAnchorGas / 100)],
  ], [2.4, 1.0, 1.0]),
];
const resultsD = [
  H2('D', 'Live Deployment'),
  P(`Table VII and Fig. 4(b) report the deployed system over the internet. Each request to EduVault or to the public Sepolia RPC takes ${reqRange} ms at the median (Fig. 7). One verification therefore takes a median of ${fmt(e2e.A.medianMs)} ms with Model A (${e2e.A.requests} request), ${fmt(e2e.B.medianMs)} ms with B (${e2e.B.requests} requests, including the download of new log entries) and ${fmt(e2e.C.medianMs)} ms with C (${e2e.C.requests} requests), and every signature and proof verified correctly in all runs. Model C\'s extra time comes from reading anchors; EduBridge only reads the chain, so a slow network never delays EduVault\'s writes. Verification happens once per imported document, so between one and two seconds is acceptable for this workflow. At the time of measurement the live log held ${live.log.treeSize} entries; because proof sizes grow only logarithmically and the copy is updated incrementally, latency is dominated by round trips rather than log size.`),
  ...TABLE('VII', 'Live End-to-End Verification over the Internet', ['Design', 'Requests', 'Median (ms)', '95th pct. (ms)', 'Proofs valid'], live.endToEnd.map((e) => [e.model, e.requests, fmt(e.medianMs), fmt(e.p95Ms), e.proofsValid ? 'Yes' : 'No']), [0.8, 0.9, 1.0, 1.1, 1.0]),
];

const discussion = [
  H1('X', 'Discussion'),
  H2('A', 'When Is a Blockchain Needed?'),
  P('The results support a graded recommendation (Table VIII). Model A should be the default: it is almost free and removes the most damaging single-breach attacks. Model B adds public evidence and protection of history for three extra requests and no fees. Model C is justified when verifiers may join late or do not retain history, when backdating with retired keys is a realistic threat, or when colleges must be alerted reliably to forgeries made with stolen keys, for example in a multi-partner scholarship ecosystem with long-lived records. Batching then keeps the on-chain cost to a fraction of per-record designs.'),
  ...TABLE('VIII', 'Recommended Deployment Profiles', ['Setting', 'Design', 'Reason'], [
    ['Single verifier, low risk', 'A', 'Stops 8 of 16 attacks, no fees'],
    ['Audits required', 'B', 'History checked; forgeries leave evidence'],
    ['Many or new verifiers', 'C', 'Fork check without stored history'],
    ['Long-lived records, key theft', 'C', 'Backdating check uses block time'],
    ['Colleges must see forgeries', 'C + monitor', 'Log checked against the chain'],
  ], [1.6, 0.6, 2.3]),
  H2('B', 'Operational Trade-offs'),
  P('Pinning requires an administrator decision on each key rotation. The root key and the colleges\' key files must be kept safe, and a lost key requires re-certification. The operator wallet is a server secret, although its power is limited to appending anchors. Every additional layer adds a dependency, and the implementation fails closed: when the log or the chain cannot be reached, the record is marked "service unavailable" rather than accepted.'),
  H2('C', 'Limitations and Threats to Validity'),
  P('The attacks were executed against a simulation that uses the production verification code, not as a penetration test of the live deployment. Only one verifier was evaluated; the gossip benefits of several witnesses were not measured. The live log was small, and Sepolia is a test network whose gas schedule may differ from main networks, as the local/Sepolia difference shows. Local timings vary between runs on a laptop; we therefore report medians and 95th percentiles, and the security outcomes and gas values are deterministic. The college monitor only helps if colleges run it and keep their journals in step across computers; it detects stolen-key forgeries after import, not before. No user study of key handling by college staff was conducted.'),
];

const conclusion = [
  H1('XI', 'Conclusion and Future Work'),
  P('We showed how to remove a document locker as the single point of trust in credential verification, in three cumulative layers implemented in a deployed sponsorship platform. College-held keys with an offline root and pinning stop most attacks at negligible cost. A witnessed transparency log with a verified copy at the verifier protects history and hidden revocations and turns the remaining attacks into public evidence. Blockchain anchoring closes the remaining gaps — backdating with retired keys, equivocation towards new verifiers and split views towards colleges — and costs a fraction of per-record on-chain storage when anchors are batched; with the college monitor, every attack in our evaluation is either stopped at import or reported to the affected college. Future work includes automatic alerts from the monitor to verifiers, gossip among several verifiers, a threshold root key held by multiple officials, export as W3C Verifiable Credentials, a cost study on main networks and layer-2 chains, and a user study of key handling.'),
];

const references = [
  'Ministry of Electronics and Information Technology, Government of India, "DigiLocker." [Online]. Available: https://www.digilocker.gov.in',
  'A. Grech and A. F. Camilleri, "Blockchain in Education," JRC Science for Policy Report, Publications Office of the European Union, Luxembourg, 2017.',
  'M. Turkanović, M. Hölbl, K. Košič, M. Heričko, and A. Kamišalić, "EduCTX: A blockchain-based higher education credit platform," IEEE Access, vol. 6, pp. 5112–5127, 2018.',
  'Blockcerts, "Blockcerts: The open standard for blockchain credentials." [Online]. Available: https://www.blockcerts.org',
  'European Commission, "European Blockchain Services Infrastructure (EBSI)." [Online]. Available: https://ec.europa.eu/digital-building-blocks/sites/display/EBSI',
  'W3C, "Verifiable Credentials Data Model v1.1," W3C Recommendation, Mar. 2022.',
  'B. Laurie, A. Langley, and E. Kasper, "Certificate Transparency," IETF RFC 6962, Jun. 2013.',
  'B. Laurie, E. Messeri, and R. Stradling, "Certificate Transparency Version 2.0," IETF RFC 9162, Dec. 2021.',
  'B. Laurie, "Certificate Transparency," Commun. ACM, vol. 57, no. 10, pp. 40–46, Oct. 2014.',
  'S. A. Crosby and D. S. Wallach, "Efficient data structures for tamper-evident logging," in Proc. 18th USENIX Security Symp., 2009, pp. 317–334.',
  'M. S. Melara, A. Blankstein, J. Bonneau, E. W. Felten, and M. J. Freedman, "CONIKS: Bringing key transparency to end users," in Proc. 24th USENIX Security Symp., 2015, pp. 383–398.',
  'A. Tomescu and S. Devadas, "Catena: Efficient non-equivocation via Bitcoin," in Proc. IEEE Symp. Security and Privacy, 2017, pp. 393–409.',
  'S. Haber and W. S. Stornetta, "How to time-stamp a digital document," J. Cryptology, vol. 3, no. 2, pp. 99–111, 1991.',
  'S. Nakamoto, "Bitcoin: A peer-to-peer electronic cash system," 2008.',
  'G. Wood, "Ethereum: A secure decentralised generalised transaction ledger," Ethereum Yellow Paper, 2014.',
  'D. J. Bernstein, N. Duif, T. Lange, P. Schwabe, and B.-Y. Yang, "High-speed high-security signatures," J. Cryptographic Eng., vol. 2, no. 2, pp. 77–89, 2012.',
  'S. Josefsson and I. Liusvaara, "Edwards-Curve Digital Signature Algorithm (EdDSA)," IETF RFC 8032, Jan. 2017.',
  'D. Cooper et al., "Internet X.509 public key infrastructure certificate and certificate revocation list (CRL) profile," IETF RFC 5280, May 2008.',
  'C. Evans, C. Palmer, and R. Sleevi, "Public Key Pinning Extension for HTTP," IETF RFC 7469, Apr. 2015.',
  'D. Wendlandt, D. G. Andersen, and A. Perrig, "Perspectives: Improving SSH-style host authentication with multi-path probing," in Proc. USENIX Annu. Tech. Conf., 2008, pp. 321–334.',
  'J. Prins, "DigiNotar Certificate Authority breach \'Operation Black Tulip\'," Fox-IT, Interim Report, Sep. 2011.',
  'Z. Newman, J. S. Meyers, and S. Torres-Arias, "Sigstore: Software signing for everybody," in Proc. ACM SIGSAC Conf. Computer and Communications Security (CCS), 2022, pp. 2353–2367.',
  'K. Moriarty, B. Kaliski, and A. Rusch, "PKCS #5: Password-Based Cryptography Specification Version 2.1," IETF RFC 8018, Jan. 2017.',
  'M. Dworkin, "Recommendation for block cipher modes of operation: Galois/Counter Mode (GCM) and GMAC," NIST SP 800-38D, Nov. 2007.',
  'Government of India, "The Digital Personal Data Protection Act, 2023 (No. 22 of 2023)," The Gazette of India, Aug. 2023.',
  'Tierion, "Chainpoint: A scalable protocol for anchoring data in the blockchain and generating blockchain receipts," White paper, 2016.',
];
const refsBlock = [
  new Paragraph({ children: [new TextRun({ text: 'References', font: FONT, size: BODY, smallCaps: true })], alignment: AlignmentType.CENTER, spacing: { before: 200, after: 80 } }),
  ...references.map(
    (r, i) =>
      new Paragraph({
        children: [new TextRun({ text: `[${i + 1}]\t${r}`, font: FONT, size: SMALL })],
        indent: { left: 360, hanging: 360 },
        tabStops: [{ type: 'left', position: 360 }],
        alignment: AlignmentType.JUSTIFIED,
        spacing: { after: 30 },
      }),
  ),
];

/* ============================================================ SECTIONS */
const twoCol = (children) => ({ properties: { type: SectionType.CONTINUOUS, page: PAGE, column: { count: 2, space: 360, equalWidth: true } }, children });
const oneCol = (children) => ({ properties: { type: SectionType.CONTINUOUS, page: PAGE, column: { count: 1 } }, children });
const WIDE = 7.0;

const doc = new Document({
  creator: 'EduBridge research',
  title: 'Removing the Single Point of Trust in Digital Academic Credential Verification',
  styles: { default: { document: { run: { font: FONT, size: BODY } } } },
  numbering: { config: [{ reference: 'contrib', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1)', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 300, hanging: 260 } } } }] }] },
  sections: [
    { properties: { page: PAGE, column: { count: 1 } }, children: title },
    twoCol([...abstract, ...intro, ...related, ...model]),
    oneCol(FIGURE('fig1_architecture', 'Fig. 1. Architecture. Tags show the layer each component belongs to: A (issuer-held keys, root certificates, pinning), B (witnessed transparency log) and C (blockchain anchoring). EduBridge keeps its own copy of the root public key and the chain address.', WIDE)),
    twoCol([...modelA, ...modelB, ...modelC, ...impl, ...resultsA]),
    oneCol(FIGURE('fig2_security_matrix', 'Fig. 2. Security matrix: 4 honest cases (H1–H4) and 16 attacks (T1–T16) against the original design (0) and Models A–C, executed with EduBridge’s verification code. Darker cells mean stronger protection (Monitor alert: accepted at import but reported to the affected college); hatched cells are honest records sent to review.', WIDE)),
    twoCol([...FIGURE('fig3_security_summary', 'Fig. 3. Outcome of the 16 attacks per design.', 3.4), ...resultsB]),
    oneCol([
      ...FIGURE('fig4_latency', 'Fig. 4. Verification time per design: (a) EduBridge’s own processing with a simulated zero-latency network (median, bar; 95th percentile, whisker; number of network requests); (b) end-to-end over the internet against the deployed system and Ethereum Sepolia.', WIDE),
      ...FIGURE('fig5_merkle_scaling', 'Fig. 5. Transparency log scaling: (a) inclusion-proof generation without and with the sub-tree cache, and verification time (log scales); (b) proof size grows with log₂ n.', WIDE),
    ]),
    twoCol([
      ...resultsC,
      ...FIGURE('fig6_gas_per_marksheet', 'Fig. 6. Gas per marksheet against batch size: per-record storage (one transaction each, or batched) versus log anchoring on the local EVM and on Sepolia.', 3.4),
      ...resultsD,
      ...FIGURE('fig7_live_requests', 'Fig. 7. Latency of each network request to the deployed EduVault and the public Sepolia RPC (median, bar; 95th percentile, whisker).', 3.4),
      ...discussion,
      ...conclusion,
      ...refsBlock,
    ]),
  ],
});

const out = path.join(OUT_DIR, 'EduBridge_Trust_Paper.docx');
Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync(out, buf);
  console.log('wrote', out, `(${(buf.length / 1024).toFixed(0)} KB)`);
});
