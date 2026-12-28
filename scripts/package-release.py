"""Build/verify a source ZIP from an explicit allowlist, including uncommitted sources."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "release"
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
if not re.fullmatch(r"\d+\.\d+\.\d+", VERSION):
    raise SystemExit("Expected a numeric version.")
NAME = "Trajectory-Desk-" + VERSION
INSTALLER = OUT / (NAME + "-x64-setup.exe")
ARCHIVE = OUT / (NAME + "-source.zip")
SUMS = OUT / "SHA256SUMS.txt"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inputs():
    entries = (ROOT / "scripts/release-files.txt").read_text(encoding="utf-8").splitlines()
    if len(entries) != len(set(name.casefold() for name in entries)):
        raise SystemExit("Source manifest contains duplicate paths.")
    if not {"LICENSE", "README.md", "CHANGELOG.md", "scripts/release-files.txt"}.issubset(entries):
        raise SystemExit("Source manifest is incomplete.")
    files = {}
    for name in entries:
        rel = PurePosixPath(name)
        if (not name or str(rel) != name or rel.is_absolute() or ".." in rel.parts or
                set(rel.parts) & {"release", "gen", "target", "dist", "node_modules", ".git"} or
                not re.fullmatch(r"[A-Za-z0-9._/-]+", name) or rel.name.startswith(".env") or
                rel.suffix in {".pem", ".pfx", ".sqlite3", ".tjd", ".key", ".exe"}):
            raise SystemExit(f"Rejected path {name!r}.")
        path = ROOT / rel
        if not path.is_file() or path.resolve() != path:
            raise SystemExit(f"Missing file or link in manifest: {name}")
        files[name] = path
    return files


def check_build(files):
    receipt = json.loads((OUT / "build-receipt.json").read_text(encoding="utf-8"))
    with INSTALLER.open("rb") as exe:
        if exe.read(2) != b"MZ":
            raise SystemExit("Invalid Windows installer.")
    if receipt["version"] != VERSION or receipt["sha256"] != digest(INSTALLER):
        raise SystemExit("Installer hash or version changed since the build.")
    built = {k: digest(path) for k, path in files.items()
             if k.startswith(("src-tauri/", "web/")) or k in
             ("package.json", "package-lock.json", "scripts/build-frontend.mjs")}
    if receipt["inputs"] != built:
        raise SystemExit("Build inputs changed. Run npm run build and test again.")


def verify_zip(path, files):
    with zipfile.ZipFile(path) as archive:
        expected = [NAME + "/" + name for name in files]
        if archive.namelist() != expected:
            raise SystemExit("Unexpected files in source ZIP.")
        for member, source in zip(expected, files.values()):
            if archive.read(member) != source.read_bytes():
                raise SystemExit(f"Source ZIP differs from {source}")


def checksums():
    return "".join(f"{digest(path)}  {path.name}\n" for path in (INSTALLER, ARCHIVE)).encode("ascii")


def test_installer():
    # Only extract. Do not run a user-profile installer during desktop tests.
    sevenzip = shutil.which("7z") or Path(os.environ["ProgramFiles"]) / "7-Zip/7z.exe"
    with tempfile.TemporaryDirectory(prefix="TjD-verified-") as scratch:
        binary = "harness-trajectory-viewer.exe"
        icon = "Trajectory-Desk-Tj-Porcelain.ico"
        subprocess.run([sevenzip, "x", "-y", "-o" + scratch, INSTALLER, binary, icon], check=True)
        exe = Path(scratch) / binary
        app = (ROOT / "src-tauri/target/release" / binary).read_bytes()
        if (exe.read_bytes() != app and
                (app.count(b"BUNDLE_TYPE_VAR_UNK") != 1 or
                 app.replace(b"BUNDLE_TYPE_VAR_UNK", b"BUNDLE_TYPE_VAR_NSS", 1) != exe.read_bytes())):
            raise SystemExit("Unexpected executable in the NSIS package.")
        if digest(Path(scratch) / icon) != digest(ROOT / "src-tauri/icons/icon.ico"):
            raise SystemExit("Incorrect desktop icon in the NSIS package.")
        print(f"Packaged executable SHA-256: {digest(exe)}", flush=True)
        env = {**os.environ, "TRAJECTORY_APP_EXE": str(exe)}
        env.pop("TRAJECTORY_UPGRADE_INSTALLER", None)
        subprocess.run(["node", "--test", "tests/desktop.test.cjs"], cwd=ROOT, env=env, check=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--test-desktop", action="store_true")
    args = parser.parse_args()
    files = inputs()
    check_build(files)
    if args.test_desktop:
        test_installer()
        check_build(files)
        return
    if not args.verify:
        with tempfile.TemporaryDirectory(dir=OUT) as scratch:
            tmp = Path(scratch) / ARCHIVE.name
            with zipfile.ZipFile(tmp, "w") as archive:
                for name, path in files.items():
                    info = zipfile.ZipInfo(NAME + "/" + name, (1980, 1, 1, 0, 0, 0))
                    info.create_system = 3
                    info.external_attr = 0o100644 << 16
                    archive.writestr(info, path.read_bytes(), zipfile.ZIP_DEFLATED, compresslevel=9)
            verify_zip(tmp, files)
            os.replace(tmp, ARCHIVE)
            staged = Path(scratch) / SUMS.name
            staged.write_bytes(checksums())
            os.replace(staged, SUMS)
    verify_zip(ARCHIVE, files)
    if SUMS.read_bytes() != checksums():
        raise SystemExit("SHA256SUMS.txt does not match the release.")
    print(f"Verified {len(files)} files and both SHA-256 checksums.")
    print(SUMS.read_text(encoding="ascii"), end="")


if __name__ == "__main__":
    main()
