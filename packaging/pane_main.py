# SPDX-License-Identifier: GPL-3.0-only
import sys

if sys.argv[1:] == ["--check-runtime"]:
    import ssl

    from pymobiledevice3 import lockdown

    ssl.create_default_context()
    if not callable(lockdown.create_using_usbmux):
        raise RuntimeError("pymobiledevice3 USB support is unavailable")
else:
    from handset.app import main

    main()
