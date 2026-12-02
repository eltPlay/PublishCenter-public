#!/usr/bin/env python3
"""Build a self-contained, read-only Hub Worker handoff package without secrets."""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
import zipfile

HUB_ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_ROOT = HUB_ROOT.parents[1]
DEPLOY_ROOT = HUB_ROOT / "deploy" / "windows"
DEPLOY_FILES = [
    "Install-Worker.ps1",
    "WorkerDeployment.Common.ps1",
    "Start-Worker.ps1",
    "Test-WorkerDeployment.ps1",
    "Uninstall-Worker.ps1",
]


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description="Package the Hub read-only content Worker for manual handoff")
    parser.add_argument("--hub-runtime-root", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    execution_package_path = HUB_ROOT / "worker" / "execution-package.json"
    execution_package = json.loads(execution_package_path.read_text(encoding="utf-8"))
    if execution_package.get("external_side_effects") is not False:
        raise ValueError("Refusing to package a Worker with external side effects")
    if execution_package.get("capabilities") != ["content.validate"]:
        raise ValueError("This package lane must contain only content.validate")

    files: dict[str, Path] = {}
    dist = HUB_ROOT / "worker" / "dist"
    for name in ["cli.js", "agent.js", "content-gates.js", "execution-package.js", "http.js"]:
        path = dist / name
        if not path.is_file():
            raise FileNotFoundError(f"Worker build is incomplete: {path}")
    # 1.1.0 起同包附带 shunqi 只读 lane（login.check 探测，不提交不存草稿）；
    # 1.2.0 增 fill_only（填表不提交不存草稿）与 publish（单链试切，须人工确认短语）两 lane；
    # content.validate 执行包门禁保持独立不变，shunqi lane 不走执行包回报。
    for name in ["legacy-shunqi.js", "legacy-shunqi-runner.js", "legacy-driver-contract.js"]:
        if not (dist / name).is_file():
            raise FileNotFoundError(f"Shunqi read-only lane build is incomplete: {dist / name}")
    for path in sorted(dist.rglob("*")):
        if path.is_file():
            files[f"payload/worker/dist/{path.relative_to(dist).as_posix()}"] = path
    files["payload/worker/execution-package.json"] = execution_package_path
    files["payload/worker/package.json"] = HUB_ROOT / "worker" / "package.json"
    files["payload/node/node.exe"] = WORKSPACE_ROOT / "runtime" / "node" / "node.exe"
    files["payload/tls/hub-ca.crt"] = args.hub_runtime_root / "tls" / "hub-ca.crt"
    for name in DEPLOY_FILES:
        files[f"deploy/windows/{name}"] = DEPLOY_ROOT / name
    for archive_name, path in files.items():
        if not path.is_file():
            raise FileNotFoundError(f"{archive_name}: {path}")
        lowered = archive_name.lower()
        if any(part in lowered for part in ["secrets/", "worker.json", "cookie", "credential", "private.key"]):
            raise ValueError(f"Sensitive path is forbidden in the handoff: {archive_name}")

    manifest = {
        "schema_version": 1,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "package_id": execution_package["package_id"],
        "package_version": execution_package["package_version"],
        "capabilities": execution_package["capabilities"],
        "worker_lanes": ["synthetic.echo", "content.validate", "legacy.shunqi.dry_run", "legacy.shunqi.fill_only", "legacy.shunqi.publish"],
        "external_side_effects": False,
        "files": [
            {"path": archive_name, "bytes": path.stat().st_size, "sha256": sha256(path)}
            for archive_name, path in sorted(files.items())
        ],
        "excluded": ["Worker state", "enrollment/session tokens", "cookies", "platform passwords", "private keys", "customer content"],
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for archive_name, path in sorted(files.items()):
            archive.write(path, archive_name)
        archive.writestr("package-manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
    temporary.replace(output)
    with zipfile.ZipFile(output) as archive:
        bad = archive.testzip()
        if bad:
            raise ValueError(f"ZIP CRC verification failed: {bad}")
        archived_manifest = json.loads(archive.read("package-manifest.json").decode("utf-8"))
        if len(archived_manifest["files"]) != len(files):
            raise ValueError("Package manifest count mismatch")
    print(json.dumps({
        "ok": True,
        "output": str(output),
        "bytes": output.stat().st_size,
        "sha256": sha256(output),
        "files": len(files) + 1,
        "package_id": execution_package["package_id"],
        "package_version": execution_package["package_version"],
        "capabilities": execution_package["capabilities"],
        "worker_lanes": ["synthetic.echo", "content.validate", "legacy.shunqi.dry_run", "legacy.shunqi.fill_only", "legacy.shunqi.publish"],
        "secrets_included": False,
        "distributed": False,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
