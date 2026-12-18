(() => {
  "use strict";
  // Text from the server is only ever inserted as text, never parsed as HTML.
  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  };

  const API_ORIGIN = String((window.DEVPULSE && window.DEVPULSE.apiOrigin) || "").replace(/\/+$/, "");
  const page = document.getElementById("page");
  const slug = location.pathname.split("/").filter(Boolean).pop() || "";
  const LABELS = {
    up: ["up", "All systems working"],
    degraded: ["degraded", "Working, but slower or with problems"],
    down: ["down", "Not reachable right now"],
    unknown: ["none", "No checks yet"]
  };
  const percent = (window_) => window_ && window_.uptimePercent !== null ? `${window_.uptimePercent}%` : "–";
  const duration = (ms) => {
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 6) / 10;
    return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
  };
  const fact = (label, value) => el("div", {}, el("dt", { text: label }), el("dd", { class: "num" }, value));

  const draw = (status) => {
    const [kind, label] = LABELS[status.status] || LABELS.unknown;
    document.title = `${status.name} status`;
    page.replaceChildren(
      el("h1", { text: status.name }),
      el("p", { class: "soft", text: status.host || "" }),
      el("p", { class: `status-now ${kind}`, role: "status" },
        el("span", { class: "dot", "aria-hidden": "true" }), label),
      status.checkedAt ? el("p", { class: "soft", text: `Last checked ${new Date(status.checkedAt).toLocaleString()}` }) : null,
      el("dl", { class: "facts uptime" },
        fact("Uptime, 24 hours", percent(status.uptime.last24h)),
        fact("Uptime, 7 days", percent(status.uptime.last7d)),
        fact("Uptime, 30 days", percent(status.uptime.last30d))),
      el("h2", { text: "Past incidents" }),
      status.incidents.length === 0
        ? el("p", { class: "soft", text: "No downtime in the last 30 days." })
        : el("ul", { class: "plain incidents" }, status.incidents.map(item => el("li", {},
            `${new Date(item.startedAt).toLocaleString()}: ${item.ongoing ? "still down" : `down for ${duration(item.durationMs)}`}`))),
      el("p", { class: "soft powered", text: "Checked by DevPulse" }));
  };

  const load = async () => {
    try {
      const response = await fetch(`${API_ORIGIN}/api/status/${encodeURIComponent(slug)}`);
      if (response.status === 404) {
        page.replaceChildren(el("h1", { text: "Status page not found" }),
          el("p", { class: "soft", text: "This page does not exist or is no longer public." }));
        return false;
      }
      if (!response.ok) throw new Error("bad response");
      draw(await response.json());
    } catch {
      if (!page.querySelector("h1")) page.replaceChildren(el("p", { class: "error", role: "alert", text: "Could not load the status. Try again in a moment." }));
    }
    return true;
  };

  // Refresh every minute while the page is open, and stop if it is taken down.
  (async function loop() {
    if (await load()) setTimeout(loop, 60000);
  })();
})();
