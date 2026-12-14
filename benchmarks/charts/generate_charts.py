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
AMBER = "#f59e0b"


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
        f'<text x="28" y="{h-14}" class="val-muted">Measured live on Corevelos Runtime v0.9.0-corevelos.7 · '
        "AMD EPYC 9V45 Turin · 100% success rate (N=30 lifecycle, N=50 warm exec) · Includes 14ms cross-cloud WireGuard RTT</text>"
    )
    svg.append("</svg>")
    out_path.write_text("\n".join(svg), encoding="utf-8")


def gen_concurrency_chart(summary: dict, out_path: Path) -> None:
    tiers = summary["suite2_burst_100pct"]["tiers"]
    w, h = 880, 410
    svg = svg_header(
        w,
        h,
        "Parallel Burst Boot Concurrency Scaling (100% Success Rate)",
        "4 vCPU AMD EPYC 9V45 Turin · Hardware-isolated KVM MicroVMs (0.5 vCPU / 512 MiB, XFS Reflink) · 255/255 succeeded",
    )

    # Left panel: Peak & Avg Throughput (VMs/s)
    lx, ly, lw, lh = 58, 105, 360, 225
    svg.append(f'<rect x="{lx-26}" y="{ly-24}" width="{lw+48}" height="{lh+74}" rx="10" fill="{CARD}" stroke="{BORDER}"/>')
    svg.append(f'<text x="{lx-10}" y="{ly-5}" class="label">Boot Throughput (KVM MicroVMs / sec · Higher is better)</text>')

    max_tput = max(t["peak_throughput_vms_per_sec"] for t in tiers) * 1.2
    for v in (0, 5, 10, 15, 20, 25):
        if v > max_tput:
            continue
        gy = ly + lh - (v / max_tput) * lh
        svg.append(f'<line x1="{lx}" y1="{gy:.1f}" x2="{lx+lw}" y2="{gy:.1f}" stroke="{GRID}"/>')
        svg.append(f'<text x="{lx-8}" y="{gy+4:.1f}" text-anchor="end" class="axis">{v}</text>')

    slot_w = lw / len(tiers)
    for i, t in enumerate(tiers):
        cx = lx + i * slot_w + slot_w * 0.16
        bw = slot_w * 0.68
        bh_peak = (t["peak_throughput_vms_per_sec"] / max_tput) * lh
        bh_avg = (t["avg_throughput_vms_per_sec"] / max_tput) * lh
        svg.append(
            f'<rect x="{cx:.1f}" y="{ly + lh - bh_peak:.1f}" width="{bw:.1f}" height="{bh_peak:.1f}" rx="5" fill="{SKY}" fill-opacity="0.30"/>'
        )
        svg.append(
            f'<rect x="{cx:.1f}" y="{ly + lh - bh_avg:.1f}" width="{bw:.1f}" height="{bh_avg:.1f}" rx="5" fill="url(#brandGrad)"/>'
        )
        svg.append(
            f'<text x="{cx + bw/2:.1f}" y="{ly + lh - bh_peak - 6:.1f}" text-anchor="middle" class="val">{t["peak_throughput_vms_per_sec"]:.1f}</text>'
        )
        svg.append(f'<text x="{cx + bw/2:.1f}" y="{ly + lh + 18}" text-anchor="middle" class="axis">c={t["concurrency"]}</text>')
    svg.append(f'<text x="{lx + lw/2:.1f}" y="{ly + lh + 38}" text-anchor="middle" class="val-muted">Solid = 3-round avg · Top cap = peak round (VMs/s)</text>')

    # Right panel: Amortized Wall Time per VM (ms/VM)
    rx, ry, rw, rh = 492, 105, 360, 225
    svg.append(f'<rect x="{rx-26}" y="{ry-24}" width="{rw+48}" height="{rh+74}" rx="10" fill="{CARD}" stroke="{BORDER}"/>')
    svg.append(f'<text x="{rx-10}" y="{ry-5}" class="label">Amortized Wall Time per VM (ms / VM · Lower is better)</text>')

    max_am = max(t["avg_amortized_ms_per_vm"] for t in tiers) * 1.2
    for v in (0, 40, 80, 120, 160):
        if v > max_am:
            continue
        gy = ry + rh - (v / max_am) * rh
        svg.append(f'<line x1="{rx}" y1="{gy:.1f}" x2="{rx+rw}" y2="{gy:.1f}" stroke="{GRID}"/>')
        svg.append(f'<text x="{rx-8}" y="{gy+4:.1f}" text-anchor="end" class="axis">{v}</text>')

    for i, t in enumerate(tiers):
        cx = rx + i * slot_w + slot_w * 0.16
        bw = slot_w * 0.68
        val = t["avg_amortized_ms_per_vm"]
        bh = (val / max_am) * rh
        fill = "url(#brandGrad)" if val <= 55 else "url(#skyGrad)"
        svg.append(f'<rect x="{cx:.1f}" y="{ry + rh - bh:.1f}" width="{bw:.1f}" height="{bh:.1f}" rx="5" fill="{fill}"/>')
        svg.append(f'<text x="{cx + bw/2:.1f}" y="{ry + rh - bh - 6:.1f}" text-anchor="middle" class="val">{val:.1f}ms</text>')
        svg.append(f'<text x="{cx + bw/2:.1f}" y="{ry + rh + 18}" text-anchor="middle" class="axis">c={t["concurrency"]}</text>')
    svg.append(f'<text x="{rx + rw/2:.1f}" y="{ry + rh + 38}" text-anchor="middle" class="val-muted">20 VMs booted in 0.95s (47.7ms/VM) · 40 VMs in 2.41s</text>')

    svg.append(
        f'<text x="28" y="{h-14}" class="val-muted">Measured on single 4-vCPU compute node (createConcurrent=16) · '
        "3 rounds per tier · 100% success across all 255 KVM MicroVM launches</text>"
    )
    svg.append("</svg>")
    out_path.write_text("\n".join(svg), encoding="utf-8")


def gen_density_chart(summary: dict, out_path: Path) -> None:
    cps = summary["suite3_density"]["checkpoints"]
    w, h = 880, 400
    svg = svg_header(
        w,
        h,
        "Single-Node KVM MicroVM Density & Memory Overhead (32 GiB Host)",
        "Simultaneous live hardware-isolated KVM Linux MicroVMs (each 512 MiB allocated, dedicated Linux kernel) · /proc/meminfo",
    )

    gx, gy, gw, gh = 78, 95, 750, 225
    svg.append(f'<rect x="{gx-38}" y="{gy-16}" width="{gw+66}" height="{gh+68}" rx="10" fill="{CARD}" stroke="{BORDER}"/>')

    max_vms = max(c["live_vms"] for c in cps)
    max_gb = max(c["delta_mem_mib"] / 1024.0 for c in cps) * 1.22

    # Horizontal grid (GiB delta)
    for gb in (0, 2, 4, 6, 8, 10, 12):
        if gb > max_gb:
            continue
        yy = gy + gh - (gb / max_gb) * gh
        svg.append(f'<line x1="{gx}" y1="{yy:.1f}" x2="{gx+gw}" y2="{yy:.1f}" stroke="{GRID}"/>')
        svg.append(f'<text x="{gx-10}" y="{yy+4:.1f}" text-anchor="end" class="axis">{gb} GiB</text>')

    pts = []
    for c in cps:
        x = gx + (c["live_vms"] / max_vms) * gw
        y = gy + gh - ((c["delta_mem_mib"] / 1024.0) / max_gb) * gh
        pts.append((x, y, c))

    poly_pts = " ".join(f"{x:.1f},{y:.1f}" for x, y, _ in pts)
    area_pts = f"{gx:.1f},{gy+gh:.1f} " + poly_pts + f" {pts[-1][0]:.1f},{gy+gh:.1f}"
    svg.append(f'<polygon points="{area_pts}" fill="url(#areaGrad)"/>')
    svg.append(f'<polyline points="{poly_pts}" fill="none" stroke="{BRAND}" stroke-width="3" stroke-linejoin="round"/>')

    for x, y, c in pts:
        svg.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="5" fill="{BG}" stroke="{BRAND}" stroke-width="2.5"/>')
        svg.append(f'<text x="{x:.1f}" y="{gy+gh+18}" text-anchor="middle" class="axis">{c["live_vms"]} VMs</text>')
        if c["live_vms"] > 0:
            gb_val = c["delta_mem_mib"] / 1024.0
            dy = -12 if c["live_vms"] < 150 else -12
            svg.append(
                f'<text x="{x:.1f}" y="{y+dy:.1f}" text-anchor="middle" class="val">{gb_val:.2f} GiB</text>'
            )
            svg.append(
                f'<text x="{x:.1f}" y="{y+dy-14:.1f}" text-anchor="middle" class="badge">{c["per_vm_overhead_mib"]:.1f} MiB/VM</text>'
            )

    svg.append(
        f'<text x="28" y="{h-14}" class="val-muted">150 simultaneous hardware-isolated KVM Linux MicroVMs on one 4-vCPU / 32 GiB host '
        "(37.5 VMs/vCPU) · 29.0–38.0 MiB/VM through 125 VMs · 19.6 GiB host RAM still free at 150 VMs</text>"
    )
    svg.append("</svg>")
    out_path.write_text("\n".join(svg), encoding="utf-8")


def gen_guest_vs_host_chart(summary: dict, out_path: Path) -> None:
    s4 = summary["suite4_guest_vs_host"]
    host = s4["host"]["metrics"]
    guest = s4["guest"]["metrics"]

    items = [
        ("CPU SHA-256 Compute", "cpu_sha256", "MB/s"),
        ("CPU Zlib Compression (L1)", "cpu_zlib_l1", "MB/s"),
        ("Memory Copy Bandwidth (256 MiB)", "memory_copy", "GB/s"),
        ("Syscall Throughput (100k stat)", "syscall_stat", "ops/s"),
        ("Small-File Workspace I/O (2k files)", "small_files_fs", "files/s"),
        ("Process Spawn (400 fork+exec)", "process_spawn", "procs/s"),
    ]

    w = 880
    row_h = 48
    top = 92
    bottom = 58
    h = top + len(items) * row_h + bottom
    bar_x = 275
    bar_max_w = 430
    scale_pct = 200.0  # 100% baseline line in middle

    svg = svg_header(
        w,
        h,
        "Hardware-Isolated KVM MicroVM vs. Bare Linux Host (Same EPYC 9V45 Node)",
        "Guest runs dedicated Linux 6.6 kernel via KVM (zero syscall-interception penalty) · Normalized to Host = 100%",
    )

    # 100% reference line
    x100 = bar_x + (100.0 / scale_pct) * bar_max_w
    for pct in (0, 50, 100, 150, 200):
        gx = bar_x + (pct / scale_pct) * bar_max_w
        stroke = AMBER if pct == 100 else GRID
        dash = ' stroke-dasharray="4,4"' if pct == 100 else ""
        svg.append(f'<line x1="{gx:.1f}" y1="{top-10}" x2="{gx:.1f}" y2="{h-bottom+6}" stroke="{stroke}" stroke-width="1.2"{dash}/>')
        label = "100% (Host)" if pct == 100 else f"{pct}%"
        cls = "badge" if pct == 100 else "axis"
        svg.append(f'<text x="{gx:.1f}" y="{h-bottom+22}" text-anchor="middle" class="{cls}">{label}</text>')

    def fmt_val(v: float, unit: str) -> str:
        if unit == "ops/s":
            return f"{v/1_000_000:.2f}M ops/s"
        if unit == "files/s":
            return f"{v:,.0f} /s"
        if unit == "procs/s":
            return f"{v:,.0f} /s"
        return f"{v:,.1f} {unit}"

    for idx, (label, key, unit) in enumerate(items):
        y = top + idx * row_h
        hv = float(host[key]["median"])
        gv = float(guest[key]["median"])
        pct = (gv / hv) * 100.0 if hv > 0 else 0.0
        clamped = min(pct, scale_pct)
        bw = max(4.0, (clamped / scale_pct) * bar_max_w)
        if idx % 2 == 0:
            svg.append(f'<rect x="16" y="{y-4}" width="{w-32}" height="{row_h-6}" rx="6" fill="{CARD}" fill-opacity="0.55"/>')
        svg.append(f'<text x="28" y="{y+16}" class="label">{esc(label)}</text>')
        svg.append(
            f'<text x="28" y="{y+32}" class="val-muted">Host: {esc(fmt_val(hv, unit))} · Guest: {esc(fmt_val(gv, unit))}</text>'
        )
        fill = "url(#brandGrad)" if pct >= 90 else "url(#skyGrad)"
        svg.append(f'<rect x="{bar_x}" y="{y+8}" width="{bw:.1f}" height="22" rx="4" fill="{fill}"/>')
        svg.append(f'<text x="{bar_x + bw + 10:.1f}" y="{y+23}" class="val">{pct:.1f}% of host</text>')

    svg.append(
        f'<text x="28" y="{h-14}" class="val-muted">Host kernel: {esc(s4["host"]["isolation"]["kernel_release"])} · '
        f'Guest kernel: {esc(s4["guest"]["isolation"]["kernel_release"])} (dedicated KVM kernel) · '
        "Streamlined guest kernel avoids host paravirt overhead on syscalls &amp; THP copy</text>"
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

    w = 880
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
        "Corevelos Public Cloud API Latency (https://api.corevelos.com · US-East)",
        "External client (Azure eastus2) -> corevelos-base (1 vCPU / 2048 MiB KVM, NVMe XFS + virgin single-tenant warm pool) · Lower is faster (ms)",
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
    gen_concurrency_chart(summary, charts_dir / "concurrency-scaling.svg")
    gen_density_chart(summary, charts_dir / "memory-density.svg")
    gen_guest_vs_host_chart(summary, charts_dir / "guest-vs-host-overhead.svg")
    print("Generated 5 SVG charts in", charts_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
