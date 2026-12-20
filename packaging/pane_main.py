# SPDX-License-Identifier: GPL-3.0-only
import multiprocessing
import sys

if __name__ == "__main__":
    # PyInstaller must dispatch spawned workers before loading the desktop app.
    multiprocessing.freeze_support()
    if sys.argv[1:] == ["--check-runtime"]:
        from handset.runtime_check import check_runtime

        process = multiprocessing.get_context("spawn").Process(target=check_runtime)
        process.start()
        process.join(30)
        if process.is_alive():
            process.terminate()
            process.join()
            sys.exit(1)
        sys.exit(process.exitcode)
    else:
        from handset.app import main

        main()
