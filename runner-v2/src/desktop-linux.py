"""Owned X11 desktop helper. Only the Runner can supply the request and effect permits."""

import base64
from contextlib import contextmanager
import hashlib
import json
import os
import select
import sys
import time

import cairo
import gi
from Xlib import X, XK, Xatom, display, error
from Xlib.ext import res, xfixes
from Xlib.protocol import event

gi.require_foreign("cairo")
gi.require_version("Atspi", "2.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Atspi, Gdk, GdkPixbuf, Gio, GLib

MAX_PIXELS = 40_000_000
MAX_CLIPBOARD_BYTES = 65_536
SCAN_LIMIT = 600


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal("desktop_" + code)


def permit():
    print("AIBOARD_EFFECT", flush=True)
    require(sys.stdin.readline(16) == "ALLOW\n", "authorization_withdrawn")


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=True).encode()).hexdigest()


def bounds(x, y, width, height):
    return dict(x=x, y=y, width=width, height=height)


def contains(rect, x, y):
    return rect["x"] <= x < rect["x"] + rect["width"] and rect["y"] <= y < rect["y"] + rect["height"]


def bounded_text(value, limit=512):
    return str(value or "")[:limit]


class Desktop:
    # Supported lockers provide an affirmative session state. An unknown/unreachable locker fails closed.
    LOCKERS = (
        ("org.cinnamon.ScreenSaver", "/org/cinnamon/ScreenSaver"),
        ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver"),
        ("org.freedesktop.ScreenSaver", "/ScreenSaver"),
        ("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver"),
        ("org.xfce.ScreenSaver", "/org/xfce/ScreenSaver"),
        ("org.mate.ScreenSaver", "/org/mate/ScreenSaver"),
    )

    def __init__(self):
        self.x = display.Display()
        self.root = self.x.screen().root
        require(all(self.x.has_extension(ext) for ext in ("XTEST", "X-Resource", "XFIXES")), "unavailable")
        version = self.x.res_query_version()
        require((version.server_major, version.server_minor) >= (1, 2), "unavailable")
        self.x.xfixes_query_version()
        Gdk.init_check([])
        self.gdk = Gdk.Display.get_default()
        require(self.gdk is not None, "unavailable")
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        self.locker = None
        for name, path in self.LOCKERS:
            try:
                # Cinnamon starts its locker on the first request. All later checks pin its unique bus owner.
                self.locked(name, name, path, activate=True)
                owner, = self.bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus",
                    "org.freedesktop.DBus", "GetNameOwner", GLib.Variant("(s)", (name,)),
                    GLib.VariantType.new("(s)"), Gio.DBusCallFlags.NO_AUTO_START, 450, None).unpack()
                self.locked(owner, name, path)
                self.locker = (owner, name, path)
                break
            except GLib.Error:
                continue
        require(self.locker is not None, "unavailable")
        Atspi.set_timeout(500, 500)
        require(Atspi.init() in (0, 1) and Atspi.get_desktop(0) is not None, "unavailable")

    def locked(self, owner, name, path, activate=False):
        flags = Gio.DBusCallFlags.NONE if activate else Gio.DBusCallFlags.NO_AUTO_START
        active, = self.bus.call_sync(owner, path, name, "GetActive", None, GLib.VariantType.new("(b)"),
            flags, 450, None).unpack()
        return active

    def unlocked(self):
        try:
            require(not self.locked(*self.locker), "unavailable")
        except GLib.Error:
            raise Refusal("desktop_unavailable") from None

    def atom(self, name):
        return self.x.intern_atom(name)

    def prop(self, window, name, kind=X.AnyPropertyType, limit=1024):
        result = window.get_property(self.atom(name), kind, 0, limit)
        return result.value if result is not None else None

    def clients(self):
        values = self.prop(self.root, "_NET_CLIENT_LIST", Xatom.WINDOW)
        require(values is not None, "unavailable")
        return values

    def active(self):
        value = self.prop(self.root, "_NET_ACTIVE_WINDOW", Xatom.WINDOW, 1)
        return value[0] if value is not None and len(value) == 1 else 0

    def window(self, xid):
        return self.x.create_resource_object("window", xid)

    def title(self, window):
        value = self.prop(window, "_NET_WM_NAME", self.atom("UTF8_STRING"), 256)
        if isinstance(value, bytes):
            return bounded_text(value.decode(errors="replace"))
        value = self.prop(window, "WM_NAME", Xatom.STRING, 256)
        return bounded_text(value.decode("latin1") if isinstance(value, bytes) else "")

    def identity(self, window):
        ids = self.x.res_query_client_ids([{"client": window.id, "mask": res.LocalClientPIDMask}]).ids
        if len(ids) != 1 or len(ids[0].value) != 1 or int(ids[0].value[0]) <= 0:
            return None
        pid = ids[0].value[0]
        try:
            with open(f"/proc/{pid}/stat", encoding="utf-8") as f:
                birth = f.read().rsplit(")", 1)[1].split()[19]
            if os.stat(f"/proc/{pid}").st_uid != os.getuid():
                return None
        except (OSError, IndexError):
            return None
        return dict(windowId=f"x11:{window.id:x}:{birth}", processId=pid)

    def target(self, identity, foreground=False):
        xid = int(identity["windowId"].split(":")[1], 16)
        window = self.window(xid)
        try:
            require(xid in self.clients() and self.identity(window) == identity, "target_stale")
            require(window.get_attributes().map_state == X.IsViewable or not foreground, "focus_lost")
        except error.BadWindow:
            raise Refusal("desktop_target_stale") from None
        if foreground:
            require(self.active() == xid, "focus_lost")
        return window

    def geometry(self, window):
        g = window.get_geometry()
        p = self.root.translate_coords(window, 0, 0)
        return bounds(p.x, p.y, g.width, g.height)

    def top_window_at(self, x, y):
        # Query the actual root child here, including override-redirect overlays and window decorations.
        return self.root.translate_coords(self.root, x, y).child

    def frame(self, window):
        for _ in range(24):
            parent = window.query_tree().parent
            if parent.id == self.root.id:
                return window
            window = parent
        raise Refusal("desktop_target_stale")

    def hit(self, window, x, y):
        require(contains(self.geometry(window), x, y), "input_rejected")
        child = self.top_window_at(x, y)
        for _ in range(24):
            if not child:
                break
            if child.id == window.id:
                return
            child = child.translate_coords(self.root, x, y).child
        raise Refusal("desktop_input_rejected")

    @contextmanager
    def grabbed(self):
        self.x.grab_server()
        try:
            yield
            self.x.sync()
        finally:
            self.x.ungrab_server()
            self.x.flush()

    def dispatch(self, identity, callback):
        permit()
        self.unlocked()
        with self.grabbed():
            window = self.target(identity, foreground=True)
            callback(window)

    def send(self, window, message, data):
        packet = event.ClientMessage(window=window, client_type=self.atom(message), data=(32, data))
        self.root.send_event(packet, event_mask=X.SubstructureNotifyMask | X.SubstructureRedirectMask)
        self.x.flush()

    def activate(self, identity):
        permit()
        self.unlocked()
        with self.grabbed():
            window = self.target(identity)
            self.send(window, "_NET_ACTIVE_WINDOW", [2, X.CurrentTime, 0, 0, 0])
        self.confirm(lambda: self.target(identity).id == self.active(), "focus_lost")

    def confirm(self, predicate, code):
        end = time.monotonic() + 1.2
        while time.monotonic() < end:
            self.unlocked()
            if predicate():
                return
            time.sleep(0.04)
        raise Refusal("desktop_" + code)

    def keys(self, window, key, modifiers):
        mapping = {
            "Enter": "Return", "Backspace": "BackSpace", "Space": "space", "Win": "Super_L",
            "PageUp": "Page_Up", "PageDown": "Page_Down",
            "Apps": "Menu", "PrintScreen": "Print", "CapsLock": "Caps_Lock", "NumLock": "Num_Lock",
            "ScrollLock": "Scroll_Lock", "Multiply": "KP_Multiply", "Add": "KP_Add",
            "Subtract": "KP_Subtract", "Decimal": "KP_Decimal", "Divide": "KP_Divide",
            "Control": "Control_L", "Shift": "Shift_L", "Alt": "Alt_L",
        }
        def keycode(name):
            symbol = "KP_" + name[-1] if name.startswith("Numpad") else mapping.get(name, name)
            return self.x.keysym_to_keycode(XK.string_to_keysym(symbol))
        codes = [keycode(name) for name in (*modifiers, key)]
        require(all(codes) and len(set(codes)) == len(codes), "input_rejected")
        pressed = self.x.query_keymap()
        require(not any(pressed), "input_rejected")
        self.require_keyboard_focus(window)
        for code in codes:
            self.x.xtest_fake_input(X.KeyPress, code)
        for code in reversed(codes):
            self.x.xtest_fake_input(X.KeyRelease, code)

    def require_keyboard_focus(self, window):
        # The active top-level alone does not prove where X11 will route the keyboard.
        focus = self.x.get_input_focus().focus
        for _ in range(24):
            if getattr(focus, "id", None) == window.id:
                return
            require(getattr(focus, "id", None) not in (None, self.root.id), "focus_lost")
            focus = focus.query_tree().parent
        raise Refusal("desktop_focus_lost")

    def move(self, x, y):
        self.x.xtest_fake_input(X.MotionNotify, root=self.root, x=x, y=y)

    def pointer(self, request, window, point):
        operation = request["operation"]
        x, y = point
        self.hit(window, x, y)
        self.move(x, y)
        if operation == "click":
            button = {"left": 1, "middle": 2, "right": 3}[request["button"]]
            count = request["count"]
        elif operation == "scroll":
            steps = request["steps"]
            button = (4 if steps > 0 else 5) if request["axis"] == "vertical" else (7 if steps > 0 else 6)
            count = abs(steps)
        else:
            return
        for _ in range(count):
            self.x.xtest_fake_input(X.ButtonPress, button)
            self.x.xtest_fake_input(X.ButtonRelease, button)

    def drag(self, window, request):
        start, end = request["from"], request["to"]
        points = [(round(start["x"] + (end["x"] - start["x"]) * step / 16),
                   round(start["y"] + (end["y"] - start["y"]) * step / 16)) for step in range(17)]
        for x, y in points:
            self.hit(window, x, y)
        self.move(*points[0])
        self.x.xtest_fake_input(X.ButtonPress, 1)
        for point in points[1:]:
            self.move(*point)
        self.x.xtest_fake_input(X.ButtonRelease, 1)

    def accessible_root(self, window, pid):
        desktop = Atspi.get_desktop(0)
        win = self.geometry(window)
        title = self.title(window)
        matched = []
        for index in range(min(desktop.get_child_count(), 150)):
            try:
                app = desktop.get_child_at_index(index)
                if app is None or app.get_process_id() != pid:
                    continue
                for child in range(min(app.get_child_count(), 100)):
                    node = app.get_child_at_index(child)
                    if node and node.get_name() == title:
                        rect = self.extents(node)
                        center = win["x"] + win["width"] // 2, win["y"] + win["height"] // 2
                        if rect and contains(rect, *center) and rect["width"] >= win["width"] // 2 and rect["height"] >= win["height"] // 2:
                            matched.append(node)
            except GLib.Error:
                continue
        return matched[0] if len(matched) == 1 else None

    @staticmethod
    def extents(node):
        if not node.get_state_set().contains(Atspi.StateType.SHOWING) or "Component" not in node.get_interfaces():
            return None
        rect = node.get_extents(Atspi.CoordType.SCREEN)
        if rect.width <= 0 or rect.height <= 0:
            return None
        return bounds(rect.x, rect.y, rect.width, rect.height)

    def tree(self, window, target, view, max_depth, max_elements, deadline=None):
        head = self.accessible_root(window, target["processId"])
        if head is None:
            return [], [], True
        elements, nodes = [], []
        limited = False
        stack = [(head, None, 0, ())]
        visited = 0
        while stack and len(elements) < max_elements and visited < SCAN_LIMIT:
            if deadline is not None and time.monotonic() >= deadline:
                limited = True
                break
            node, parent, depth, path = stack.pop()
            if node is None:
                continue
            visited += 1
            try:
                states = node.get_state_set()
                has = lambda name: states.contains(getattr(Atspi.StateType, name))
                if has("DEFUNCT"):
                    limited = True
                    continue
                rect = self.extents(node)
                name, role = bounded_text(node.get_name()), bounded_text(node.get_role_name(), 128)
                enabled, focused = has("ENABLED") and has("SENSITIVE"), has("FOCUSED")
                interfaces = node.get_interfaces()
                password = node.get_role() == Atspi.Role.PASSWORD_TEXT
                edit = "EditableText" in interfaces and has("EDITABLE") and not password
                edit_kind = "password" if password else "disabled" if edit and not enabled else "editable" if edit else (
                    "readonly" if "Text" in interfaces else None)
                index = len(elements)
                # Re-resolved against this same window on each element action; no provider object survives a call.
                native = [target, node.path, path, role, name, rect, node.get_id(), node.get_accessible_id()]
                item = dict(index=index, parent=parent, depth=depth, name="" if password else name,
                            controlType=role, nativeRole=role, nativeEditKind=edit_kind, nativeFocused=focused,
                            exactFocus=focused, enabled=enabled, focused=focused, offscreen=rect is None, bounds=rect,
                            elementId=view + ":" + fingerprint(native) if rect and enabled else None,
                            capabilities=dict(editable=edit, focusable=has("FOCUSABLE"), clickable=bool(rect and enabled),
                                invoke="Action" in interfaces, select="Selection" in interfaces or has("SELECTABLE"),
                                scroll=False, scrollIntoView="Component" in interfaces, toggle=has("CHECKABLE"),
                                expandCollapse=has("EXPANDABLE")))
                control = depth == 0 or role not in ("filler", "panel", "redundant object") or bool(name) or has("FOCUSABLE")
                if view == "raw" or control:
                    elements.append(item)
                    nodes.append(node)
                    parent = index
                count = node.get_child_count()
                if count > 0 and depth == max_depth:
                    limited = True
                elif count > 0:
                    take = min(count, SCAN_LIMIT - visited - len(stack))
                    limited |= take < count
                    for child in reversed(range(max(0, take))):
                        if deadline is not None and time.monotonic() >= deadline:
                            limited = True
                            break
                        stack.append((node.get_child_at_index(child), parent, depth + 1, (*path, child)))
            except GLib.Error:
                limited = True
        return elements, nodes, limited or bool(stack)

    def point(self, request, window):
        if "elementId" not in request:
            return request["x"], request["y"]
        element_id = request["elementId"]
        view = element_id.split(":")[0]
        tree, nodes, _ = self.tree(window, request["target"], view, 24, 300)
        matches = [item for item in tree if item["elementId"] == element_id]
        require(len(matches) == 1, "observation_stale")
        item = matches[0]
        if request["operation"] == "click":
            require(item["enabled"], "input_rejected")
        rect = item["bounds"]
        x, y = rect["x"] + rect["width"] // 2, rect["y"] + rect["height"] // 2
        node = nodes[item["index"]]
        hit = node.get_accessible_at_point(x, y, Atspi.CoordType.SCREEN)
        require(hit is not None or node.contains(x, y, Atspi.CoordType.SCREEN), "observation_stale")
        # An overlapping accessible peer must not receive an element-targeted click.
        head = nodes[0]
        for _ in range(24):
            if "Component" not in head.get_interfaces():
                break
            child = head.get_accessible_at_point(x, y, Atspi.CoordType.SCREEN)
            if child is None or child == head:
                break
            if child == node:
                return x, y
            head = child
        require(head == node, "observation_stale")
        return x, y

    def focused_edit(self, window, target):
        items, nodes, _ = self.tree(window, target, "raw", 24, 300)
        matches = [item for item in items if item["focused"] and item["nativeEditKind"] == "editable"
                   and item["enabled"] and item["elementId"]]
        require(len(matches) == 1, "verification_failed")
        item = matches[0]
        return item["elementId"], nodes[item["index"]]

    def paste(self, request):
        target = request["target"]
        if request["focus"]:
            self.activate(target)
        window = self.target(target, foreground=True)
        observed, _ = self.focused_edit(window, target)
        permit()
        self.unlocked()
        current, node = self.focused_edit(self.target(target, foreground=True), target)
        require(current == observed and self.active() == window.id, "focus_lost")
        self.require_keyboard_focus(window)
        # Use the toolkit's editable control directly. This leaves every Linux selection untouched.
        text = request["text"]
        count = node.get_character_count()
        selections = node.get_n_selections()
        require(0 <= count <= 262144 and selections == 0, "verification_failed")
        position = node.get_caret_offset()
        require(0 <= position <= count and (not request["submit"] or count == 0), "verification_failed")
        self.unlocked()
        self.require_keyboard_focus(self.target(target, foreground=True))
        require(node.get_state_set().contains(Atspi.StateType.FOCUSED), "focus_lost")
        require(node.insert_text(position, text, len(text.encode("utf-8"))), "input_rejected")
        if request["submit"]:
            permit()
            self.unlocked()
            after, editor = self.focused_edit(self.target(target, foreground=True), target)
            require(after == observed and editor.get_character_count() == len(text) and
                    Atspi.Text.get_text(editor, 0, len(text)) == text, "verification_failed")
            with self.grabbed():
                self.keys(self.target(target, foreground=True), "Enter", [])
        return dict(dispatched=True, submitted=request["submit"], clipboard="restored")

    def inspect(self, request, window):
        items, _, limited = self.tree(window, request["target"], request["view"], request["maxDepth"], request["maxElements"])
        focus = next((item for item in items if item["focused"]), None)
        info = dict(windowId=request["target"]["windowId"], className="", role=focus["nativeRole"],
                    editKind=focus["nativeEditKind"], bounds=focus["bounds"]) if focus else None
        return dict(view=request["view"], elements=items, truncated=limited, nativeFocus=info)

    def pixels(self, area):
        self.unlocked()
        size = self.root.get_geometry()
        x, y, width, height = (area[key] for key in ("x", "y", "width", "height"))
        require(x >= 0 and y >= 0 and width > 0 and height > 0 and x + width <= size.width and y + height <= size.height
                and width * height <= MAX_PIXELS, "capture_bounds")
        pixbuf = Gdk.pixbuf_get_from_window(Gdk.get_default_root_window(), x, y, width, height)
        require(pixbuf is not None and pixbuf.get_width() == width and pixbuf.get_height() == height, "capture_bounds")
        self.unlocked()
        return pixbuf

    def snapshot(self, request, window, result):
        self.target(request["target"], foreground=True)
        area = self.geometry(window)
        pixbuf = self.pixels(area)
        require(self.geometry(self.target(request["target"], foreground=True)) == area, "capture_bounds")
        width, height = area["width"], area["height"]
        scale = min(1, 960 / max(width, height))
        w, h = max(1, int(width * scale)), max(1, int(height * scale))
        pixbuf = pixbuf.scale_simple(w, h, GdkPixbuf.InterpType.BILINEAR)
        markers = []
        if request["annotated"]:
            surface = cairo.ImageSurface(cairo.FORMAT_RGB24, w, h)
            ctx = cairo.Context(surface)
            Gdk.cairo_set_source_pixbuf(ctx, pixbuf, 0, 0)
            ctx.paint()
            ctx.set_font_size(11)
            for item in result["elements"]:
                rect = item["bounds"]
                if not rect or not item["elementId"] or not contains(area, rect["x"], rect["y"]):
                    continue
                label = str(item["index"])
                x, y = (rect["x"] - area["x"]) * scale, (rect["y"] - area["y"]) * scale
                x, y = min(x, max(0, w - 22)), min(y, max(0, h - 16))
                ctx.set_source_rgb(0.03, 0.17, 0.47)
                ctx.rectangle(x, y, 22, 16)
                ctx.fill()
                ctx.set_source_rgb(1, 1, 1)
                ctx.move_to(x + 3, y + 12)
                ctx.show_text(label)
                markers.append(item["index"])
            pixbuf = Gdk.pixbuf_get_from_surface(surface, 0, 0, w, h)
        for quality in (82, 65, 45, 25):
            ok, data = pixbuf.save_to_bufferv("jpeg", ["quality"], [str(quality)])
            if ok and len(data) <= 110000:
                return dict(data=base64.b64encode(data).decode(), mimeType="image/jpeg", width=w,
                            height=h, source=area, annotated=request["annotated"], markers=markers)
        raise Refusal("desktop_capture_bounds")

    def capture(self, request):
        target = request["target"]
        window = None
        if target == "window":
            window = self.window(self.active())
            require(window.id != 0 and request["windowTitle"].casefold() in self.title(window).casefold(), "focus_lost")
            area = self.geometry(self.frame(window))
        elif target == "monitor":
            index = request.get("monitor")
            if index is None:
                monitor = self.gdk.get_primary_monitor() or self.gdk.get_monitor(0)
            else:
                require(index < self.gdk.get_n_monitors(), "capture_bounds")
                monitor = self.gdk.get_monitor(index)
            require(monitor is not None and monitor.get_scale_factor() == 1, "capture_bounds")
            rect = monitor.get_geometry()
            area = bounds(rect.x, rect.y, rect.width, rect.height)
        else:
            area = request
        ok, data = self.pixels(area).save_to_bufferv("png", [], [])
        if window is not None:
            require(self.active() == window.id and self.geometry(self.frame(window)) == area, "focus_lost")
        require(ok and len(data) <= 20 * 1024 * 1024, "capture_bounds")
        return dict(png=base64.b64encode(data).decode())

    def wait_for(self, request):
        started = time.monotonic()
        deadline = started + request["timeoutMs"] / 1000
        condition = request["condition"]
        limited = False
        matched = False
        while time.monotonic() < deadline:
            permit()
            if time.monotonic() >= deadline:
                break
            self.unlocked()
            window = self.target(request["target"])
            if condition == "active_window":
                matched = self.active() == window.id
            elif self.active() == window.id:
                selector = request["selector"]
                items, _, partial = self.tree(window, request["target"], request["view"], 24, 300, deadline)
                limited |= partial
                for item in items:
                    if all(item[key] == value for key, value in selector.items()) and (
                        condition == "element_exists" or condition == "text_exists" or
                        condition == "element_enabled" and item["enabled"] or
                        condition == "focused_element" and item["focused"]
                    ):
                        matched = self.active() == window.id and time.monotonic() < deadline
                        limited |= not matched
                        break
            if matched:
                break
            time.sleep(max(0, min(0.12, deadline - time.monotonic())))
        return dict(matched=matched, timedOut=not matched, elapsedMs=int((time.monotonic() - started) * 1000),
                    scanLimited=limited)

    def execute(self, request):
        operation = request["operation"]
        if operation == "probe":
            self.clients()
            return dict(available=True)
        self.unlocked()
        if operation == "capture":
            permit()
            return self.capture(request)
        if operation in ("clipboard_get", "clipboard_set"):
            return Clipboard(self).execute(request)
        if operation == "windows_list":
            permit()
            self.unlocked()
            active = self.active()
            windows = []
            for xid in self.clients()[:128]:
                window = self.window(xid)
                try:
                    identity = self.identity(window)
                    if identity and window.get_attributes().map_state == X.IsViewable:
                        windows.append(dict(**identity, title=self.title(window), foreground=active == xid))
                except error.BadWindow:
                    continue
            self.unlocked()
            return dict(windows=windows)
        if operation == "wait_for":
            return self.wait_for(request)
        target = request["target"]
        if operation == "window_focus":
            self.activate(target)
            return dict(focused=True)
        if operation == "paste_text":
            return self.paste(request)
        if operation == "keypress":
            self.dispatch(target, lambda window: self.keys(window, request["key"], request["modifiers"]))
        elif operation in ("click", "move", "scroll"):
            # Do not hold the X server while asking another toolkit for accessibility data.
            permit()
            self.unlocked()
            point = self.point(request, self.target(target, foreground=True))
            self.unlocked()
            with self.grabbed():
                self.pointer(request, self.target(target, foreground=True), point)
            if operation == "move":
                return dict(dispatched=True, x=point[0], y=point[1])
            if operation == "click":
                return dict(dispatched=True, count=request["count"])
        elif operation == "drag":
            self.dispatch(target, lambda window: self.drag(window, request))
        elif operation == "window_resize":
            maximize = request["mode"] == "maximize"
            maximized = {self.atom("_NET_WM_STATE_MAXIMIZED_HORZ"), self.atom("_NET_WM_STATE_MAXIMIZED_VERT")}
            def resize(window):
                names = sorted(maximized)
                self.send(window, "_NET_WM_STATE", [int(maximize), *names, 2, 0])
                if not maximize:
                    self.send(window, "_NET_MOVERESIZE_WINDOW", [10 | (15 << 8) | (2 << 12),
                        request["x"] & 0xffffffff, request["y"] & 0xffffffff, request["width"], request["height"]])
            self.dispatch(target, resize)
            def matches():
                live = self.target(target, foreground=True)
                state = self.prop(live, "_NET_WM_STATE", Xatom.ATOM)
                if maximize:
                    return maximized.issubset(set(state if state is not None else []))
                return self.geometry(live) == {key: request[key] for key in ("x", "y", "width", "height")}
            self.confirm(matches, "input_rejected")
            return dict(maximized=maximize, bounds=self.geometry(self.target(target, foreground=True)))
        elif operation in ("inspect", "snapshot"):
            permit()
            self.unlocked()
            window = self.target(target, foreground=True)
            focus = self.x.get_input_focus().focus
            result = self.inspect(request, window)
            if operation == "snapshot":
                permit()
                result["image"] = self.snapshot(request, window, result)
            self.unlocked()
            self.target(target, foreground=True)
            require(self.x.get_input_focus().focus == focus, "focus_lost")
            return result
        else:
            raise Refusal("desktop_input_rejected")
        return dict(dispatched=True)


class Clipboard:
    """Bounded ICCCM selections, with an XFixes generation check before replacement."""

    def __init__(self, desktop):
        self.desktop = desktop
        self.x = desktop.x
        self.atom = desktop.atom
        self.window = desktop.root.create_window(0, 0, 1, 1, 0, X.CopyFromParent,
                                                   X.InputOnly, event_mask=X.PropertyChangeMask)
        self.selection = self.atom("CLIPBOARD")
        self.property = self.atom("_AIBOARD_CLIPBOARD")
        self.targets = self.atom("TARGETS")
        self.timestamp = self.atom("TIMESTAMP")
        self.utf8 = self.atom("UTF8_STRING")
        self.manager = self.atom("CLIPBOARD_MANAGER")
        self.save_targets = self.atom("SAVE_TARGETS")
        self.multiple = self.atom("MULTIPLE")
        self.atom_pair = self.atom("ATOM_PAIR")
        self.serial = 0
        mask = (xfixes.XFixesSetSelectionOwnerNotifyMask | xfixes.XFixesSelectionWindowDestroyNotifyMask |
                xfixes.XFixesSelectionClientCloseNotifyMask)
        self.x.xfixes_select_selection_input(self.window, self.selection, mask)
        self.x.sync()

    def owner(self, selection=None):
        owner = self.x.get_selection_owner(self.selection if selection is None else selection)
        return owner.id if owner else 0

    def poll(self, deadline):
        while not self.x.pending_events():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            if not select.select([self.x.fileno()], [], [], remaining)[0]:
                return None
        packet = self.x.next_event()
        if isinstance(packet, xfixes.SelectionNotify):
            self.serial += 1
        return packet

    def drain(self):
        self.x.sync()
        while self.x.pending_events():
            self.poll(time.monotonic())

    def response(self, selection, target, timeout=0.7, requested=None, targets=None, stamp=X.CurrentTime):
        if targets is None:
            self.window.delete_property(self.property)
        else:
            self.window.change_property(self.property, Xatom.ATOM, 32, targets)
        self.window.convert_selection(selection, target, self.property, stamp)
        self.x.flush()
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            packet = self.poll(end)
            if packet is None:
                break
            if packet.type == X.SelectionRequest and requested:
                requested(packet)
            elif packet.type == X.SelectionNotify and packet.selection == selection and packet.target == target:
                if packet.property != self.property:
                    return None
                result = self.window.get_property(self.property, X.AnyPropertyType, 0, MAX_CLIPBOARD_BYTES // 4)
                return result if result is not None and not result.bytes_after else None
        return None

    def state(self):
        self.drain()
        serial = self.serial
        owner = self.owner()
        uid = self.desktop.identity(self.desktop.window(owner)) if owner else None
        time_value = self.response(self.selection, self.timestamp) if uid else None
        stamp = time_value.value[0] if time_value and time_value.format == 32 and len(time_value.value) == 1 else None
        targets = self.response(self.selection, self.targets) if uid else None
        formats = sorted(set(targets.value)) if targets and targets.format == 32 and len(targets.value) <= 64 else []
        names = {self.x.get_atom_name(value) for value in formats}
        plain = {"TARGETS", "TIMESTAMP", "MULTIPLE", "SAVE_TARGETS", "UTF8_STRING", "STRING", "TEXT",
                 "COMPOUND_TEXT", "text/plain", "text/plain;charset=utf-8", "text/plain;charset=UTF-8"}
        kind = "empty" if not owner else "unsupported"
        text = None
        if self.utf8 in formats and names.issubset(plain):
            data = self.response(self.selection, self.utf8)
            if data and data.property_type == self.utf8 and data.format == 8:
                try:
                    value = data.value.decode("utf-8", "strict")
                    if len(value.encode("utf-16-le")) <= 32768 and "\0" not in value:
                        kind, text = "text", value
                except UnicodeError:
                    pass
        self.drain()
        require(serial == self.serial and owner == self.owner(), "clipboard_changed")
        version = fingerprint([owner, uid, stamp, formats, text, kind])
        return dict(format=kind, text=text, version=version), owner, serial

    def server_time(self):
        self.drain()
        self.window.change_property(self.property, Xatom.INTEGER, 8, b"")
        self.x.flush()
        end = time.monotonic() + 0.7
        while time.monotonic() < end:
            packet = self.poll(end)
            if packet is None:
                break
            if packet.type == X.PropertyNotify and packet.atom == self.property and packet.state == X.PropertyNewValue:
                return packet.time
        raise Refusal("desktop_clipboard_recovery")

    def handoff(self, text, stamp, manager):
        manager_id = self.desktop.identity(self.desktop.window(manager))
        require(manager_id is not None, "clipboard_recovery")

        def write_target(window, target, prop):
            if target == self.utf8:
                window.change_property(prop, self.utf8, 8, text.encode())
            elif target == self.timestamp:
                window.change_property(prop, Xatom.INTEGER, 32, [stamp])
            elif target == self.targets:
                window.change_property(prop, Xatom.ATOM, 32, [self.utf8, self.timestamp, self.targets, self.multiple])
            elif target == self.multiple:
                pairs = window.get_property(prop, self.atom_pair, 0, 32)
                if not pairs or pairs.bytes_after or pairs.format != 32 or len(pairs.value) % 2:
                    return False
                values = list(pairs.value)
                for index in range(0, len(values), 2):
                    if values[index] == self.multiple or values[index + 1] in (X.NONE, prop) or not write_target(window, values[index], values[index + 1]):
                        values[index + 1] = X.NONE
                window.change_property(prop, self.atom_pair, 32, values)
            else:
                return False
            return True

        def requested(packet):
            window = packet.requestor
            prop = packet.property or packet.target
            requestor = self.desktop.identity(window)
            accepted = (packet.selection == self.selection and requestor is not None
                        and requestor["processId"] == manager_id["processId"]
                        and write_target(window, packet.target, prop))
            window.send_event(event.SelectionNotify(time=packet.time, requestor=window, selection=packet.selection,
                              target=packet.target, property=prop if accepted else X.NONE))
            self.x.flush()

        # ICCCM clipboard managers can request all advertised targets for SAVE_TARGETS.
        self.response(self.manager, self.save_targets, timeout=2.5, requested=requested,
                      targets=[self.utf8], stamp=stamp)
        state, owner, _ = self.state()
        owner_identity = self.desktop.identity(self.desktop.window(owner)) if owner else None
        require(owner != self.window.id and owner != 0 and state["text"] == text and
                owner_identity is not None and owner_identity["processId"] == manager_id["processId"],
                "clipboard_recovery")
        return state["version"]

    def execute(self, request):
        permit()
        self.desktop.unlocked()
        current, owner, serial = self.state()
        self.desktop.unlocked()
        if request["operation"] == "clipboard_get":
            return current
        require(current["version"] == request["expectedVersion"] and current["format"] != "unsupported",
                "clipboard_changed")
        manager = self.owner(self.manager)
        require(manager and self.desktop.identity(self.desktop.window(manager)), "clipboard_recovery")
        stamp = self.server_time()
        permit()
        self.desktop.unlocked()
        with self.desktop.grabbed():
            self.drain()
            require(serial == self.serial and owner == self.owner() and manager == self.owner(self.manager),
                    "clipboard_changed")
            self.window.set_selection_owner(self.selection, stamp)
            require(self.owner() == self.window.id, "clipboard_changed")
        return dict(written=True, version=self.handoff(request["text"], stamp, manager))


def main():
    print("AIBOARD_READY", flush=True)
    line = sys.stdin.readline(2_000_000)
    require(bool(line) and line.endswith("\n"), "authorization_withdrawn")
    request = json.loads(line)
    desktop = Desktop()
    result = desktop.execute(request)
    print(json.dumps(dict(operation=request["operation"], **result), ensure_ascii=True, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Refusal as failure:
        print("AIBOARD_DESKTOP: " + str(failure), file=sys.stderr, flush=True)
        sys.exit(1)
    except (error.DisplayConnectionError, ImportError):
        print("AIBOARD_DESKTOP: desktop_unavailable", file=sys.stderr, flush=True)
        sys.exit(1)
    except Exception:
        # Never send exception representations to callers. Providers can put private data in them.
        print("AIBOARD_DESKTOP: desktop_execution_failed", file=sys.stderr, flush=True)
        sys.exit(1)
