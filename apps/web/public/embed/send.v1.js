/*
 * Mizuhiki "send me something private" button. Plain browser script, no dependencies.
 *
 * It puts a button on your website. The button opens a dialog that holds a frame from the Mizuhiki site, and
 * everything private happens inside that frame: the frame reads your keys from QoreChain, checks your page against
 * them, and seals what the visitor writes or attaches on the visitor's own device, in the frame. The website around the
 * frame cannot read what is typed, the files, or the sealed bytes, and is told nothing but when the dialog should close.
 *
 * It needs no style or script from your page's own origin, so it works under a strict Content-Security-Policy that
 * allows only this script and the frame, for example:
 *   Content-Security-Policy: script-src https://SITE; frame-src https://SITE
 * Everything is styled through the CSSOM (element.style), which a page's style-src does not block in any browser; a
 * <style> element or a constructable stylesheet is blocked by that policy in Safari, so none is used. The button and
 * the dialog sit in shadow roots, so your page's own CSS cannot restyle them.
 *
 * Attribute contract
 *
 * 1. One line:
 *      <script src="https://SITE/embed/send.js" data-name="aria"></script>
 *    data-name    the @name to send to (required; with or without the @)
 *    data-label   button text, up to 24 characters (default "Send a private message")
 *    data-color   button colour as #rrggbb. The text turns white or ink, whichever reads better.
 *    data-mode    "popup" (a centred window, default) or "slider" (a panel from the right)
 *
 * 2. Your own button or link:
 *      <a href="https://SITE/@aria/message" data-mizuhiki-send="aria" data-mode="slider">Message me</a>
 *    The link still works without this script: it opens the same page on Mizuhiki.
 *
 * Rules: a name is 3 to 30 letters, numbers, dots, dashes or underscores. The frame address is always the site this
 * script was loaded from. Motion is off when the visitor asks for reduced motion. Under 640 px wide the dialog fills
 * the screen.
 *
 * JavaScript:
 *    window.MizuhikiSend.open(name, { mode: "popup" | "slider" })  -> { close } or null
 *    window.MizuhikiSend.close()                                   closes an open dialog
 *    window.MizuhikiSend.scan()                                    picks up elements added later
 */
(function () {
  "use strict";

  if (window.MizuhikiSend) {
    window.MizuhikiSend.scan();
    return;
  }

  var here = document.currentScript;
  var NAME = /^[a-z0-9][a-z0-9._-]{1,28}[a-z0-9]$/;
  var HEX = /^#[0-9a-f]{6}$/i;
  var INK = "#2b2340";
  var DEFAULT_COLOR = "#c2300f";
  var DEFAULT_LABEL = "Send a private message";
  var reduced = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  var current = null;

  /** The site this script came from: where the frame is loaded from. */
  function siteOf(script) {
    try {
      var u = new URL(script.src, window.location.href);
      return u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1" ? u.origin : null;
    } catch {
      return null;
    }
  }
  if (!here || !here.src) {
    var all = document.querySelectorAll('script[src*="/embed/send.js"], script[src*="/embed/send.v1.js"]');
    here = all.length ? all[all.length - 1] : null;
  }
  var SITE = here ? siteOf(here) : null;

  function nameOf(raw) {
    if (typeof raw !== "string") return null;
    var n = raw.trim().replace(/^@/, "").toLowerCase();
    return NAME.test(n) ? n : null;
  }
  function color(raw) {
    return typeof raw === "string" && HEX.test(raw.trim()) ? raw.trim().toLowerCase() : DEFAULT_COLOR;
  }
  function label(raw) {
    var t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
    return (t || DEFAULT_LABEL).slice(0, 24);
  }
  function luminance(hex) {
    var n = parseInt(hex.slice(1), 16);
    var ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) {
      var c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  /** White text when it reaches 4.5:1 on the colour, otherwise ink. */
  function textOn(hex) {
    return 1.05 / (luminance(hex) + 0.05) >= 4.5 ? "#ffffff" : INK;
  }

  /** Sets inline styles through the CSSOM, which a page's Content-Security-Policy does not block. */
  function css(el, props) {
    for (var k in props) el.style.setProperty(k, props[k]);
    return el;
  }
  var NO_MOTION = reduced && reduced.matches;
  var SANS = "system-ui,-apple-system,'Segoe UI',sans-serif";

  /** The element that has focus, also when it sits inside a shadow root (document.activeElement stops at the host). */
  function deepActive() {
    var a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function close() {
    if (!current) return;
    var c = current;
    current = null;
    document.removeEventListener("keydown", c.onKey, true);
    window.removeEventListener("message", c.onMessage);
    if (c.mq && c.mq.removeEventListener) c.mq.removeEventListener("change", c.place);
    c.shown = false;
    c.place();
    css(c.overlay, { background: "rgba(43,35,64,0)" });
    document.documentElement.style.overflow = c.overflow;
    c.hidden.forEach(function (el) {
      el.inert = false;
    });
    var gone = function () {
      if (c.host.parentNode) c.host.parentNode.removeChild(c.host);
    };
    if (NO_MOTION) gone();
    else setTimeout(gone, 300);
    if (c.opener && c.opener.isConnected && typeof c.opener.focus === "function") c.opener.focus();
  }

  function open(rawName, opts) {
    var name = nameOf(rawName);
    if (!name || !SITE) return null;
    var mode = opts && opts.mode === "slider" ? "slider" : "popup";
    close();
    // Where focus goes back to: the element that opened this (Safari does not focus a button on click), else the focused one.
    // Taken before the page behind the dialog is made inert.
    var opener = (opts && opts.opener) || deepActive();

    var host = document.createElement("div");
    var root = host.attachShadow({ mode: "open" });
    var overlay = css(document.createElement("div"), {
      position: "fixed",
      inset: "0",
      "z-index": "2147483000",
      background: "rgba(43,35,64,0)",
      transition: NO_MOTION ? "none" : "background .24s ease",
    });
    var dialog = css(document.createElement("div"), {
      position: "absolute",
      display: "flex",
      "flex-direction": "column",
      background: "#fff8ef",
      overflow: "hidden",
      "box-shadow": "0 18px 48px rgba(43,35,64,.35)",
      transition: NO_MOTION ? "none" : "transform .28s cubic-bezier(.2,.8,.2,1),opacity .24s ease",
    });
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Send @" + name + " something private");
    // The bar is ours, outside the frame: the close button never covers what the frame shows, and the visitor can see whose page this is.
    var bar = css(document.createElement("div"), {
      flex: "none",
      display: "flex",
      "align-items": "center",
      "justify-content": "space-between",
      gap: "8px",
      "min-height": "52px",
      padding: "6px 8px 6px 18px",
      background: "#fff",
      "border-bottom": "2.5px solid " + INK,
      font: "700 13px/1.3 " + SANS,
      color: INK,
    });
    var who = document.createElement("span");
    who.textContent = "Mizuhiki · sealed on your device";
    var x = css(document.createElement("button"), {
      flex: "none",
      width: "40px",
      height: "40px",
      "border-radius": "50%",
      border: "2.5px solid " + INK,
      background: "#fff",
      color: INK,
      font: "700 22px/1 " + SANS,
      cursor: "pointer",
      display: "grid",
      "place-items": "center",
      padding: "0",
      margin: "0",
    });
    x.type = "button";
    x.setAttribute("aria-label", "Close");
    x.textContent = "×";
    bar.appendChild(who);
    bar.appendChild(x);
    var f = css(document.createElement("iframe"), {
      display: "block",
      flex: "1",
      "min-height": "0",
      width: "100%",
      border: "0",
      background: "#fff8ef",
    });
    f.src = SITE + "/embed/send/" + encodeURIComponent(name);
    f.title = "Send @" + name + " something private, sealed on your device";
    // Our frame needs scripts, its own storage and forms; it does not need to navigate the page around it or open windows.
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    f.setAttribute("allow", "clipboard-write");
    f.setAttribute("referrerpolicy", "no-referrer");
    dialog.appendChild(bar);
    dialog.appendChild(f);
    overlay.appendChild(dialog);
    root.appendChild(overlay);

    // Where the dialog sits: a window in the middle, a panel on the right, or the whole screen under 640 px.
    var mq = window.matchMedia ? window.matchMedia("(max-width:640px)") : null;
    var state = { shown: false };
    var place = function () {
      var small = !!(mq && mq.matches);
      [
        "left",
        "top",
        "right",
        "bottom",
        "width",
        "height",
        "border",
        "border-left",
        "border-radius",
        "transform",
        "opacity",
      ].forEach(function (k) {
        dialog.style.removeProperty(k);
      });
      if (small) {
        css(dialog, {
          left: "0",
          top: "0",
          right: "0",
          bottom: "0",
          width: "100%",
          height: "100%",
          border: "0",
          "border-radius": "0",
          transform: state.shown ? "none" : "translateY(24px)",
          opacity: state.shown ? "1" : "0",
        });
      } else if (mode === "slider") {
        css(dialog, {
          top: "0",
          right: "0",
          height: "100%",
          width: "min(520px,100vw)",
          "border-left": "2.5px solid " + INK,
          transform: state.shown ? "none" : "translateX(100%)",
          opacity: "1",
        });
      } else {
        css(dialog, {
          left: "50%",
          top: "50%",
          width: "min(560px,calc(100vw - 32px))",
          height: "min(860px,calc(100vh - 32px))",
          "border-radius": "24px",
          border: "2.5px solid " + INK,
          transform: state.shown ? "translate(-50%,-50%)" : "translate(-50%,-46%) scale(.97)",
          opacity: state.shown ? "1" : "0",
        });
      }
    };
    place();
    if (mq && mq.addEventListener) mq.addEventListener("change", place);

    var onKey = function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "Tab") {
        // Keep focus in the dialog: the close button and the frame.
        var a = root.activeElement;
        if (a !== x && a !== f) {
          e.preventDefault();
          x.focus();
        } else if (a === x && e.shiftKey) {
          e.preventDefault();
          f.focus();
        }
      }
    };
    // The only thing the frame can ask of this page: close the dialog.
    var onMessage = function (e) {
      var d = e.data;
      if (e.origin === SITE && e.source === f.contentWindow && d && d.mizuhiki === "send" && d.type === "close")
        close();
    };
    x.addEventListener("click", close);
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) close();
    });

    // The page behind the dialog cannot be reached by keyboard or screen reader while it is open.
    var hidden = [];
    Array.prototype.forEach.call(document.body.children, function (el) {
      if (!el.inert) {
        el.inert = true;
        hidden.push(el);
      }
    });
    current = {
      host: host,
      overlay: overlay,
      onKey: onKey,
      onMessage: onMessage,
      hidden: hidden,
      opener: opener,
      overflow: document.documentElement.style.overflow,
      mq: mq,
      place: place,
      set shown(v) {
        state.shown = v;
      },
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("message", onMessage);
    document.documentElement.style.overflow = "hidden";
    document.body.appendChild(host);
    // Next frame, so the entrance transition runs.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (current && current.host === host) {
          state.shown = true;
          place();
          css(overlay, { background: "rgba(43,35,64,.55)" });
        }
      });
    });
    x.focus();
    return { close: close };
  }

  function launcher(script) {
    script.setAttribute("data-mizuhiki-done", "");
    var name = nameOf(script.getAttribute("data-name"));
    if (!name) return;
    var hex = color(script.getAttribute("data-color"));
    var mode = script.getAttribute("data-mode") === "slider" ? "slider" : "popup";
    var host = css(document.createElement("span"), { display: "inline-block" });
    host.setAttribute("data-mizuhiki-send-button", name);
    var root = host.attachShadow({ mode: "open" });
    var rest = { transform: "none", "box-shadow": "0 4px 0 " + INK };
    var b = css(document.createElement("button"), {
      display: "inline-flex",
      "align-items": "center",
      "justify-content": "center",
      gap: "8px",
      "min-height": "48px",
      padding: "0 24px",
      border: "2.5px solid " + INK,
      "border-radius": "999px",
      font: "800 16px/1.2 " + SANS,
      cursor: "pointer",
      margin: "0",
      background: hex,
      color: textOn(hex),
      transition: NO_MOTION ? "none" : "transform .12s ease,box-shadow .12s ease",
    });
    css(b, rest);
    b.type = "button";
    b.textContent = label(script.getAttribute("data-label"));
    b.title = "Send @" + name + " something private. It is sealed on your device before it is sent.";
    b.setAttribute("aria-haspopup", "dialog");
    // Hover and press, which a stylesheet would do; the browser's own focus ring is left as it is.
    b.addEventListener("pointerenter", function () {
      css(b, { transform: "translateY(-1px)" });
    });
    b.addEventListener("pointerdown", function () {
      css(b, { transform: "translateY(3px)", "box-shadow": "0 1px 0 " + INK });
    });
    ["pointerup", "pointerleave", "pointercancel"].forEach(function (ev) {
      b.addEventListener(ev, function () {
        css(b, rest);
      });
    });
    b.addEventListener("click", function () {
      open(name, { mode: mode, opener: b });
    });
    root.appendChild(b);
    if (script.parentNode && script.parentNode !== document.head)
      script.parentNode.insertBefore(host, script.nextSibling);
    else document.body.appendChild(host);
  }

  function scan() {
    var i;
    var scripts = document.querySelectorAll("script[data-name]:not([data-mizuhiki-done])");
    for (i = 0; i < scripts.length; i++) {
      var s = scripts[i];
      // Only this script's own tags: one whose src ends in /embed/send.js or the fixed /embed/send.v1.js.
      if (s.src && /\/embed\/send(\.v1)?\.js(\?|$)/.test(s.src)) launcher(s);
    }
    var trig = document.querySelectorAll("[data-mizuhiki-send]:not([data-mizuhiki-bound])");
    for (i = 0; i < trig.length; i++) {
      (function (el) {
        el.setAttribute("data-mizuhiki-bound", "");
        el.addEventListener("click", function (e) {
          var n = el.getAttribute("data-mizuhiki-send");
          if (!nameOf(n)) return;
          if (open(n, { mode: el.getAttribute("data-mode") === "slider" ? "slider" : "popup", opener: el }))
            e.preventDefault();
        });
      })(trig[i]);
    }
  }

  window.MizuhikiSend = Object.freeze({ open: open, close: close, scan: scan });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
  else scan();
})();
