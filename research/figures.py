"""
Paper figures from research/results/*.csv|json  ->  research/results/figures/*.png|pdf

    python research/figures.py

Colours follow the validated palettes (dataviz validator):
  designs 0/A/B/C  categorical slots 1-4  #257de0 #f47230 #00b894 #f2a600 (adjacent CVD dE 11.8, labels carry contrast relief)
  outcome levels   ordinal blue ramp      #0e3d7e #2370cd #84b9f3 + neutral gray for "undetected"
Sized for IEEE: single column 3.5 in, double column 7.16 in.
"""
import csv
import json
import os

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch, Patch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "research", "results")
OUT = os.path.join(RES, "figures")
os.makedirs(OUT, exist_ok=True)

DESIGN = {"0": "#257de0", "A": "#f47230", "B": "#00b894", "C": "#f2a600"}
DESIGN_NAME = {"0": "0  Central registry", "A": "A  PKI + pinning", "B": "B  + transparency log", "C": "C  + blockchain"}
LEVEL = {"Blocked": "#0e3d7e", "Flagged": "#2370cd", "Detected by college monitor": "#519ced", "Accepted, publicly logged": "#84b9f3", "Undetected": "#d9d9d9"}
TEXT, TEXT2, GRID = "#191919", "#666666", "#e6e6e6"
SINGLE, DOUBLE = 3.5, 7.16

plt.rcParams.update({
    "font.family": "serif",
    "font.serif": ["Times New Roman", "Times", "DejaVu Serif"],
    "font.size": 8,
    "axes.titlesize": 8.5,
    "axes.labelsize": 8,
    "xtick.labelsize": 7.5,
    "ytick.labelsize": 7.5,
    "legend.fontsize": 7.5,
    "axes.edgecolor": "#bdbdbd",
    "axes.linewidth": 0.6,
    "axes.labelcolor": TEXT,
    "xtick.color": TEXT2,
    "ytick.color": TEXT2,
    "text.color": TEXT,
    "axes.grid": True,
    "grid.color": GRID,
    "grid.linewidth": 0.6,
    "axes.axisbelow": True,
    "legend.frameon": False,
    "savefig.dpi": 300,
    "savefig.bbox": "tight",
    "savefig.pad_inches": 0.03,
})


def save(fig, name):
    for ext in ("png", "pdf"):
        fig.savefig(os.path.join(OUT, f"{name}.{ext}"))
    plt.close(fig)
    print("  wrote", name)


def read_csv(name):
    with open(os.path.join(RES, name), newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def clean_spines(ax, keep=("left", "bottom")):
    for s in ("top", "right", "left", "bottom"):
        ax.spines[s].set_visible(s in keep)


security = read_csv("security.csv")
timing = read_csv("verification-timing.csv")
merkle = read_csv("merkle.csv")
gas = json.load(open(os.path.join(RES, "gas.json"), encoding="utf-8"))
live_path = os.path.join(RES, "live.json")
live = json.load(open(live_path, encoding="utf-8")) if os.path.exists(live_path) else None
MODELS = ["0", "A", "B", "C"]

# ---------------------------------------------------------------- Fig 1: architecture
def fig_architecture():
    fig, ax = plt.subplots(figsize=(DOUBLE, 3.3))
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 47)
    ax.axis("off")
    STEP = 2.55

    def box(x, y, w, h, title, lines, tags):
        ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0.3,rounding_size=1.0", linewidth=0.8, edgecolor="#9e9e9e", facecolor="#fafafa"))
        ax.text(x + w / 2, y + h - 1.8, title, ha="center", va="top", fontsize=7.8, fontweight="bold")
        for i, line in enumerate(lines):
            ax.text(x + w / 2, y + h - 5.4 - i * STEP, line, ha="center", va="top", fontsize=6.3, color=TEXT2)
        # Layer tags in their own row at the bottom right, clear of the text.
        for j, (t, c) in enumerate(reversed(tags)):
            ax.text(x + w - 1.2 - j * 3.6, y + 1.0, t, fontsize=6.0, fontweight="bold", color="white", ha="right", va="bottom",
                    bbox=dict(boxstyle="round,pad=0.22", facecolor=c, edgecolor="none"))

    def arrow(x1, y1, x2, y2, label="", dashed=False, lx=0.0, ly=0.0):
        ax.add_patch(FancyArrowPatch((x1, y1), (x2, y2), arrowstyle="-|>", mutation_scale=8, linewidth=0.8, color="#5f5f5f", linestyle="--" if dashed else "-"))
        if label:
            ax.text((x1 + x2) / 2 + lx, (y1 + y2) / 2 + ly, label, fontsize=5.9, color=TEXT2, ha="center", va="center", linespacing=1.1)

    A, B, C = ("A", DESIGN["A"]), ("B", DESIGN["B"]), ("C", DESIGN["C"])
    box(1, 27, 22, 17, "College (issuer)", ["Ed25519 key made in the browser", "key file: PBKDF2 + AES-GCM", "signs each marksheet hash"], [A])
    box(1, 2, 22, 17, "Root authority", ["offline root key (USB file)", "certifies college keys after", "a phone fingerprint check"], [A])
    box(33, 2, 26, 42, "EduVault (locker)", ["issuer registry:", "public keys + root certificates", "", "marksheet store, student consent,", "one-time 10-minute share codes", "",
                                             "append-only Merkle log (RFC 6962):", "signed tree heads, inclusion and", "consistency proofs, sub-tree cache", "",
                                             "anchoring job every N minutes"], [A, B, C])
    box(69, 27, 30, 17, "EduBridge (verifier)", ["signature, root certificate, key pinning", "log witness: consistency + inclusion", "chain: anchor match + backdating check"], [A, B, C])
    box(69, 2, 30, 17, "Public blockchain (EVM)", ["EduVaultAnchor contract", "append-only (size, root, block time)", "Sepolia 0x1Dd5…901a"], [C])

    arrow(23.6, 37, 32.4, 37, "issue\n(signed)", ly=2.6)
    arrow(23.6, 10.5, 32.4, 10.5, "key\ncertificates", ly=2.6)
    arrow(59.6, 38, 68.4, 38, "consented\nshare", ly=2.6)
    arrow(68.4, 32, 59.6, 32, "registry,\nlog proofs", dashed=True, ly=-2.8)
    arrow(59.6, 10.5, 68.4, 10.5, "anchor\n(size, root)", ly=2.6)
    arrow(84, 19.6, 84, 26.4, "reads anchors", lx=7.2)
    ax.text(84, 46.2, "root public key kept in EduBridge's own settings", fontsize=6.0, color=TEXT2, ha="center", style="italic")
    save(fig, "fig1_architecture")


# ---------------------------------------------------------------- Fig 2: security matrix
def fig_security_matrix():
    ids, titles = [], {}
    for r in security:
        if r["id"] not in titles:
            ids.append(r["id"])
            titles[r["id"]] = r["title"]
    cell = {(r["id"], r["model"]): r["outcome"] for r in security}
    short = {"Accepted": "Accepted", "False alarm": "Review", "Blocked": "Blocked", "Flagged": "Flagged",
             "Detected by college monitor": "Monitor alert", "Accepted, publicly logged": "Logged", "Undetected": "Undetected"}
    fig, ax = plt.subplots(figsize=(DOUBLE, 4.6))
    n = len(ids)
    for i, sid in enumerate(ids):
        y = n - 1 - i
        for j, m in enumerate(MODELS):
            o = cell[(sid, m)]
            if o == "Accepted":
                fc, tc, hatch = "#ffffff", TEXT, None
            elif o == "False alarm":
                fc, tc, hatch = "#ffffff", TEXT, "////"
            else:
                fc = LEVEL[o]
                tc = "white" if o in ("Blocked", "Flagged") else TEXT
                hatch = None
            ax.add_patch(plt.Rectangle((j + 0.04, y + 0.06), 0.92, 0.88, facecolor=fc, edgecolor="#cfcfcf" if fc == "#ffffff" else "white",
                                       linewidth=0.6, hatch=hatch))
            ax.text(j + 0.5, y + 0.5, short[o], ha="center", va="center", fontsize=6.8, color=tc,
                    bbox=dict(boxstyle="square,pad=0.1", facecolor="white", edgecolor="none") if hatch else None)
        ax.text(-0.08, y + 0.5, f"{sid}  {titles[sid]}", ha="right", va="center", fontsize=6.9)
    ax.axhline(n - 4, color="#7a7a7a", linewidth=0.8, xmin=0, xmax=1)
    ax.set_xlim(0, 4)
    ax.set_ylim(0, n)
    ax.set_xticks([j + 0.5 for j in range(4)])
    ax.set_xticklabels([DESIGN_NAME[m] for m in MODELS], fontsize=7.2)
    ax.xaxis.tick_top()
    ax.set_yticks([])
    ax.grid(False)
    clean_spines(ax, keep=())
    ax.text(-0.08, n - 2, "honest", ha="right", va="center", fontsize=6.5, color=TEXT2, alpha=0)  # spacing only
    legend = [Patch(facecolor=LEVEL["Blocked"], label="Blocked (rejected)"), Patch(facecolor=LEVEL["Flagged"], label="Flagged (human review)"),
              Patch(facecolor=LEVEL["Detected by college monitor"], label="Detected by college monitor"),
              Patch(facecolor=LEVEL["Accepted, publicly logged"], label="Accepted, publicly logged"), Patch(facecolor=LEVEL["Undetected"], label="Undetected"),
              Patch(facecolor="white", edgecolor="#cfcfcf", label="Honest: accepted"), Patch(facecolor="white", edgecolor="#cfcfcf", hatch="////", label="Honest: review (pinning cost)")]
    ax.legend(handles=legend, ncol=4, loc="upper center", bbox_to_anchor=(0.5, -0.01), fontsize=6.8, handlelength=1.4, columnspacing=1.2)
    save(fig, "fig2_security_matrix")


# ---------------------------------------------------------------- Fig 3: outcome summary
def fig_security_summary():
    order = ["Blocked", "Flagged", "Detected by college monitor", "Accepted, publicly logged", "Undetected"]
    label = {"Blocked": "Blocked", "Flagged": "Flagged", "Detected by college monitor": "Monitor alert", "Accepted, publicly logged": "Publicly logged", "Undetected": "Undetected"}
    counts = {m: {o: sum(1 for r in security if r["model"] == m and r["kind"] == "attack" and r["outcome"] == o) for o in order} for m in MODELS}
    fig, ax = plt.subplots(figsize=(SINGLE, 1.95))
    ys = list(range(len(MODELS)))[::-1]
    for y, m in zip(ys, MODELS):
        left = 0
        for o in order:
            v = counts[m][o]
            if not v:
                continue
            ax.barh(y, v, left=left, height=0.62, color=LEVEL[o], edgecolor="white", linewidth=1.0)
            ax.text(left + v / 2, y, str(v), ha="center", va="center", fontsize=7, color="white" if o in ("Blocked", "Flagged") else TEXT)
            left += v
    ax.set_yticks(ys)
    ax.set_yticklabels([DESIGN_NAME[m] for m in MODELS])
    ax.set_xlim(0, 16)
    ax.set_xticks(range(0, 17, 4))
    ax.set_xlabel("Attack scenarios (of 16)")
    ax.grid(axis="y", visible=False)
    clean_spines(ax, keep=("bottom",))
    ax.tick_params(axis="y", length=0)
    ax.legend(handles=[Patch(facecolor=LEVEL[o], label=label[o]) for o in order], ncol=3, loc="lower center", bbox_to_anchor=(0.4, 1.0), fontsize=6.6,
              handlelength=1.1, columnspacing=0.8)
    save(fig, "fig3_security_summary")


# ---------------------------------------------------------------- Fig 4: verification latency
def fig_latency():
    have_live = live and live.get("available")
    fig, axes = plt.subplots(1, 2 if have_live else 1, figsize=(DOUBLE if have_live else SINGLE, 1.9))
    axes = list(axes) if have_live else [axes]
    t = {r["model"]: r for r in timing}
    ax = axes[0]
    vals = [float(t[m]["medianMs"]) for m in MODELS]
    p95 = [float(t[m]["p95Ms"]) for m in MODELS]
    ax.bar(range(4), vals, width=0.58, color=[DESIGN[m] for m in MODELS], edgecolor="white", linewidth=1.0)
    ax.errorbar(range(4), vals, yerr=[[0] * 4, [p - v for p, v in zip(p95, vals)]], fmt="none", ecolor="#7a7a7a", elinewidth=0.7, capsize=2)
    for i, m in enumerate(MODELS):
        ax.text(i, p95[i] * 1.04 + 0.2, f"{vals[i]:.1f} ms\n{t[m]['calls']} req.", ha="center", va="bottom", fontsize=6.6)
    ax.set_xticks(range(4))
    ax.set_xticklabels(MODELS)
    ax.set_xlabel("Design")
    ax.set_ylabel("Verifier time (ms)")
    ax.set_ylim(0, max(p95) * 1.45)
    ax.set_title("(a) EduBridge processing, simulated zero-latency network", loc="left")
    ax.grid(axis="x", visible=False)
    clean_spines(ax)
    if have_live:
        ax = axes[1]
        e = {r["model"]: r for r in live["endToEnd"]}
        lm = ["A", "B", "C"]
        lv = [e[m]["medianMs"] for m in lm]
        lp = [e[m]["p95Ms"] for m in lm]
        ax.bar(range(3), lv, width=0.5, color=[DESIGN[m] for m in lm], edgecolor="white", linewidth=1.0)
        ax.errorbar(range(3), lv, yerr=[[0] * 3, [p - v for p, v in zip(lp, lv)]], fmt="none", ecolor="#7a7a7a", elinewidth=0.7, capsize=2)
        for i, m in enumerate(lm):
            ax.text(i, lp[i] * 1.03 + 10, f"{lv[i]:.0f} ms\n{e[m]['requests']} req.", ha="center", va="bottom", fontsize=6.6)
        ax.set_xticks(range(3))
        ax.set_xticklabels(lm)
        ax.set_xlabel("Design")
        ax.set_ylabel("End-to-end time (ms)")
        ax.set_ylim(0, max(lp) * 1.4)
        ax.set_title(f"(b) Live: Render + {live['network']['name']} over the internet", loc="left")
        ax.grid(axis="x", visible=False)
        clean_spines(ax)
    fig.tight_layout(w_pad=2.5)
    save(fig, "fig4_latency")


# ---------------------------------------------------------------- Fig 5: Merkle scaling
def fig_merkle():
    n = [int(r["entries"]) for r in merkle]
    fig, (a, b) = plt.subplots(1, 2, figsize=(DOUBLE, 2.0))
    series = [("Inclusion proof, no cache", "inclusionProofMs", DESIGN["0"], "o"),
              ("Inclusion proof, sub-tree cache", "cachedInclusionProofMs", DESIGN["A"], "s"),
              ("Inclusion proof, verify", "inclusionVerifyMs", DESIGN["B"], "^")]
    # End labels: the two small series can sit close together, so one goes above and one below.
    nudge = {"inclusionProofMs": 1.0, "cachedInclusionProofMs": 0.55, "inclusionVerifyMs": 1.8}
    for label, key, color, marker in series:
        ys = [float(r[key]) for r in merkle]
        a.plot(n, ys, color=color, linewidth=1.4, marker=marker, markersize=4, label=label)
        a.text(n[-1] * 1.25, ys[-1] * nudge[key], (f"{ys[-1]:,.0f} ms" if ys[-1] >= 10 else f"{ys[-1]:.3g} ms"), fontsize=6.4, va="center")
    a.set_xscale("log")
    a.set_yscale("log")
    a.set_xlim(n[0] * 0.7, n[-1] * 6)
    a.set_xlabel("Log entries")
    a.set_ylabel("Time (ms, log scale)")
    a.set_title("(a) Making and checking an inclusion proof", loc="left")
    a.legend(loc="upper left", fontsize=6.6)
    clean_spines(a)
    sizes = [int(r["inclusionHashes"]) for r in merkle]
    csizes = [int(r["consistencyHashes"]) for r in merkle]
    b.plot(n, sizes, color=DESIGN["0"], linewidth=1.4, marker="o", markersize=4, label="Inclusion proof")
    b.plot(n, csizes, color=DESIGN["A"], linewidth=1.4, marker="s", markersize=4, label="Consistency proof")
    for x, y in zip(n, sizes):
        b.text(x, y + 1.6, f"{y} ({y * 32} B)", ha="center", va="bottom", fontsize=6.2, bbox=dict(boxstyle="square,pad=0.05", facecolor="white", edgecolor="none"))
    b.set_xscale("log")
    b.set_ylim(0, max(sizes) * 1.4)
    b.set_xlim(n[0] * 0.5, n[-1] * 2)
    b.set_xlabel("Log entries")
    b.set_ylabel("Hashes in proof")
    b.set_title("(b) Proof size grows with log₂(n)", loc="left")
    b.legend(loc="lower right", fontsize=6.6)
    clean_spines(b)
    fig.tight_layout(w_pad=2.5)
    save(fig, "fig5_merkle_scaling")


# ---------------------------------------------------------------- Fig 6: gas per marksheet
def fig_gas():
    batches = [1, 10, 100, 1000]

    def naive_batched(b):
        if b == 1:
            return gas["naivePerDocument"]
        return gas["naiveBatch"]["10" if b <= 10 else "100" if b <= 100 else "500"]["perDocument"]

    series = [("Naive: one transaction per marksheet", [gas["naivePerDocument"]] * 4, DESIGN["0"], "o"),
              ("Naive: batched hashes", [naive_batched(b) for b in batches], DESIGN["A"], "s"),
              ("Anchoring, local EVM", [gas["anchorSteady"] / b for b in batches], DESIGN["B"], "^")]
    if live and live.get("available") and live["anchors"]:
        g = [x["gasUsed"] for x in live["anchors"] if x.get("gasUsed")]
        if g:
            avg = sum(g) / len(g)
            series.append((f"Anchoring, {live['network']['name']} (measured)", [avg / b for b in batches], DESIGN["C"], "D"))
    fig, ax = plt.subplots(figsize=(SINGLE, 2.8))
    for label, ys, color, marker in series:
        ax.plot(batches, ys, color=color, linewidth=1.4, marker=marker, markersize=4, label=label)
        ax.text(1000 * 1.35, ys[-1], f"{ys[-1]:,.0f}", fontsize=6.3, va="center")
    ax.set_xscale("log")
    ax.set_yscale("log")
    ax.set_xlim(0.7, 6000)
    ax.set_xlabel("Marksheets per anchor / batch")
    ax.set_ylabel("Gas per marksheet (log scale)")
    ax.legend(loc="lower center", bbox_to_anchor=(0.45, 1.0), ncol=2, fontsize=6.2, handlelength=1.6, columnspacing=1.0)
    clean_spines(ax)
    save(fig, "fig6_gas_per_marksheet")


# ---------------------------------------------------------------- Fig 7: live request latency
def fig_live_requests():
    if not (live and live.get("available")):
        return
    rows = live["requests"]
    names = [r["request"].replace(" (GET /api/registry/issuers/:id)", "").replace(" (GET /api/log/sth)", "") for r in rows]
    med = [r["medianMs"] for r in rows]
    p95 = [r["p95Ms"] for r in rows]
    fig, ax = plt.subplots(figsize=(SINGLE, 1.9))
    ys = list(range(len(rows)))[::-1]
    ax.barh(ys, med, height=0.55, color=DESIGN["0"], edgecolor="white")
    ax.errorbar(med, ys, xerr=[[0] * len(med), [p - m for p, m in zip(p95, med)]], fmt="none", ecolor="#7a7a7a", elinewidth=0.7, capsize=2)
    for y, m, p in zip(ys, med, p95):
        ax.text(p + 8, y, f"{m:.0f} ms", va="center", fontsize=6.6)
    ax.set_yticks(ys)
    ax.set_yticklabels(names, fontsize=6.8)
    ax.set_xlabel("Latency over the internet (ms), median and 95th percentile")
    ax.set_xlim(0, max(p95) * 1.3)
    ax.grid(axis="y", visible=False)
    clean_spines(ax, keep=("bottom",))
    ax.tick_params(axis="y", length=0)
    save(fig, "fig7_live_requests")


if __name__ == "__main__":
    fig_architecture()
    fig_security_matrix()
    fig_security_summary()
    fig_latency()
    fig_merkle()
    fig_gas()
    fig_live_requests()
    print("Figures in", OUT)
