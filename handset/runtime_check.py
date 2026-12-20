# SPDX-License-Identifier: GPL-3.0-only
"""Headless smoke check for the Windows bundle, run inside a spawned worker."""


def check_runtime() -> None:
    import http.client
    import ssl
    import threading

    from pymobiledevice3 import lockdown

    from handset.server import HOST, Handler, SingleServer
    from handset.stream import PaneStreamServer

    ssl.create_default_context()
    if not callable(lockdown.create_using_usbmux) or not callable(PaneStreamServer.serve):
        raise RuntimeError("The USB or mirror runtime is unavailable")

    # Avoid the user's running instance and any phone or browser interaction.
    with SingleServer((HOST, 0), Handler) as server:
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        conn = http.client.HTTPConnection(*server.server_address, timeout=5)
        try:
            conn.request("GET", "/api/screen")
            if conn.getresponse().status != 401:
                raise RuntimeError("Unexpected response from Pane's loopback listener")
        finally:
            conn.close()
