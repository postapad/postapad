// Boot script of the plugin host document (inline, allowed by its SHA-256 in both CSPs; csp.ts PLUGIN_BOOT_HASH).
// Any change to this file changes the hash: update PLUGIN_BOOT_HASH (test/csp-allowlist.test.ts says the new value).
// Waits for exactly one init message from the parent window carrying the plugin's port and its verified main bundle,
// imports the bundle from a blob: URL and hands it the port. Never answers anything but that one message.
//
// Before anything else it takes WebRTC and child frames away from the frame. WebRTC (ICE servers: STUN/TURN and the DNS
// lookups for them) is outside the CSP of Chromium and WebKit, so `connect-src 'none'` does not stop it; this is best
// effort hardening, not a guarantee (docs/SECURITY.md): a plugin that can read notes can still leak them. A child frame
// would be a fresh realm with WebRTC back, and no CSP directive stops one: frame-src governs fetches, not the initial
// about:blank document or a srcdoc one. So every way we know to make a frame element is refused here: createElement and
// createElementNS, createDocument, customized built-in elements, HTML parsing (all parsing sinks need Trusted Types,
// every policy's createHTML is checked, and the parsers that also take a string check it) and XSLT. Markup cannot make
// a shadow root and a shadow root cannot be cloned, so every shadow root comes from attachShadow and is watched: a frame
// that appears anyway, in the document or in a shadow root, is stripped of WebRTC and removed. Plugin code shares this
// realm and may replace any builtin later, so the checks call only builtins captured here.
(() => {
  "use strict";
  const apply = Reflect.apply;
  const define = Object.defineProperty;
  const ownDesc = Object.getOwnPropertyDescriptor;
  const exec = RegExp.prototype.exec;
  const toStr = String;
  const Denied = DOMException;
  const getter = (proto, name) => ownDesc(proto, name).get;
  const has = (re, s) => apply(exec, re, [s]) !== null;
  const deny = () => {
    throw new Denied("Frames are not available to plugins", "NotAllowedError");
  };
  // Arguments as a plain array-like with no prototype, so no setter a plugin put on Array.prototype runs.
  const argsOf = (a) => {
    const list = { __proto__: null, length: a.length };
    for (let i = 0; i < a.length; i++) list[i] = a[i];
    return list;
  };
  const lock = (proto, name, value) =>
    define(proto, name, { value, writable: false, configurable: false });

  const webrtc = [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
    "RTCDataChannel",
    "RTCSessionDescription",
    "RTCIceCandidate",
  ];
  const strip = (w) => {
    for (let i = 0; i < webrtc.length; i++) {
      try {
        delete w[webrtc[i]];
      } catch {
        /* a cross-origin window (SecurityError) or a non-configurable global would stay; none of these is */
      }
    }
  };
  strip(globalThis);
  // XSLT output creates elements without createElement or a Trusted Types sink. Plugins have no use for it.
  delete globalThis.XSLTProcessor;

  // A tag name (with an optional prefix) that makes a frame, and markup that could make one: such a tag in any case,
  // an XML entity declaration, whose replacement text can spell a tag with character references, or a declarative
  // shadow root (`shadowrootmode`, formerly `shadowroot`), which attachShadow below would not see.
  const frameTag = /^(?:[^:]*:)?(?:i?frame|object|embed)$/i;
  const frameMarkup = /<(?:[^\s/>:]*:)?(?:i?frame|object|embed)(?=[\s/>]|$)|<!ENTITY|shadowroot/i;

  // Element factories: the name is turned into a string once and that string is what the browser gets.
  const guardName = (proto, method, index) => {
    const original = proto[method];
    if (typeof original !== "function") return;
    lock(proto, method, function () {
      const args = argsOf(arguments);
      if (args.length > index && args[index] !== null) {
        args[index] = toStr(args[index]);
        if (has(frameTag, args[index])) deny();
      }
      return apply(original, this, args);
    });
  };
  guardName(Document.prototype, "createElement", 0);
  guardName(Document.prototype, "createElementNS", 1);
  guardName(DOMImplementation.prototype, "createDocument", 1);

  // A customized built-in (`class F extends HTMLIFrameElement`, defined with `extends: "iframe"`) is made by `new F()`
  // without any factory or parser. Defining one for a frame tag is refused, and without a definition the element
  // constructors throw. The options are read once, into the dictionary the browser gets.
  if (typeof CustomElementRegistry === "function") {
    const defineElement = CustomElementRegistry.prototype.define;
    lock(CustomElementRegistry.prototype, "define", function () {
      const args = argsOf(arguments);
      const options = args[2];
      if ((typeof options === "object" && options !== null) || typeof options === "function") {
        const ext = options.extends;
        const read = { __proto__: null };
        if (ext !== undefined) {
          read.extends = toStr(ext);
          if (has(frameTag, read.extends)) deny();
        }
        args[2] = read;
      }
      return apply(defineElement, this, args);
    });
  }

  // HTML parsing (innerHTML, insertAdjacentHTML, DOMParser, setHTMLUnsafe, document.write, ...) takes only TrustedHTML
  // under require-trusted-types-for, and TrustedHTML comes only from a policy's createHTML, which is checked here.
  // Policies stay available: a plugin needs createScriptURL for a worker.
  const isHTML =
    typeof trustedTypes === "object" && trustedTypes
      ? TrustedTypePolicyFactory.prototype.isHTML.bind(trustedTypes)
      : () => false;
  const checkedHTML = (v) => {
    const s = v === null || v === undefined ? "" : toStr(v);
    if (has(frameMarkup, s)) deny();
    return s;
  };
  if (typeof TrustedTypePolicyFactory === "function") {
    const createPolicy = TrustedTypePolicyFactory.prototype.createPolicy;
    lock(TrustedTypePolicyFactory.prototype, "createPolicy", function (name, options) {
      let rules = options;
      if ((typeof options === "object" && options !== null) || typeof options === "function") {
        const html = options.createHTML;
        const script = options.createScript;
        const scriptURL = options.createScriptURL;
        rules = { __proto__: null };
        if (script !== undefined) rules.createScript = script;
        if (scriptURL !== undefined) rules.createScriptURL = scriptURL;
        if (typeof html === "function")
          rules.createHTML = function () {
            return checkedHTML(apply(html, this, arguments));
          };
        else if (html !== undefined) rules.createHTML = html;
      }
      return apply(createPolicy, this, [name, rules]);
    });
  }
  // Parsers that take a plain string as well (setHTML of the Sanitizer API is not a Trusted Types sink, and a browser
  // might not treat setHTMLUnsafe as one): TrustedHTML came from a checked policy, anything else is checked here.
  const guardMarkup = (target, method) => {
    const original = target && target[method];
    if (typeof original !== "function") return;
    lock(target, method, function () {
      const args = argsOf(arguments);
      if (args.length > 0 && !isHTML(args[0])) args[0] = checkedHTML(args[0]);
      return apply(original, this, args);
    });
  };
  for (const target of [Element.prototype, globalThis.ShadowRoot && ShadowRoot.prototype]) {
    guardMarkup(target, "setHTMLUnsafe");
    guardMarkup(target, "setHTML");
  }
  guardMarkup(Document, "parseHTMLUnsafe");
  guardMarkup(Document, "parseHTML");
  // execCommand("insertHTML") parses markup too, and is not a Trusted Types sink in every browser.
  const execCommand = Document.prototype.execCommand;
  if (typeof execCommand === "function")
    lock(Document.prototype, "execCommand", function () {
      const args = argsOf(arguments);
      if (args.length > 0) args[0] = toStr(args[0]);
      // TrustedHTML came from a checked policy; anything else is turned into a string once and checked.
      if (args.length > 2 && has(/^inserthtml$/i, args[0]) && !isHTML(args[2]))
        args[2] = checkedHTML(args[2]);
      return apply(execCommand, this, args);
    });

  // No frame window through the element; the original getters stay here for the backstop below.
  const windowOf = [];
  for (const C of [
    globalThis.HTMLIFrameElement,
    globalThis.HTMLFrameElement,
    globalThis.HTMLObjectElement,
  ]) {
    if (typeof C !== "function") continue;
    const d = ownDesc(C.prototype, "contentWindow");
    if (d && d.get) windowOf[windowOf.length] = d.get;
    for (const prop of ["contentWindow", "contentDocument"])
      define(C.prototype, prop, { get: () => null, configurable: false });
  }

  // Backstop for a frame made some other way: strip its window and remove it, wherever in an added subtree it is.
  const nodeType = getter(Node.prototype, "nodeType");
  const nodeName = getter(Node.prototype, "nodeName");
  const queryAll = Element.prototype.querySelectorAll;
  const listLength = getter(NodeList.prototype, "length");
  const listItem = NodeList.prototype.item;
  const removeNode = Element.prototype.remove;
  const neutralise = (el) => {
    for (let i = 0; i < windowOf.length; i++) {
      let w = null;
      try {
        w = apply(windowOf[i], el, []);
      } catch {
        continue; // not this element type
      }
      if (w) strip(w);
    }
    try {
      apply(removeNode, el, []);
    } catch {
      /* already gone */
    }
  };
  const scan = (n) => {
    if (!n || apply(nodeType, n, []) !== 1) return;
    if (has(frameTag, apply(nodeName, n, []))) return neutralise(n);
    const found = apply(queryAll, n, ["iframe, frame, object, embed"]);
    const count = apply(listLength, found, []);
    for (let i = 0; i < count; i++) neutralise(apply(listItem, found, [i]));
  };
  const addedNodes = getter(MutationRecord.prototype, "addedNodes");
  const observer = new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      const added = apply(addedNodes, records[i], []);
      const count = apply(listLength, added, []);
      for (let j = 0; j < count; j++) scan(apply(listItem, added, [j]));
    }
  });
  const observe = MutationObserver.prototype.observe;
  // Chromium and WebKit fire an about:blank frame's load event while it is being inserted, before the inserting code
  // continues: catching it leaves no moment in which the frame's window is usable. An element's load event does not
  // reach the window, and does not leave a shadow tree, so it is caught (capture phase) on the document and on every
  // shadow root.
  const listen = EventTarget.prototype.addEventListener;
  const eventTarget = getter(Event.prototype, "target");
  const onLoad = (e) => {
    try {
      scan(apply(eventTarget, e, []));
    } catch {
      /* not a node */
    }
  };
  const watch = (root) => {
    apply(observe, observer, [root, { __proto__: null, childList: true, subtree: true }]);
    apply(listen, root, ["load", onLoad, true]);
  };
  watch(document);
  // Shadow trees are outside the document's observer and load listener. A clonable shadow root would be copied by
  // cloneNode or importNode into a new root that is never watched, so no root is clonable (markup cannot make one).
  const attachShadow = Element.prototype.attachShadow;
  const shadowOptions = [
    "mode",
    "delegatesFocus",
    "slotAssignment",
    "serializable",
    "customElementRegistry",
  ];
  lock(Element.prototype, "attachShadow", function () {
    const args = argsOf(arguments);
    const init = args[0];
    if ((typeof init === "object" && init !== null) || typeof init === "function") {
      const read = { __proto__: null, clonable: false };
      for (let i = 0; i < shadowOptions.length; i++) {
        const value = init[shadowOptions[i]];
        if (value !== undefined) read[shadowOptions[i]] = value;
      }
      args[0] = read;
    }
    const root = apply(attachShadow, this, args);
    watch(root);
    return root;
  });

  const onInit = (e) => {
    const d = e.data;
    if (e.source !== parent || e.ports.length !== 1) return;
    if (!d || d.postapad !== "plugin-init" || !(d.code instanceof ArrayBuffer)) return;
    removeEventListener("message", onInit);
    const port = e.ports[0];
    const url = URL.createObjectURL(new Blob([d.code], { type: "text/javascript" }));
    import(url)
      .then((mod) => {
        URL.revokeObjectURL(url);
        if (typeof mod.activate !== "function") throw new Error("main does not export activate");
        return mod.activate(port);
      })
      .catch((err) => {
        URL.revokeObjectURL(url);
        const message = String((err && err.message) || err).slice(0, 500);
        port.postMessage({ event: "plugin.error", data: { message: "boot: " + message } });
      });
  };
  addEventListener("message", onInit);
})();
