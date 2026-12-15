#!/usr/bin/env python3
"""W0 spike: a headless WebKitGTK 4.1 peer (the engine Tauri uses on Linux), driven over stdin/stdout.

Usage: GDK_BACKEND=broadway BROADWAY_DISPLAY=:N webkitgtk-peer.py <url>
Each stdin line is a JS expression; each stdout line is {"id": n, "value": <json>} or {"id": n, "error": "..."}.
"""
import json
import sys
import threading

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2  # noqa: E402

window = Gtk.Window()
view = WebKit2.WebView()
window.add(view)
window.set_default_size(900, 700)
window.show_all()
view.load_uri(sys.argv[1])
counter = 0


def reply(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def run(line):
    global counter
    counter += 1
    ident = counter
    script = f"JSON.stringify(({line.strip()}) ?? null)"

    def done(webview, result, _data):
        try:
            value = webview.evaluate_javascript_finish(result)
            reply({"id": ident, "value": json.loads(value.to_string())})
        except Exception as error:  # noqa: BLE001 - report every failure to the driver
            reply({"id": ident, "error": str(error)})

    view.evaluate_javascript(script, -1, None, None, None, done, None)
    return False


def read_stdin():
    # A thread, because Python's buffered stdin hides queued lines from a GLib fd watch.
    for line in sys.stdin:
        if line.strip():
            GLib.idle_add(run, line)
    GLib.idle_add(Gtk.main_quit)


threading.Thread(target=read_stdin, daemon=True).start()
reply({"id": 0, "value": "ready"})
Gtk.main()
