# SPDX-License-Identifier: GPL-3.0-only
# PyInstaller recipe for Pane.exe. Build with packaging\build.ps1.
import ctypes
import os
import sys
from pathlib import Path

import _ssl
import pefile
from PyInstaller.utils.hooks import collect_all

ROOT = Path(SPECPATH).parent
SHIMS = ROOT / "handset" / "_shims"

# collect_all imports packages in a subprocess; pyimg4 needs the lzss shim.
sys.path.insert(0, str(SHIMS))
os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, [str(SHIMS), os.environ.get("PYTHONPATH")]))

datas = [(str(ROOT / "handset" / "web"), "handset/web")]
_bin_dir = ROOT / "handset" / "bin"
_notice = _bin_dir / "NOTICE.txt"
if _notice.is_file():
    datas.append((str(_notice), "handset/bin"))
# Licence and notice files travel inside the exe (GPLv3 sections 4-6, MIT/BSD/Apache
# notice conditions). build.ps1 collects third-party texts into build\notices first.
for _notice in ("LICENSE", "COPYRIGHT.md", "THIRD_PARTY_LICENSES.md"):
    if (ROOT / _notice).is_file():
        datas.append((str(ROOT / _notice), "licenses"))
_notices_dir = ROOT / "build" / "notices"
if _notices_dir.is_dir():
    datas.append((str(_notices_dir), "licenses/third-party"))
# Resolve OpenSSL from the modules already loaded by this interpreter's _ssl.
# A PATH search can mix same-named DLLs from different OpenSSL installations.
def openssl_binaries():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    get_handle = kernel32.GetModuleHandleW
    get_handle.argtypes = [ctypes.c_wchar_p]
    get_handle.restype = ctypes.c_void_p
    get_path = kernel32.GetModuleFileNameW
    get_path.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint]
    get_path.restype = ctypes.c_uint

    with pefile.PE(_ssl.__file__) as pe:
        names = [entry.dll.decode("ascii") for entry in pe.DIRECTORY_ENTRY_IMPORT]
    paths = {}
    prefixes = {Path(prefix).resolve() for prefix in (sys.prefix, sys.base_prefix)}
    for stem in ("libcrypto-", "libssl-"):
        name, = (name for name in names if name.lower().startswith(stem))
        handle = get_handle(name)
        path_buffer = ctypes.create_unicode_buffer(32768)
        if not handle or not 0 < get_path(handle, path_buffer, len(path_buffer)) < len(path_buffer):
            raise RuntimeError(f"Cannot identify the DLL used by Python's _ssl: {name}")
        path = Path(path_buffer.value).resolve()
        if not any(path.is_relative_to(prefix) for prefix in prefixes):
            raise RuntimeError(f"Python's _ssl loaded {name} outside its installation: {path}")
        paths[name.lower()] = path
    if len({path.parent for path in paths.values()}) != 1:
        raise RuntimeError("Python's _ssl loaded OpenSSL DLLs from different folders")
    return paths


openssl = openssl_binaries()
binaries = [(str(path), ".") for path in openssl.values()]
hiddenimports = [
    "lzfse",
    "lzss",
    "handset.server",
    "handset.screen",
    "handset.wifi",
    "handset.window",
    "handset.airplay",
    "psutil",
]

# pymobiledevice3 imports most services lazily and ships viewer assets,
# certificates and native helpers, so these are bundled whole.
for package in (
    "pymobiledevice3",
    "pmd_pytcp",
    "pytun_pmd3",
    "qh3",
    "pyimg4",
    "ipsw_parser",
    "developer_disk_image",
    "opack2",
    "bpylist2",
    "construct",
    "srptools",
    "ifaddr",
):
    package_datas, package_binaries, package_hidden = collect_all(package)
    datas += package_datas
    binaries += package_binaries
    hiddenimports += package_hidden

a = Analysis(
    [str(ROOT / "packaging" / "pane_main.py")],
    pathex=[str(ROOT), str(SHIMS)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=["tkinter", "matplotlib", "IPython", "pytest"],
    noarchive=False,
)
packaged = {
    dest.lower(): Path(source).resolve()
    for dest, source, _ in a.binaries
    if dest.lower() in openssl
}
if packaged != openssl:
    raise RuntimeError("PyInstaller did not select the OpenSSL DLLs used by Python's _ssl")
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="Pane",
    icon=str(ROOT / "packaging" / "pane.ico"),
    console=False,
    upx=False,
    version=str(ROOT / "packaging" / "version.txt"),
)
