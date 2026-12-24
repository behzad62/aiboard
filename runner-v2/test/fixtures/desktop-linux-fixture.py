"""GTK app and lock-state service for desktop-linux-live.sh's private X server."""

import os
import gi

gi.require_version("Gtk", "3.0")
from gi.repository import Gio, GLib, Gtk

INSERTION = "ASCII é 🙂"
MULTILINE = "line one\nline two\t{braces} 🙂"

bus = Gio.bus_get_sync(Gio.BusType.SESSION)
xml = """<node><interface name="org.cinnamon.ScreenSaver">
  <method name="GetActive"><arg type="b" direction="out"/></method>
</interface></node>"""
locker = Gio.DBusNodeInfo.new_for_xml(xml)
runtime = os.environ["XDG_RUNTIME_DIR"]


def lock_status(_connection, _sender, _path, _interface, _method, _arguments, invocation):
    invocation.return_value(GLib.Variant("(b)", (os.path.exists(os.path.join(runtime, "locked")),)))


bus.register_object("/org/cinnamon/ScreenSaver", locker.interfaces[0], lock_status)
Gio.bus_own_name_on_connection(bus, "org.cinnamon.ScreenSaver", Gio.BusNameOwnerFlags.NONE, None, None)

window = Gtk.Window(title="AIBoard Linux desktop fixture")
window.set_default_size(450, 300)
window.move(80, 90)
layout = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
button = Gtk.Button(label="Fixture button")
label = Gtk.Label(label="Awaiting input")
entry = Gtk.Entry()
editor = Gtk.TextView()
button.connect("clicked", lambda _: button.set_label("Fixture clicked"))


def activate(control):
    if control.get_text() == INSERTION:
        label.set_text("Submission verified")


def change(buffer):
    if buffer.get_text(*buffer.get_bounds(), True) == MULTILINE:
        label.set_text("Multiline insertion verified")


entry.connect("activate", activate)
editor.get_buffer().connect("changed", change)
layout.pack_start(button, False, False, 0)
layout.pack_start(label, False, False, 0)
layout.pack_start(entry, False, False, 0)
layout.pack_start(editor, True, True, 0)
window.add(layout)
window.connect("destroy", Gtk.main_quit)
window.show_all()
entry.grab_focus()
Gtk.main()
