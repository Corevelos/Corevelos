#!/usr/bin/env python3
"""Validate that a CycloneDX JSON SBOM satisfies NTIA minimum elements.

Checks (failures exit 1):
1. bomFormat == CycloneDX and specVersion present
2. metadata.timestamp valid ISO-8601
3. Author of SBOM data (metadata.authors or metadata.tools)
4. metadata.supplier and metadata.component name/version/bom-ref
5. Every component has: supplier name, name, version, unique id (purl/cpe), bom-ref
6. Dependency relationships exist: every component bom-ref + root has a dependencies entry,
   and all dependsOn references resolve.
"""
from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: check-sbom-ntia.py SBOM.cdx.json", file=sys.stderr)
        return 2
    path = Path(sys.argv[1])
    if not path.is_file():
        print(f"check-sbom-ntia: file not found: {path}", file=sys.stderr)
        return 2
    data = json.loads(path.read_text(encoding="utf-8"))
    errors: list[str] = []

    if data.get("bomFormat") != "CycloneDX":
        errors.append("bomFormat must be CycloneDX")
    if not data.get("specVersion"):
        errors.append("specVersion missing")

    meta = data.get("metadata") or {}
    ts = meta.get("timestamp")
    if not ts:
        errors.append("metadata.timestamp missing")
    else:
        try:
            datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        except ValueError:
            errors.append(f"metadata.timestamp not ISO-8601: {ts}")

    tools = meta.get("tools")
    authors = meta.get("authors")
    if not tools and not authors:
        errors.append("author of SBOM data missing (metadata.tools and metadata.authors empty)")

    meta_supplier = (meta.get("supplier") or {}).get("name")
    if not meta_supplier:
        errors.append("metadata.supplier.name missing")

    root = meta.get("component") or {}
    root_ref = root.get("bom-ref") or root.get("bomRef")
    if not root.get("name"):
        errors.append("metadata.component.name missing")
    if not root.get("version"):
        errors.append("metadata.component.version missing")
    if not root_ref:
        errors.append("metadata.component bom-ref missing")

    components = data.get("components")
    if not isinstance(components, list) or len(components) == 0:
        errors.append("components missing or empty")
        components = []

    refs: set[str] = set()
    if root_ref:
        refs.add(root_ref)
    bad_supplier = bad_name = bad_version = bad_uid = bad_ref = 0
    for i, comp in enumerate(components):
        if not isinstance(comp, dict):
            errors.append(f"component[{i}] is not an object")
            continue
        if not (comp.get("supplier") or {}).get("name"):
            bad_supplier += 1
        if not str(comp.get("name") or "").strip():
            bad_name += 1
        if not str(comp.get("version") or "").strip():
            bad_version += 1
        has_uid = bool(comp.get("purl") or (comp.get("cpe") or comp.get("externalReferences")))
        if not has_uid:
            bad_uid += 1
        bref = comp.get("bom-ref") or comp.get("bomRef")
        if not bref:
            bad_ref += 1
        else:
            refs.add(bref)
    if bad_supplier:
        errors.append(f"{bad_supplier} component(s) missing supplier.name")
    if bad_name:
        errors.append(f"{bad_name} component(s) missing name")
    if bad_version:
        errors.append(f"{bad_version} component(s) missing version")
    if bad_uid:
        errors.append(f"{bad_uid} component(s) missing unique identifier (purl/cpe)")
    if bad_ref:
        errors.append(f"{bad_ref} component(s) missing bom-ref")

    deps = data.get("dependencies")
    if not isinstance(deps, list) or len(deps) == 0:
        errors.append("dependencies missing or empty")
        deps = []
    dep_refs = {d.get("ref") for d in deps if isinstance(d, dict) and d.get("ref")}
    missing_dep = len(refs - dep_refs)
    if missing_dep:
        errors.append(f"{missing_dep} component(s) have no dependency relationship entry")
    dangling = 0
    for d in deps:
        if not isinstance(d, dict):
            continue
        for target in d.get("dependsOn") or []:
            if target not in refs and target not in dep_refs:
                dangling += 1
    if dangling:
        errors.append(f"{dangling} dangling dependsOn reference(s)")

    print(
        f"check-sbom-ntia: {path.name}: components={len(components)}, dependencies={len(deps)}, "
        f"errors={len(errors)}"
    )
    for err in errors[:20]:
        print(f"  FAIL: {err}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
