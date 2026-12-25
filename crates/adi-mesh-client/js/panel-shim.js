// Injected as the first thing inside a panel's <head> (see `sw.js`). Four jobs, all of which have
// to happen before any of the panel's own scripts run.
//
// **1. Give the panel back the root.** The iframe is opened at `/n/<petname>/` so the worker can
// learn which node this client belongs to. The panel is a single-page app that reads
// `location.pathname` to route and writes root-absolute paths with `pushState`
// (`adi-webapp/src/routing.rs`), so it must not see that prefix. Taking it off here — before
// the panel boots, and after the worker has recorded the client id — means the panel behaves
// byte for byte as it does at `app.adi`: its router works, its links work, the back button works.
//
// **2. Route `new WebSocket()` through the mesh.** This is the one thing a service worker cannot
// help with: a websocket handshake is not a `fetch`, no `fetch` event ever fires for it, and there
// is no interception point anywhere in the platform. So the constructor is replaced with one that
// asks the shell — the tab that holds the iroh endpoint — to open the socket over the mesh and
// pump its frames back. The panel's live channel (`adi-webapp/src/live.rs`) is the caller that
// matters; without this it falls back to polling, which works but sends every read twice a second.
//
// **3. Name the node in a link to another tab.** A new tab is a client that the worker has not seen,
// and nothing in `/files?path=a.md` says whose file that is, so the tab would get this client's own
// page. The link has its prefix back for as long as the browser needs to follow it.
//
// **4. Leave the name of the node in such a tab.** WebKit and Firefox do not tell the worker which
// page a new one replaces, and no browser does in a tab that it restores. So the tab can be given
// this client when it is loaded again, and there is no frame around it that says whose page it was.
// `index.html` finds the name in the tab's `sessionStorage`, and leads the tab back.

(() => {
  const script = document.currentScript;
  const node = (script && script.dataset.node) || "";
  if (!node) return;

  // Tell the worker who we are before anything else: `event.source.id` on its side is the only
  // authority on this client's id, and it is what keeps the mapping alive across a worker restart.
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({ type: "claim", node });
  }

  try {
    // Only the prefix, because the rest names the page that the panel is to open. A URL without one
    // is left alone: it is a reload, and `history.state` is what the panel's router put there.
    const prefix = `/n/${node}`;
    const { pathname, search, hash } = location;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      history.replaceState(null, "", (pathname.slice(prefix.length) || "/") + search + hash);
    }
    if (parent === window) sessionStorage.setItem("adi-mesh-client: node", node);
  } catch {
    // A browser that refuses the rewrite leaves the panel on `/n/<node>/`, where its router lands
    // on its home view and everything else still works. Worth degrading to, not worth failing on.
  }

  // --- links to another tab ----------------------------------------------------------------

  /** `address` with this node in it, or as it is when it leads elsewhere or names one already. */
  const named = (address) => {
    let url;
    try {
      url = new URL(address, document.baseURI);
    } catch {
      return address;
    }
    // Compared as text, because this is the `origin` of a `blob:` URL too.
    const ours = url.href.startsWith(`${location.origin}/`) && !url.pathname.startsWith("/n/");
    return ours ? `/n/${node}${url.pathname}${url.search}${url.hash}` : address;
  };

  const open = window.open;
  window.open = (address, ...rest) => open.call(window, address && named(address), ...rest);

  const opensAnother = ({ button, metaKey, ctrlKey, shiftKey }, { target }) =>
    button === 1 || metaKey || ctrlKey || shiftKey || !/^(_self|_parent|_top)?$/i.test(target);

  // In a tab of the panel's own, a link home has the same address as this client. Typing it there
  // leads out of the panel. Only the referrer tells the two apart, and a page can keep that back.
  const leadsHome = ({ href }) => {
    const [page, fragment] = href.split("#");
    const stays = fragment !== undefined && page === location.href.split("#")[0];
    return parent === window && new URL(href).pathname === "/" && !stays;
  };

  const follow = (event) => {
    if (event.defaultPrevented || event.button > 1) return;
    const link = event.composedPath().find((element) => element instanceof HTMLAnchorElement);
    if (!link || !link.href || link.hasAttribute("download")) return;
    if (!opensAnother(event, link) && !leadsHome(link)) return;
    const address = link.getAttribute("href");
    const leaving = named(link.href);
    if (leaving === link.href) return;
    link.setAttribute("href", leaving);
    // By then the browser has read it. The panel may have given the link another one, though.
    setTimeout(() => {
      if (link.getAttribute("href") === leaving) link.setAttribute("href", address);
    });
  };

  for (const type of ["click", "auxclick"]) {
    // After the panel's own handlers, because they can note the address, change it, or keep the
    // browser from following it. A router can have its own on `window`, too, where the last one
    // added comes last. One that stops the event is the last to have it.
    document.addEventListener(type, () => {
      window.removeEventListener(type, follow);
      window.addEventListener(type, follow);
    });
    const watch = (event) => {
      for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
        const stop = event[name];
        event[name] = () => {
          stop.call(event);
          follow(event);
        };
      }
    };
    window.addEventListener(type, watch, true);
  }

  // --- the websocket -----------------------------------------------------------------------

  const CONNECTING = 0;
  const OPEN = 1;
  const CLOSING = 2;
  const CLOSED = 3;

  class MeshWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      this.url = String(url);
      this.protocol = "";
      this.extensions = "";
      this.binaryType = "blob";
      this.readyState = CONNECTING;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;

      // The panel builds an absolute `ws://<host>/api/ws` from `location`, so only the path is
      // ours to keep — the authority names this origin, which the node has never heard of.
      let path = "/";
      try {
        path = new URL(this.url, location.href).pathname;
      } catch {
        path = this.url.startsWith("/") ? this.url : "/" + this.url;
      }

      const channel = new MessageChannel();
      this.port = channel.port1;
      this.port.onmessage = (event) => this.receive(event.data || {});
      // The shell is the parent window, and `location.origin` rather than `*`: this message names
      // a node and would be worth reading to anybody who could.
      parent.postMessage({ type: "adi-ws-open", node, path, protocols: protocols || null },
        location.origin, [channel.port2]);
    }

    receive(message) {
      if (message.type === "open" && this.readyState === CONNECTING) {
        this.readyState = OPEN;
        this.protocol = message.protocol || "";
        this.fire(new Event("open"), "onopen");
      } else if (message.type === "message") {
        this.fire(new MessageEvent("message", { data: message.data }), "onmessage");
      } else if (message.type === "close") {
        this.finish(message.code || 1000, message.reason || "", message.clean !== false);
      } else if (message.type === "error") {
        this.fire(new Event("error"), "onerror");
        this.finish(1006, message.message || "", false);
      }
    }

    finish(code, reason, clean) {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.port.onmessage = null;
      this.port.close();
      this.fire(new CloseEvent("close", { code, reason, wasClean: clean }), "onclose");
    }

    /** Both dispatch paths, because the panel uses the `on…` properties and other code may not. */
    fire(event, property) {
      const handler = this[property];
      if (typeof handler === "function") handler.call(this, event);
      this.dispatchEvent(event);
    }

    send(data) {
      if (this.readyState !== OPEN) {
        throw new DOMException("the socket is not open", "InvalidStateError");
      }
      this.port.postMessage({ type: "send", data: String(data) });
    }

    close(code, reason) {
      if (this.readyState === CLOSED || this.readyState === CLOSING) return;
      this.readyState = CLOSING;
      this.port.postMessage({ type: "close", code: code || 1000, reason: reason || "" });
      // The shell answers with a `close`; if the tab has gone away it never will, so end here too.
      setTimeout(() => this.finish(code || 1000, reason || "", true), 1000);
    }
  }

  for (const [name, value] of [["CONNECTING", CONNECTING], ["OPEN", OPEN], ["CLOSING", CLOSING], ["CLOSED", CLOSED]]) {
    MeshWebSocket[name] = value;
    MeshWebSocket.prototype[name] = value;
  }

  window.WebSocket = MeshWebSocket;

  // An `EventSource` would be answered correctly by the worker already — it is a `fetch` — so it is
  // deliberately left alone. Only the websocket needs replacing.
})();
