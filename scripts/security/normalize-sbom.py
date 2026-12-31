#!/usr/bin/env python3
"""Normalize a Trivy CycloneDX SBOM to meet NTIA minimum elements.

NTIA minimum elements covered:
- Supplier name (metadata supplier + each component supplier; NOASSERTION if unknown)
- Component name
- Component version (NOASSERTION if unknown for synthetic lockfile components)
- Other unique identifiers (purl; synthesized generic purl if missing)
- Dependency relationships (every component has a dependencies entry)
- Author of SBOM data (metadata.authors + metadata.tools)
- Timestamp (metadata.timestamp)

Usage:
  normalize-sbom.py INPUT.cdx.json OUTPUT.cdx.json --repo Corevelos/Corevelos-private --version "$GITHUB_SHA"
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

NOASSERTION = "NOASSERTION"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--repo", required=True)
    ap.add_argument("--version", default=NOASSERTION)
    ap.add_argument("--supplier", default="Corevelos")
    ap.add_argument("--component-name", default=None)
    args = ap.parse_args()

    data = json.loads(Path(args.input).read_text(encoding="utf-8"))
    if data.get("bomFormat") != "CycloneDX":
        print("normalize-sbom: input is not CycloneDX", file=sys.stderr)
        return 2

    meta = data.setdefault("metadata", {})
    meta.setdefault("timestamp", datetime.now(timezone.utc).isoformat())
    # Author of SBOM data: keep Trivy tool metadata and add Corevelos as author/entity.
    tools = meta.get("tools")
    if tools is None:
        meta["tools"] = {"components": [{"type": "application", "name": "trivy"}]}
    authors = meta.get("authors")
    if not authors:
        meta["authors"] = [{"name": args.supplier}]
    meta["supplier"] = {"name": args.supplier}

    component = meta.setdefault("component", {})
    root_ref = component.get("bom-ref") or component.get("bomRef") or "root-component"
    component["bom-ref"] = root_ref
    component.pop("bomRef", None)
    component["type"] = "application"
    component["name"] = args.component_name or args.repo
    component["version"] = args.version or NOASSERTION
    component["supplier"] = {"name": args.supplier}

    components = data.setdefault("components", [])
    refs: set[str] = {root_ref}
    for idx, comp in enumerate(components):
        if not isinstance(comp, dict):
            continue
        bref = comp.get("bom-ref") or comp.get("bomRef") or f"component-{idx}"
        comp["bom-ref"] = bref
        comp.pop("bomRef", None)
        refs.add(bref)
        name = str(comp.get("name") or "unknown")
        comp["name"] = name
        version = comp.get("version")
        if version is None or str(version).strip() == "":
            version = NOASSERTION
            comp["version"] = version
        if not comp.get("purl"):
            # Synthetic unique identifier for lockfile/application aggregate entries.
            comp["purl"] = f"pkg:generic/{quote(name, safe='')}@{quote(str(version), safe='')}"
        if not comp.get("supplier"):
            comp["supplier"] = {"name": NOASSERTION}

    deps = data.get("dependencies")
    if not isinstance(deps, list):
        deps = []
    existing = {d.get("ref") for d in deps if isinstance(d, dict)}
    # Every component (and the root) must have at least one dependency relationship entry.
    for ref in sorted(refs - existing):
        deps.append({"ref": ref, "dependsOn": []})
    # Drop dangling dependsOn refs so every relationship is well formed.
    valid_refs = refs | {d.get("ref") for d in deps if isinstance(d, dict) and d.get("ref")}
    for d in deps:
        if isinstance(d, dict) and isinstance(d.get("dependsOn"), list):
            d["dependsOn"] = [r for r in d["dependsOn"] if r in valid_refs]
    data["dependencies"] = deps

    Path(args.output).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(
        f"normalize-sbom: wrote {args.output} ({len(components)} components, {len(deps)} dependency entries)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
