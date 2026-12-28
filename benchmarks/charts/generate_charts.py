#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Deterministic SVG chart generator for Corevelos benchmarks.

Reads `benchmarks/results/processed/summary.json` and emits clean,
self-contained SVG vector charts for GitHub README rendering (compatible
with both GitHub Light and Dark themes).

Zero external dependencies (Python 3 stdlib only).
"""

from __future__ import annotations

import html
import json
import os
import sys
from pathlib import Path


BG = "#0d1117"
CARD = "#161b22"
BORDER = "#30363d"
TEXT = "#f0f6fc"
MUTED = "#8b949e"
GRID = "#21262d"
BRAND = "#16c99c"
BRAND_DIM = "#0f766e"
SKY = "#38bdf8"
VIOLET = "#a78bfa"


def esc(s: str) -> str:
    return html.escape(str(s), quote=True)


def svg_header(w: int, h: int, title: str, subtitle: str) -> list[str]:
    return [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img" aria-label="{esc(title)}">',
        "<defs>",
        '  <linearGradient id="brandGrad" x1="0" y1="0" x2="1" y2="0">',
        f'    <stop offset="0%" stop-color="{BRAND}"/>',
        '    <stop offset="100%" stop-color="#34d399"/>',
        "  </linearGradient>",
        '  <linearGradient id="skyGrad" x1="0" y1="0" x2="1" y2="0">',
        f'    <stop offset="0%" stop-color="{SKY}"/>',
        '    <stop offset="100%" stop-color="#60a5fa"/>',
        "  </linearGradient>",
        '  <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">',
        f'    <stop offset="0%" stop-color="{BRAND}" stop-opacity="0.35"/>',
        f'    <stop offset="100%" stop-color="{BRAND}" stop-opacity="0.02"/>',
        "  </linearGradient>",
        "</defs>",
        "<style>",
        '  text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }',
        f"  .title {{ fill: {TEXT}; font-size: 18px; font-weight: 700; }}",
        f"  .sub {{ fill: {MUTED}; font-size: 12px; font-weight: 400; }}",
        f"  .label {{ fill: {TEXT}; font-size: 12.5px; font-weight: 500; }}",
        f"  .val {{ fill: {TEXT}; font-size: 12px; font-weight: 700; }}",
        f"  .val-muted {{ fill: {MUTED}; font-size: 11px; font-weight: 500; }}",
        f"  .axis {{ fill: {MUTED}; font-size: 11px; }}",
        f"  .badge {{ fill: {BRAND}; font-size: 11px; font-weight: 700; }}",
        "</style>",
        f'<rect x="0.5" y="0.5" width="{w-1}" height="{h-1}" rx="12" fill="{BG}" stroke="{BORDER}"/>',
        f'<text x="28" y="36" class="title">{esc(title)}</text>',
        f'<text x="28" y="56" class="sub">{esc(subtitle)}</text>',
    ]


def gen_lifecycle_chart(summary: dict, out_path: Path) -> None:
    lc = summary["suite1_lifecycle_512m"]["metrics"]
    node_boot = summary["suite1_lifecycle_512m"].get("node_side_kvm_boot_p50_ms")

    rows = []
    rows.append(("Warm Exec (Python 3)", lc["steady_state_exec_python_ms"]["p50_ms"], lc["steady_state_exec_python_ms"]["p95_ms"]))
    rows.append(("Warm Exec (Shell echo)", lc["steady_state_exec_echo_ms"]["p50_ms"], lc["steady_state_exec_echo_ms"]["p95_ms"]))
    if node_boot:
        rows.append(("KVM MicroVM Boot (Node-Side)", node_boot, summary["suite1_lifecycle_512m"].get("node_side_kvm_boot_p95_ms", node_boot)))
    rows.append(("Live Full-VM Pause (RAM+Disk)", lc["pause_ms"]["p50_ms"], lc["pause_ms"]["p95_ms"]))
    rows.append(("Cold VM Boot (API Ready)", lc["cold_boot_api_ms"]["p50_ms"], lc["cold_boot_api_ms"]["p95_ms"]))
    rows.append(("Clean Teardown (Kill)", lc["kill_ms"]["p50_ms"], lc["kill_ms"]["p95_ms"]))
    rows.append(("Boot from Live Snapshot", lc["boot_from_snapshot_ms"]["p50_ms"], lc["boot_from_snapshot_ms"]["p95_ms"]))
    rows.append(("In-Place Live Rollback", lc["rollback_ms"]["p50_ms"], lc["rollback_ms"]["p95_ms"]))
    rows.append(("Cold Start -> Guest Ready", lc["cold_time_to_ready_ms"]["p50_ms"], lc["cold_time_to_ready_ms"]["p95_ms"]))
    rows.append(("Live Snapshot Create", lc["snapshot_create_ms"]["p50_ms"], lc["snapshot_create_ms"]["p95_ms"]))
    rows.append(("Live Full-VM Resume", lc["resume_api_ms"]["p50_ms"], lc["resume_api_ms"]["p95_ms"]))
    rows.append(("Cold Start -> 1st Command (TTFC)", lc["cold_time_to_first_cmd_ms"]["p50_ms"], lc["cold_time_to_first_cmd_ms"]["p95_ms"]))

    w = 880
    row_h = 38
    top = 92
    bottom = 52
    h = top + len(rows) * row_h + bottom
    label_x = 28
    bar_x = 268
    bar_max_w = 450
    max_val = max(max(r[1], r[2]) for r in rows) * 1.15

    svg = svg_header(
        w,
        h,
        "Corevelos KVM MicroVM Lifecycle Latency (p50 vs p95)",
        "Hardware-isolated KVM Linux MicroVMs (2 vCPU / 512 MiB, NVMe XFS Reflink) · Lower is faster (ms)",
    )

    # Legend
    svg.append(f'<rect x="{w-240}" y="22" width="12" height="12" rx="3" fill="url(#brandGrad)"/>')
    svg.append(f'<text x="{w-222}" y="32" class="axis">p50 (median)</text>')
    svg.append(f'<rect x="{w-130}" y="22" width="12" height="12" rx="3" fill="{SKY}" fill-opacity="0.45"/>')
    svg.append(f'<text x="{w-112}" y="32" class="axis">p95 (tail)</text>')

    # Vertical grid
    ticks = [0, 50, 100, 150, 200, 250, 300]
    ticks = [t for t in ticks if t <= max_val + 10]
    for t in ticks:
        gx = bar_x + (t / max_val) * bar_max_w
        svg.append(f'<line x1="{gx:.1f}" y1="{top-12}" x2="{gx:.1f}" y2="{h-bottom+6}" stroke="{GRID}" stroke-width="1"/>')
        svg.append(f'<text x="{gx:.1f}" y="{h-bottom+22}" text-anchor="middle" class="axis">{t}ms</text>')

    for idx, (label, p50, p95) in enumerate(rows):
        y = top + idx * row_h
        w50 = max(3.0, (p50 / max_val) * bar_max_w)
        w95 = max(3.0, (p95 / max_val) * bar_max_w)
        if idx % 2 == 0:
            svg.append(f'<rect x="16" y="{y-4}" width="{w-32}" height="{row_h-4}" rx="6" fill="{CARD}" fill-opacity="0.55"/>')
        svg.append(f'<text x="{label_x}" y="{y+17}" class="label">{esc(label)}</text>')
        # p95 background bar
        svg.append(f'<rect x="{bar_x}" y="{y+4}" width="{w95:.1f}" height="20" rx="4" fill="{SKY}" fill-opacity="0.30"/>')
        # p50 foreground bar
        svg.append(f'<rect x="{bar_x}" y="{y+4}" width="{w50:.1f}" height="20" rx="4" fill="url(#brandGrad)"/>')
        val_x = bar_x + max(w50, w95) + 10
        svg.append(
            f'<text x="{val_x:.1f}" y="{y+18}" class="val">{p50:.1f}ms '
            f'<tspan class="val-muted">(p95 {p95:.1f}ms)</tspan></text>'
        )

    svg.append(
        f'<text x="28" y="{h-14}" class="val-muted">Corevelos Runtime v0.9.0-corevelos.7 · '
        "Zero warm pool · 100% ok (N=30 lifecycle, N=50 warm)</text>"
    )
    svg.append("</svg>")
    out_path.write_text("\n".join(svg), encoding="utf-8")


def gen_cloud_api_chart(summary: dict, out_path: Path) -> None:
    s5 = summary["suite5_cloud_api_us_east"]
    we = s5["warm_exec_ms"]
    fio = s5["file_io_ms"]
    br = s5["boot_lifecycle_rest"]
    be = s5["boot_lifecycle_envd"]
    bp = s5["boot_python_envd"]
    ag = s5["agent_dev_loop"]

    rows = [
        ("Warm Exec: Shell echo (envd SDK)", we["echo_envd"]["p50_ms"], we["echo_envd"]["p95_ms"]),
        ("Warm Exec: Python 3 (envd SDK)", we["python_envd"]["p50_ms"], we["python_envd"]["p95_ms"]),
        ("File Write 4 KiB (REST /files)", fio["write_4k"]["p50_ms"], fio["write_4k"]["p95_ms"]),
        ("VM Create (POST /sandboxes, REST)", br["create_ms"]["p50_ms"], br["create_ms"]["p95_ms"]),
        ("VM Create (POST /sandboxes, envd)", be["create_ms"]["p50_ms"], be["create_ms"]["p95_ms"]),
        ("Warm Exec: Shell echo (REST)", we["echo_rest"]["p50_ms"], we["echo_rest"]["p95_ms"]),
        ("Warm Exec: Python 3 (REST)", we["python_rest"]["p50_ms"], we["python_rest"]["p95_ms"]),
        ("Live Full-VM Pause (2 GiB Guest)", ag["pause_ms"]["p50_ms"], ag["pause_ms"]["p95_ms"]),
        ("FS-Only Snapshot Create (2 GiB)", ag["snapshot_fs_only_ms"]["p50_ms"], ag["snapshot_fs_only_ms"]["p95_ms"]),
        ("Time-to-First-Cmd Shell (envd SDK)", be["cold_ttfc_shell_envd_ms"]["p50_ms"], be["cold_ttfc_shell_envd_ms"]["p95_ms"]),
        ("Time-to-First-Cmd Shell (REST)", br["cold_ttfc_shell_rest_ms"]["p50_ms"], br["cold_ttfc_shell_rest_ms"]["p95_ms"]),
        ("Clean Teardown (DELETE /sandboxes)", be["kill_ms"]["p50_ms"], be["kill_ms"]["p95_ms"]),
        ("Time-to-First-Cmd Python 3 (envd)", bp["cold_ttfc_python_envd_ms"]["p50_ms"], bp["cold_ttfc_python_envd_ms"]["p95_ms"]),
    ]

    w = 920
    row_h = 36
    top = 92
    bottom = 54
    h = top + len(rows) * row_h + bottom
    label_x = 28
    bar_x = 278
    bar_max_w = 435
    max_val = max(max(r[1], r[2]) for r in rows) * 1.12

    svg = svg_header(
        w,
        h,
        "Corevelos Public Cloud API Latency (US-East)",
        "External US-East client -> https://api.corevelos.com (1 vCPU / 2048 MiB KVM, virgin warm pool) · Lower is faster (ms)",
    )

    svg.append(f'<rect x="{w-240}" y="22" width="12" height="12" rx="3" fill="url(#brandGrad)"/>')
    svg.append(f'<text x="{w-222}" y="32" class="axis">p50 (median)</text>')
    svg.append(f'<rect x="{w-130}" y="22" width="12" height="12" rx="3" fill="{SKY}" fill-opacity="0.45"/>')
    svg.append(f'<text x="{w-112}" y="32" class="axis">p95 (tail)</text>')

    for t in (0, 200, 400, 600, 800, 1000):
        if t > max_val + 10:
            continue
        gx = bar_x + (t / max_val) * bar_max_w
        svg.append(f'<line x1="{gx:.1f}" y1="{top-12}" x2="{gx:.1f}" y2="{h-bottom+6}" stroke="{GRID}" stroke-width="1"/>')
        svg.append(f'<text x="{gx:.1f}" y="{h-bottom+22}" text-anchor="middle" class="axis">{t}ms</text>')

    for idx, (label, p50, p95) in enumerate(rows):
        y = top + idx * row_h
        w50 = max(3.0, (p50 / max_val) * bar_max_w)
        w95 = max(3.0, (p95 / max_val) * bar_max_w)
        if idx % 2 == 0:
            svg.append(f'<rect x="16" y="{y-4}" width="{w-32}" height="{row_h-4}" rx="6" fill="{CARD}" fill-opacity="0.55"/>')
        svg.append(f'<text x="{label_x}" y="{y+16}" class="label">{esc(label)}</text>')
        svg.append(f'<rect x="{bar_x}" y="{y+3}" width="{w95:.1f}" height="19" rx="4" fill="{SKY}" fill-opacity="0.30"/>')
        svg.append(f'<rect x="{bar_x}" y="{y+3}" width="{w50:.1f}" height="19" rx="4" fill="url(#brandGrad)"/>')
        val_x = bar_x + max(w50, w95) + 10
        svg.append(
            f'<text x="{val_x:.1f}" y="{y+17}" class="val">{p50:.1f}ms '
            f'<tspan class="val-muted">(p95 {p95:.1f}ms)</tspan></text>'
        )

    svg.append(
        f'<text x="28" y="{h-14}" class="val-muted">Live public HTTPS API (100% success across all series) · '
        "Includes full auth, quotas, &amp; public internet RTT (/health p50 77.1ms; envd /health 39.2ms)</text>"
    )
    svg.append("</svg>")
    out_path.write_text("\n".join(svg), encoding="utf-8")


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    summary_path = root / "results" / "processed" / "summary.json"
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    charts_dir = root / "charts"
    charts_dir.mkdir(parents=True, exist_ok=True)

    gen_cloud_api_chart(summary, charts_dir / "cloud-api-latency.svg")
    gen_lifecycle_chart(summary, charts_dir / "lifecycle-latency.svg")
    print("Generated 2 SVG charts in", charts_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
