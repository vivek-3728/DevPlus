(() => {
  "use strict";

  // ---- small helpers -------------------------------------------------------
  // Everything from the server is inserted as plain text (never parsed as HTML),
  // so a hostile site title or project name cannot inject markup or script.
  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : value);
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  };

  const main = document.getElementById("main");
  const bar = document.getElementById("bar");
  const statusLine = document.getElementById("status");
  const announce = (message) => { statusLine.textContent = message; };

  const store = {
    get() { try { return localStorage.getItem("devpulse.session"); } catch { return null; } },
    set(value) { try { localStorage.setItem("devpulse.session", value); } catch { /* private mode */ } },
    clear() { try { localStorage.removeItem("devpulse.session"); } catch { /* private mode */ } }
  };

  let session = null;
  let socket = null;
  let renderToken = 0;

  try {
    const saved = JSON.parse(store.get() || "null");
    if (saved && saved.token && saved.user) session = saved;
  } catch { /* ignore a damaged value */ }

  // ---- API -----------------------------------------------------------------
  // Empty when the page and API are one server; set by config.js otherwise.
  const API_ORIGIN = String((window.DEVPULSE && window.DEVPULSE.apiOrigin) || "").replace(/\/+$/, "");
  const api = async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`${API_ORIGIN}/api${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(session ? { Authorization: `Bearer ${session.token}` } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (response.status === 204) return null;
    let data = null;
    try { data = await response.json(); } catch { /* no body */ }
    if (response.status === 401 && session && !path.startsWith("/auth/")) {
      logout("Your session ended. Log in again to continue.");
      throw new Error("Session ended");
    }
    if (!response.ok) {
      const error = new Error(data?.error || data?.message || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return data;
  };

  // ---- formatting ----------------------------------------------------------
  const STATUS_LABEL = { up: "Up", degraded: "Degraded", down: "Down" };
  const gradeFor = (score) => score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 50 ? "D" : "F";

  const ago = (value) => {
    const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
    if (!Number.isFinite(seconds)) return "";
    if (seconds < 45) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
  };

  const INTERVALS = [
    [null, "Off (manual checks only)"], [5, "Every 5 minutes"], [10, "Every 10 minutes"], [15, "Every 15 minutes"],
    [30, "Every 30 minutes"], [60, "Every hour"], [360, "Every 6 hours"], [1440, "Every day"]
  ];
  const intervalLabel = (minutes) => (INTERVALS.find(([value]) => value === minutes) || [])[1] || "";

  const stateBadge = (status) => status
    ? el("span", { class: `state ${status}` }, el("span", { class: "dot", "aria-hidden": "true" }), STATUS_LABEL[status] || status)
    : el("span", { class: "state none" }, el("span", { class: "dot", "aria-hidden": "true" }), "Not checked");

  // ---- session -------------------------------------------------------------
  const startSession = (data) => {
    session = { token: data.token, user: data.user };
    store.set(JSON.stringify(session));
    connectSocket();
  };

  function logout(message) {
    session = null;
    store.clear();
    if (socket) { socket.disconnect(); socket = null; }
    location.hash = "#/";
    route(message);
  }
  document.getElementById("logout").addEventListener("click", () => logout());

  function connectSocket() {
    if (socket || !session || typeof io !== "function") return;
    socket = io(API_ORIGIN || undefined, { auth: { token: session.token } });
    // A checkup finished (here or in another tab): refresh whatever is on screen.
    socket.on("site:checked", (event) => {
      const current = currentSiteId();
      if (current === null) loadDashboard(false);
      else if (current === event.projectId && !isEditing()) loadDetail(current, false);
    });
    // The SDK reported in: only the agent panel is refreshed.
    socket.on("agent:updated", (event) => {
      if (currentSiteId() === event.projectId && agentHolder && !isEditing()) loadAgent(event.projectId, agentHolder);
    });
    for (const name of ["project:created", "project:updated", "project:deleted"]) {
      socket.on(name, () => { if (currentSiteId() === null) loadDashboard(false); });
    }
    socket.on("connect_error", () => { /* the page keeps working without live updates */ });
  }

  // A live redraw must not wipe a form the person is typing in.
  const isEditing = () => {
    const active = document.activeElement;
    return Boolean(active && main.contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName));
  };

  // ---- routing -------------------------------------------------------------
  const currentSiteId = () => {
    const match = /^#\/site\/(\d+)$/.exec(location.hash);
    return match ? Number(match[1]) : null;
  };

  function route(notice) {
    renderToken += 1;
    bar.hidden = !session;
    if (session) document.getElementById("who").textContent = session.user.name || session.user.email;
    if (!session) return renderAuth(notice);
    connectSocket();
    const id = currentSiteId();
    listHolder = null;
    if (id === null) renderDashboard();
    else renderDetail(id);
    main.focus({ preventScroll: true });
  }
  window.addEventListener("hashchange", () => route());

  // ---- sign in / register --------------------------------------------------
  function renderAuth(notice) {
    document.title = "DevPulse: website checkups";
    let mode = "login";
    const errorLine = el("p", { class: "error", role: "alert" }, notice || "");
    const formHolder = el("div");

    const field = (id, label, type, extra = {}) => el("div", { class: "field" },
      el("label", { for: id }, label),
      el("input", { id, name: id, type, required: true, ...extra }));

    const draw = () => {
      errorLine.textContent = "";
      const isLogin = mode === "login";
      const submit = el("button", { class: "btn shiny", type: "submit" }, isLogin ? "Log in" : "Create account");
      const form = el("form", {
        novalidate: true,
        onsubmit: async (event) => {
          event.preventDefault();
          errorLine.textContent = "";
          submit.disabled = true;
          const values = Object.fromEntries(new FormData(form));
          try {
            if (!isLogin) {
              await api("/auth/register", { method: "POST", body: {
                name: values.name, email: values.email, password: values.password } });
            }
            const login = await api("/auth/login", { method: "POST", body: {
              email: values.email, password: values.password } });
            startSession(login);
            location.hash = "#/";
            route();
          } catch (error) {
            errorLine.textContent = error.message;
            submit.disabled = false;
          }
        }
      },
        !isLogin && field("name", "Name", "text", { autocomplete: "name" }),
        field("email", "Email", "email", { autocomplete: "email" }),
        field("password", "Password", "password", { autocomplete: isLogin ? "current-password" : "new-password" }),
        submit, errorLine);
      formHolder.replaceChildren(form);
    };

    const tab = (value, label) => el("button", {
      type: "button", class: "tab", role: "tab",
      "aria-selected": String(mode === value),
      onclick: () => { mode = value; tabs.replaceChildren(tab("login", "Log in"), tab("register", "Create account")); draw(); }
    }, label);
    const tabs = el("div", { class: "tabs", role: "tablist" }, tab("login", "Log in"), tab("register", "Create account"));
    draw();

    main.replaceChildren(el("div", { class: "welcome" },
      el("div", {},
        el("p", { class: "badge" }, el("i", { "aria-hidden": "true" }), "Free website checkups"),
        el("h1", { class: "glow-title" }, "Catch problems before your ", el("span", { class: "red-word", text: "visitors" }), " do."),
        el("p", { class: "lead", text: "Add the address of a site you run. DevPulse checks it and tells you what to fix." }),
        el("ul", { class: "checks" },
          el("li", { text: "Is it up, and how fast does it answer?" }),
          el("li", { text: "Is the HTTPS certificate valid, and when does it expire?" }),
          el("li", { text: "Which security headers are missing?" }),
          el("li", { text: "Does the home page have a title and description?" }))),
      el("div", { class: "panel" }, tabs, formHolder)));
  }

  // ---- dashboard -----------------------------------------------------------
  // The add-site form is built once. Live updates redraw only the list below it,
  // so a half-typed address is never wiped by someone else's checkup finishing.
  let listHolder = null;

  function renderDashboard() {
    document.title = "Your sites: DevPulse";
    listHolder = el("div", {}, el("p", { class: "soft", text: "Loading your sites…" }));
    main.replaceChildren(
      el("div", { class: "head" }, el("h1", { text: "Your sites" })),
      addSiteSection(),
      listHolder);
    loadDashboard(true);
  }

  async function loadDashboard(showErrors) {
    const token = renderToken;
    try {
      const { sites } = await api("/projects/overview");
      if (token !== renderToken || currentSiteId() !== null || !session || !listHolder) return;
      drawSites(sites);
    } catch (error) {
      if (showErrors && token === renderToken && listHolder) {
        listHolder.replaceChildren(el("p", { class: "error", role: "alert", text: `Could not load your sites. ${error.message}` }));
      }
    }
  }

  function addSiteSection() {
    const errorLine = el("p", { class: "error", role: "alert" });
    const addButton = el("button", { class: "btn", type: "submit" }, "Add site and check it");
    const form = el("form", {
      novalidate: true,
      onsubmit: async (event) => {
        event.preventDefault();
        errorLine.textContent = "";
        addButton.disabled = true;
        addButton.textContent = "Checking…";
        const values = Object.fromEntries(new FormData(form));
        let created = null;
        try {
          created = await api("/projects", { method: "POST", body: { name: values.name, environment: values.environment } });
          await api(`/projects/${created.id}/site`, { method: "PUT", body: { url: values.url } });
          await api(`/projects/${created.id}/checks`, { method: "POST" });
          announce("Site added and checked.");
          location.hash = `#/site/${created.id}`;
        } catch (error) {
          // Do not leave a half-created site behind when its address was refused.
          if (created) { try { await api(`/projects/${created.id}`, { method: "DELETE" }); } catch { /* ignore */ } }
          errorLine.textContent = error.message;
          addButton.disabled = false;
          addButton.textContent = "Add site and check it";
        }
      }
    },
      el("div", { class: "field" }, el("label", { for: "add-name" }, "Name"),
        el("input", { id: "add-name", name: "name", required: true, maxlength: "100", placeholder: "My shop" })),
      el("div", { class: "field" }, el("label", { for: "add-url" }, "Website address"),
        el("input", { id: "add-url", name: "url", required: true, inputmode: "url", autocomplete: "url", placeholder: "example.com" })),
      el("div", { class: "field" }, el("label", { for: "add-env" }, "Environment"),
        el("select", { id: "add-env", name: "environment" },
          el("option", { value: "production" }, "Production"),
          el("option", { value: "development" }, "Development"))),
      addButton);
    return el("section", { class: "add", "aria-label": "Add a site" }, form, errorLine);
  }

  function drawSites(sites) {
    listHolder.replaceChildren(sites.length === 0
      ? el("div", { class: "empty" },
          el("h2", { text: "No sites yet" }),
          el("p", { text: "Add the address of a site you run above. You get its first checkup in a few seconds." }))
      : el("table", { class: "ledger" },
          el("thead", {}, el("tr", {},
            ["Site", "Status", "Score", "Response", "Checked"].map(label => el("th", { scope: "col" }, label)))),
          el("tbody", {}, sites.map(siteRow))));
  }

  function siteRow(site) {
    const check = site.latestCheck;
    return el("tr", {},
      el("td", {},
        el("a", { class: "site-link", href: `#/site/${site.projectId}` }, site.name),
        el("span", { class: "url", text: site.url || "No address set" }),
        site.intervalMinutes ? el("span", { class: "url", text: intervalLabel(site.intervalMinutes) }) : null),
      el("td", {}, stateBadge(check?.status)),
      el("td", { class: "num" }, check ? `${gradeFor(check.score)}, ${check.score}` : "–"),
      el("td", { class: "num" }, check && check.responseTimeMs !== null ? `${check.responseTimeMs} ms` : "–"),
      el("td", { class: "soft" }, check ? ago(check.checkedAt) : "Never"));
  }

  // ---- site detail ---------------------------------------------------------
  function renderDetail(id) {
    main.replaceChildren(el("p", { class: "soft", text: "Loading checkup…" }));
    loadDetail(id, true);
  }

  async function loadDetail(id, showErrors) {
    const token = renderToken;
    try {
      const [project, site, latest, history, stats] = await Promise.all([
        api(`/projects/${id}`),
        api(`/projects/${id}/site`).catch(error => { if (error.status === 404) return null; throw error; }),
        api(`/projects/${id}/checks/latest`).catch(error => { if (error.status === 404) return null; throw error; }),
        api(`/projects/${id}/checks?limit=30`),
        api(`/projects/${id}/stats`).catch(() => null)
      ]);
      if (token !== renderToken || currentSiteId() !== id) return;
      drawDetail(project, site, latest, history.checks, stats);
    } catch (error) {
      if (showErrors && token === renderToken) {
        main.replaceChildren(
          el("a", { class: "back", href: "#/" }, "Back to your sites"),
          el("p", { class: "error", role: "alert", text: error.status === 404 || error.status === 403
            ? "This site was not found." : `Could not load this site. ${error.message}` }));
      }
    }
  }

  function drawDetail(project, site, latest, history, stats) {
    document.title = `${project.name}: DevPulse`;
    const errorLine = el("p", { class: "error", role: "alert" });
    const result = latest?.result;

    const checkButton = el("button", { class: "btn", type: "button", onclick: async () => {
      errorLine.textContent = "";
      checkButton.disabled = true;
      checkButton.textContent = "Checking…";
      try {
        await api(`/projects/${project.id}/checks`, { method: "POST" });
        announce("Checkup finished.");
        await loadDetail(project.id, false);
      } catch (error) {
        errorLine.textContent = error.message;
        checkButton.disabled = false;
        checkButton.textContent = "Check now";
      }
    } }, "Check now");
    if (!site) checkButton.disabled = true;

    const deleteHolder = el("span");
    const askDelete = () => {
      deleteHolder.replaceChildren(el("span", { class: "confirm" },
        el("span", { text: "Delete this site and its history?" }),
        el("button", { class: "btn danger", type: "button", onclick: async () => {
          try { await api(`/projects/${project.id}`, { method: "DELETE" }); location.hash = "#/"; }
          catch (error) { errorLine.textContent = error.message; }
        } }, "Delete"),
        el("button", { class: "btn quiet", type: "button", onclick: showDelete }, "Keep")));
    };
    const showDelete = () => deleteHolder.replaceChildren(el("button", { class: "btn quiet", type: "button", onclick: askDelete }, "Delete site"));
    showDelete();

    const urlInput = el("input", { id: "site-url", name: "url", value: site?.url || "", inputmode: "url", required: true, "aria-label": "Website address" });
    const urlForm = el("form", { class: "url-form", novalidate: true, onsubmit: async (event) => {
      event.preventDefault();
      errorLine.textContent = "";
      try {
        await api(`/projects/${project.id}/site`, { method: "PUT", body: { url: urlInput.value } });
        announce("Address saved.");
        await loadDetail(project.id, false);
      } catch (error) { errorLine.textContent = error.message; }
    } }, urlInput, el("button", { class: "btn quiet", type: "submit" }, site ? "Save address" : "Set address"));

    const parts = [
      el("a", { class: "back", href: "#/" }, "Back to your sites"),
      el("div", { class: "title-row" },
        el("div", {}, el("h1", { text: project.name }),
          el("p", { class: "soft", text: `${project.environment === "production" ? "Production" : "Development"}${site ? `, ${site.url}` : ""}` })),
        el("div", { class: "actions" }, checkButton, deleteHolder)),
      errorLine,
      urlForm
    ];

    if (!latest) {
      parts.push(el("div", { class: "empty spaced" },
        el("h2", { text: "No checkup yet" }),
        el("p", { text: site ? "Select Check now to run the first one." : "Set the website address above, then run the first checkup." })));
    } else {
      parts.push(summary(latest));
    }
    if (site) parts.push(ownershipSection(project, site), monitoringSection(project, site, stats));
    agentHolder = el("div", {}, el("p", { class: "soft", text: "Loading app health…" }));
    parts.push(el("section", { class: "section", "aria-labelledby": "agent-title" },
      el("h2", { id: "agent-title", text: "App health and errors" }), agentHolder));
    loadAgent(project.id, agentHolder);
    if (latest) {
      parts.push(issuesSection(result), el("div", { class: "section cols" }, headersSection(result), httpsSection(result)), historySection(history));
    }
    main.replaceChildren(...parts);
  }

  const percent = (window_) => window_ && window_.uptimePercent !== null ? `${window_.uptimePercent}%` : "–";
  const duration = (ms) => {
    if (ms === null) return "ongoing";
    const minutes = Math.max(1, Math.round(ms / 60000));
    return minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
  };

  // Proof of ownership unlocks scheduled checks and the public status page.
  function ownershipSection(project, site) {
    const holder = el("div", {});
    const problem = el("p", { class: "error", role: "alert" });
    const message = el("p", { class: "ok", role: "status" });
    const section = el("section", { class: "section", "aria-labelledby": "own-title" },
      el("h2", { id: "own-title", text: "Ownership and status page" }), holder);

    if (site.verification?.verified) {
      const page = site.statusPage || {};
      const link = page.slug ? `${location.origin}/status/${page.slug}` : null;
      holder.append(
        el("p", { class: "ok", text: `Ownership of ${site.verification.host} is verified.` }),
        el("div", { class: "verify-box" },
          el("h3", { text: "Public status page" }),
          el("p", { class: "soft", text: page.enabled
            ? "Anyone with this link can see whether the site is up, its uptime and past downtime. Nothing else is shown."
            : "Publish a page that shows visitors whether your site is up. It shows only the current status, uptime and past downtime." }),
          page.enabled && link ? el("a", { class: "share-link", href: link, target: "_blank", rel: "noopener" }, link) : null,
          el("button", { class: "btn quiet", type: "button", onclick: async () => {
            problem.textContent = "";
            try {
              await api(`/projects/${project.id}/status-page`, { method: "PUT", body: { enabled: !page.enabled } });
              await loadDetail(project.id, false);
            } catch (error) { problem.textContent = error.message; }
          } }, page.enabled ? "Unpublish" : "Publish status page")),
        problem);
      return section;
    }

    holder.append(el("p", { class: "soft", text: "Prove you own this website to turn on scheduled checks and a public status page. Manual checkups never need this." }));
    const show = el("button", { class: "btn quiet", type: "button", onclick: async () => {
      show.disabled = true;
      try {
        const info = await api(`/projects/${project.id}/verification`);
        show.remove();
        const verify = el("button", { class: "btn", type: "button", onclick: async () => {
          problem.textContent = "";
          verify.disabled = true;
          try {
            await api(`/projects/${project.id}/verification`, { method: "POST" });
            announce("Ownership verified.");
            await loadDetail(project.id, false);
          } catch (error) { problem.textContent = error.message; verify.disabled = false; }
        } }, "Verify now");
        holder.append(el("div", { class: "verify-box" },
          el("p", { text: "Do either one, then select Verify now:" }),
          el("ol", {},
            el("li", {}, "Put a text file at ", el("code", { text: info.file.url }), " that contains only: ", el("code", { text: info.file.content })),
            el("li", {}, "Or add a DNS TXT record named ", el("code", { text: info.dns.name }), " with the value ", el("code", { text: info.dns.value }))),
          verify), problem, message);
      } catch (error) { problem.textContent = error.message; show.disabled = false; }
    } }, "Show how to verify");
    holder.append(show, problem);
    return section;
  }

  function monitoringSection(project, site, stats) {
    const message = el("p", { class: "ok", role: "status" });
    const problem = el("p", { class: "error", role: "alert" });
    const monitoring = site.monitoring || {};
    const verified = Boolean(site.verification?.verified);
    const select = el("select", { id: "mon-interval", name: "intervalMinutes", disabled: !verified },
      INTERVALS.map(([value, label]) => el("option", { value: value === null ? "" : String(value), selected: value === monitoring.intervalMinutes }, label)));
    const hook = el("input", { id: "mon-webhook", name: "webhookUrl", type: "url", autocomplete: "off", spellcheck: "false",
      placeholder: monitoring.webhookHost ? `Saved for ${monitoring.webhookHost}. Leave blank to keep it.` : "https://hooks.slack.com/services/…" });

    const send = async (body, done) => {
      message.textContent = ""; problem.textContent = "";
      try {
        const saved = await api(`/projects/${project.id}/monitoring`, { method: "PUT", body });
        announce(done);
        await loadDetail(project.id, false);
        return saved;
      } catch (error) { problem.textContent = error.message; return null; }
    };

    const form = el("form", { class: "monitor-form", novalidate: true, onsubmit: (event) => {
      event.preventDefault();
      const body = { intervalMinutes: select.value === "" ? null : Number(select.value) };
      if (hook.value.trim()) body.webhookUrl = hook.value.trim();
      send(body, "Monitoring saved.");
    } },
      el("div", { class: "field" }, el("label", { for: "mon-interval" }, verified ? "Check automatically" : "Check automatically (verify ownership first)"), select),
      el("div", { class: "field" }, el("label", { for: "mon-webhook" }, "Alert webhook"), hook,
        el("p", { class: "hint", text: "DevPulse posts here when the site goes down, comes back, or its certificate is close to expiring. Works with Slack and Discord webhook addresses." })),
      el("div", { class: "actions" },
        el("button", { class: "btn", type: "submit" }, "Save monitoring"),
        monitoring.webhookHost ? el("button", { class: "btn quiet", type: "button", onclick: async () => {
          message.textContent = ""; problem.textContent = "";
          try {
            const outcome = await api(`/projects/${project.id}/monitoring/test`, { method: "POST" });
            if (outcome.delivered) message.textContent = "Test alert sent.";
            else problem.textContent = "The webhook did not accept the test alert. Check the address.";
          } catch (error) { problem.textContent = error.message; }
        } }, "Send test alert") : null,
        monitoring.webhookHost ? el("button", { class: "btn quiet", type: "button", onclick: () => send({ webhookUrl: null }, "Webhook removed.") }, "Remove webhook") : null),
      message, problem);

    const incidents = stats?.incidents || [];
    return el("section", { class: "section", "aria-labelledby": "monitor-title" },
      el("h2", { id: "monitor-title", text: "Monitoring" }),
      stats ? el("dl", { class: "facts uptime" },
        fact("Uptime, 24 hours", percent(stats.uptime.last24h)),
        fact("Uptime, 7 days", percent(stats.uptime.last7d)),
        fact("Uptime, 30 days", percent(stats.uptime.last30d)),
        fact("Average response", stats.averageResponseMs24h !== null ? `${stats.averageResponseMs24h} ms` : "–")) : null,
      incidents.length === 0
        ? el("p", { class: "soft incidents", text: "No downtime recorded in the last 30 days." })
        : el("ul", { class: "plain incidents" }, incidents.map(incident => el("li", {},
            el("span", { class: `state ${incident.ongoing ? "down" : "degraded"}` }, el("span", { class: "dot", "aria-hidden": "true" }), incident.ongoing ? "Down now" : "Resolved"),
            ` since ${new Date(incident.startedAt).toLocaleString()}, ${incident.ongoing ? "still failing" : `lasted ${duration(incident.durationMs)}`}`))),
      form);
  }

  // ---- app health (SDK) ----------------------------------------------------
  let agentHolder = null;
  let freshKey = null; // the full key is shown once; kept here so a redraw does not lose it

  async function loadAgent(id, holder) {
    try {
      const agent = await api(`/projects/${id}/agent`);
      if (holder !== agentHolder || currentSiteId() !== id) return;
      holder.replaceChildren(...agentView(id, agent, holder));
    } catch (error) {
      if (holder === agentHolder) holder.replaceChildren(el("p", { class: "error", role: "alert", text: `Could not load app health. ${error.message}` }));
    }
  }

  function agentView(id, agent, holder) {
    const problem = el("p", { class: "error", role: "alert" });
    const refresh = () => loadAgent(id, holder);
    const nodes = [];

    if (freshKey && freshKey.projectId === id) {
      nodes.push(el("div", { class: "fresh-key", role: "status" },
        el("p", { text: "Copy this key now. It is shown only once." }),
        el("code", { text: freshKey.key }),
        el("button", { class: "btn quiet", type: "button", onclick: () => { freshKey = null; refresh(); } }, "I have copied it")));
    }

    const activeKeys = agent.keys.filter(key => !key.revokedAt);
    if (agent.connected && agent.latest) {
      const m = agent.latest;
      nodes.push(el("p", { class: "ok", text: `Connected, last report ${ago(agent.lastSeenAt)}.` }),
        el("dl", { class: "facts uptime" },
          fact("Memory (RSS)", m.memory?.rssMb != null ? `${m.memory.rssMb} MB` : "–"),
          fact("Heap used", m.memory?.heapUsedMb != null ? `${m.memory.heapUsedMb} MB` : "–"),
          fact("CPU", m.cpuPercent != null ? `${m.cpuPercent}%` : "–"),
          fact("Event loop lag", m.eventLoopLagMs != null ? `${m.eventLoopLagMs} ms` : "–"),
          fact("Requests, last minute", String(m.requests?.count ?? 0)),
          fact("Slowest 5% (p95)", m.requests?.p95Ms != null ? `${m.requests.p95Ms} ms` : "–")));
      const slow = m.requests?.slowestRoutes || [];
      if (slow.length) {
        nodes.push(el("table", { class: "ledger" },
          el("thead", {}, el("tr", {}, ["Slowest routes", "Average", "Requests"].map(label => el("th", { scope: "col" }, label)))),
          el("tbody", {}, slow.map(route => el("tr", {},
            el("td", { text: route.route }),
            el("td", { class: "num" }, route.avgMs != null ? `${route.avgMs} ms` : "–"),
            el("td", { class: "num" }, String(route.count)))))));
      }
      nodes.push(memoryNote(agent.series));
    } else if (agent.lastSeenAt) {
      nodes.push(el("p", { class: "soft", text: `Not reporting. The last report was ${ago(agent.lastSeenAt)}.` }));
    } else {
      nodes.push(el("div", { class: "empty" },
        el("h3", { text: "See inside your app" }),
        el("p", { text: "Add the DevPulse SDK to your Node.js app to see memory use, slow routes and errors here. Create a key to start." })));
    }

    nodes.push(el("h3", { text: "Errors" }));
    nodes.push(agent.errors.length === 0
      ? el("p", { class: "soft", text: "No errors reported." })
      : el("ul", { class: "plain errors" }, agent.errors.map(item => el("li", {},
          el("details", {},
            el("summary", {}, el("strong", { text: item.name }), ` ${item.message.slice(0, 120)} `,
              el("span", { class: "soft", text: `${item.occurrences}x, last ${ago(item.lastSeenAt)}${item.route ? `, ${item.route}` : ""}` })),
            item.stack ? el("pre", { text: item.stack }) : el("p", { class: "soft", text: "No stack trace." }),
            el("button", { class: "btn quiet", type: "button", onclick: async () => {
              try { await api(`/projects/${id}/agent/errors/${item.id}`, { method: "DELETE" }); refresh(); }
              catch (error) { problem.textContent = error.message; }
            } }, "Dismiss"))))));

    nodes.push(el("h3", { text: "API keys" }));
    nodes.push(activeKeys.length === 0
      ? el("p", { class: "soft", text: "No active keys." })
      : el("ul", { class: "plain keys" }, activeKeys.map(key => el("li", {},
          el("code", { text: `${key.prefix}…` }), ` ${key.name}`,
          el("span", { class: "soft", text: key.lastUsedAt ? `, used ${ago(key.lastUsedAt)}` : ", never used" }),
          el("button", { class: "btn quiet", type: "button", onclick: async () => {
            try { await api(`/projects/${id}/keys/${key.id}`, { method: "DELETE" }); refresh(); }
            catch (error) { problem.textContent = error.message; }
          } }, "Revoke")))));

    const nameInput = el("input", { id: "key-name", name: "name", maxlength: "60", placeholder: "Key name, for example Production", "aria-label": "Key name" });
    nodes.push(el("form", { class: "url-form", novalidate: true, onsubmit: async (event) => {
      event.preventDefault();
      problem.textContent = "";
      try {
        const created = await api(`/projects/${id}/keys`, { method: "POST", body: { name: nameInput.value.trim() || "Default" } });
        freshKey = { projectId: id, key: created.key };
        refresh();
      } catch (error) { problem.textContent = error.message; }
    } }, nameInput, el("button", { class: "btn quiet", type: "submit" }, "Create key")));
    nodes.push(problem);

    nodes.push(el("details", { class: "setup" },
      el("summary", { text: "How to install the SDK" }),
      el("pre", { text: `npm install devpulse-sdk\n\nconst devpulse = require("devpulse-sdk");\ndevpulse.init({ apiKey: process.env.DEVPULSE_KEY, endpoint: "${location.origin}" });\napp.use(devpulse.expressMiddleware());\n// ...your routes...\napp.use(devpulse.expressErrorHandler());` }),
      el("p", { class: "soft", text: "Only memory, CPU, route timings and error messages are sent. No URLs, headers or request bodies." })));
    return nodes;
  }

  // A rising memory line over an hour or more is the classic sign of a leak.
  function memoryNote(series) {
    const points = series.filter(point => point.rssMb !== null);
    if (points.length < 10) return el("p", { class: "soft", text: "Memory trend appears after about ten reports." });
    const first = points.slice(0, 3).reduce((sum, p) => sum + p.rssMb, 0) / 3;
    const last = points.slice(-3).reduce((sum, p) => sum + p.rssMb, 0) / 3;
    const growth = ((last - first) / first) * 100;
    return growth > 25
      ? el("p", { class: "error", text: `Memory grew ${Math.round(growth)}% over the last ${points.length} reports (${first.toFixed(0)} MB to ${last.toFixed(0)} MB). If it keeps climbing without traffic, look for a leak.` })
      : el("p", { class: "soft", text: `Memory is steady over the last ${points.length} reports.` });
  }

  function summary(latest) {
    const result = latest.result;
    const cert = result.https?.certificate;
    const colorClass = latest.status;
    return el("section", { class: "summary", "aria-label": "Latest checkup" },
      el("div", { class: `grade ${colorClass}` }, result.grade || gradeFor(latest.score),
        el("small", { class: "num" }, `${latest.score} out of 100`)),
      el("dl", { class: "facts" },
        fact("Status", stateBadge(latest.status)),
        fact("Response time", latest.responseTimeMs !== null ? `${latest.responseTimeMs} ms` : "–"),
        fact("HTTP status", latest.statusCode ?? "–"),
        fact("Certificate", cert && cert.daysRemaining !== null
          ? (cert.daysRemaining < 0 ? "Expired" : `${cert.daysRemaining} days left`)
          : (result.https?.enabled === false ? "No HTTPS" : "–")),
        fact("Checked", ago(latest.checkedAt))));
  }
  const fact = (label, value) => el("div", {}, el("dt", { text: label }), el("dd", { class: "num" }, value));

  function issuesSection(result) {
    const issues = result.issues || [];
    return el("section", { class: "section" },
      el("h2", { text: issues.length ? "What to fix" : "Nothing to fix" }),
      issues.length === 0
        ? el("p", { class: "good", text: "Everything DevPulse checks looks healthy." })
        : el("ul", { class: "issues" }, issues.map(issue => el("li", { class: issue.severity },
            el("span", { class: "sev", text: ({ critical: "Critical:", warning: "Warning:", info: "Note:" })[issue.severity] || "" }),
            issue.message,
            issue.fix ? el("p", { class: "fix", text: issue.fix }) : null))));
  }

  function headersSection(result) {
    const headers = result.securityHeaders || { present: [], missing: [] };
    return el("div", {},
      el("h2", { text: "Security headers" }),
      el("ul", { class: "plain" },
        headers.present.map(name => el("li", {}, el("span", { class: "state up" }, el("span", { class: "dot", "aria-hidden": "true" }), "Present"), " ", name)),
        headers.missing.map(name => el("li", {}, el("span", { class: "state down" }, el("span", { class: "dot", "aria-hidden": "true" }), "Missing"), " ", name))));
  }

  function httpsSection(result) {
    const https = result.https;
    const rows = [];
    if (!https || !https.enabled) rows.push(["HTTPS", "Not in use"]);
    else {
      rows.push(["Certificate trusted", https.trusted ? "Yes" : "No"]);
      if (https.certificate) {
        rows.push(["Issued by", https.certificate.issuer || "Unknown"]);
        if (https.certificate.validTo) rows.push(["Expires", new Date(https.certificate.validTo).toLocaleDateString()]);
      }
      if (https.protocol) rows.push(["Protocol", https.protocol]);
      rows.push(["HTTP redirects to HTTPS", https.httpRedirectsToHttps === null ? "Not tested" : https.httpRedirectsToHttps ? "Yes" : "No"]);
    }
    rows.push(["Health endpoint /health", result.health?.statusCode ? `HTTP ${result.health.statusCode}` : "No answer"]);
    if (result.page) rows.push(["Page title", result.page.title || "Missing"]);
    if (result.redirects?.length) rows.push(["Redirects", String(result.redirects.length)]);
    return el("div", {},
      el("h2", { text: "Connection and page" }),
      el("ul", { class: "plain" },
        rows.map(([label, value]) => el("li", {}, el("strong", { text: `${label}: ` }), value))));
  }

  function historySection(history) {
    const ordered = [...history].reverse();
    const section = el("section", { class: "section" }, el("h2", { text: "Score over time" }));
    if (ordered.length < 2) {
      section.append(el("p", { class: "soft", text: "Run a few more checkups to see a trend here." }));
    } else {
      section.append(el("div", { class: "trace" }, traceChart(ordered)));
    }
    section.append(el("table", { class: "ledger history" },
      el("thead", {}, el("tr", {}, ["When", "Status", "Score", "Response"].map(label => el("th", { scope: "col" }, label)))),
      el("tbody", {}, history.slice(0, 10).map(check => el("tr", {},
        el("td", { class: "soft" }, new Date(check.checkedAt).toLocaleString()),
        el("td", {}, stateBadge(check.status)),
        el("td", { class: "num" }, String(check.score)),
        el("td", { class: "num" }, check.responseTimeMs !== null ? `${check.responseTimeMs} ms` : "–"))))));
    return section;
  }

  function traceChart(checks) {
    const ns = "http://www.w3.org/2000/svg";
    const width = 640, height = 140, left = 32, right = 8, top = 10, bottom = 18;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `Score for the last ${checks.length} checkups, from ${checks[0].score} to ${checks[checks.length - 1].score}`);
    const make = (name, attrs, text) => {
      const node = document.createElementNS(ns, name);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const x = (i) => left + (i * (width - left - right)) / (checks.length - 1);
    const y = (score) => top + ((100 - score) * (height - top - bottom)) / 100;
    for (const mark of [0, 50, 100]) {
      svg.append(make("line", { class: "axis", x1: left, x2: width - right, y1: y(mark), y2: y(mark) }));
      svg.append(make("text", { x: left - 6, y: y(mark) + 4, "text-anchor": "end" }, String(mark)));
    }
    svg.append(make("polyline", { class: "line", points: checks.map((check, i) => `${x(i)},${y(check.score)}`).join(" ") }));
    return svg;
  }

  // ---- go ------------------------------------------------------------------
  route();
})();
