(() => {
  // src/shared/image.ts
  function computeCropBox(rect, imageWidth, imageHeight) {
    const vw = Math.max(1, rect.viewportWidth);
    const vh = Math.max(1, rect.viewportHeight);
    const scaleX = imageWidth / vw;
    const scaleY = imageHeight / vh;
    const left = Math.max(0, Math.min(vw, rect.x));
    const top = Math.max(0, Math.min(vh, rect.y));
    const right = Math.max(left, Math.min(vw, rect.x + rect.width));
    const bottom = Math.max(top, Math.min(vh, rect.y + rect.height));
    const sx = Math.max(0, Math.min(imageWidth - 1, Math.round(left * scaleX)));
    const sy = Math.max(0, Math.min(imageHeight - 1, Math.round(top * scaleY)));
    const sw = Math.max(1, Math.min(imageWidth - sx, Math.round((right - left) * scaleX)));
    const sh = Math.max(1, Math.min(imageHeight - sy, Math.round((bottom - top) * scaleY)));
    return { sx, sy, sw, sh };
  }
  function dataUrlToBytes(dataUrl) {
    const comma = dataUrl.indexOf(",");
    if (comma === -1) {
      throw new Error("Invalid data URL");
    }
    const b64 = dataUrl.slice(comma + 1);
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0;i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  function dataUrlToBlob(dataUrl, mime = "image/png") {
    const bytes = dataUrlToBytes(dataUrl);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Blob([copy.buffer], { type: mime });
  }
  function estimateDataUrlBytes(dataUrl) {
    const comma = dataUrl.indexOf(",");
    if (comma === -1)
      return 0;
    const b64Len = dataUrl.length - (comma + 1);
    const padding = dataUrl.endsWith("==") ? 2 : dataUrl.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64Len * 3 / 4) - padding);
  }
  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0)
      return "0 B";
    if (bytes < 1024)
      return `${Math.round(bytes)} B`;
    const kb = bytes / 1024;
    if (kb < 1024)
      return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  async function cropScreenshotDataUrl(fullDataUrl, rect) {
    const img = await loadImage(fullDataUrl);
    const { sx, sy, sw, sh } = computeCropBox(rect, img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not create 2D canvas context to crop screenshot");
    }
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = canvas.toDataURL("image/png");
    return {
      dataUrl,
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
      bytes: estimateDataUrlBytes(dataUrl)
    };
  }
  async function measureDataUrl(dataUrl, fallbackWidth, fallbackHeight) {
    try {
      const img = await loadImage(dataUrl);
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      return {
        width: Math.max(1, Math.round(img.naturalWidth / dpr)),
        height: Math.max(1, Math.round(img.naturalHeight / dpr)),
        bytes: estimateDataUrlBytes(dataUrl)
      };
    } catch {
      return {
        width: Math.max(1, Math.round(fallbackWidth)),
        height: Math.max(1, Math.round(fallbackHeight)),
        bytes: estimateDataUrlBytes(dataUrl)
      };
    }
  }
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image;
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to decode captured screenshot"));
      img.src = src;
    });
  }
  async function copyPngToClipboardOrDownload(dataUrl, filename) {
    const blob = dataUrlToBlob(dataUrl, "image/png");
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined") {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return { method: "clipboard" };
      } catch {}
    }
    triggerPngDownload(blob, filename);
    return { method: "download" };
  }
  function triggerPngDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // src/shared/api.ts
  function normalizeBaseUrl(raw) {
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed)
      return "";
    if (/^https?:\/\//i.test(trimmed))
      return trimmed;
    return `https://${trimmed}`;
  }
  function scopedApiUrl(baseUrl, apiPath, source) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
    if (source?.trim()) {
      return `${clean}/api/node/${encodeURIComponent(source.trim())}${normalizedPath}`;
    }
    return `${clean}${normalizedPath}`;
  }
  function parseFeaturedAgentId(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
      return null;
    const colon = trimmed.indexOf(":");
    if (colon > 0) {
      const source = trimmed.slice(0, colon).trim();
      const name = trimmed.slice(colon + 1).trim();
      if (!name)
        return null;
      return source && source !== "local" ? { source, name } : { name };
    }
    return { name: trimmed };
  }
  function agentDestinationKey(name, source) {
    return source?.trim() ? `agent:${source.trim()}:${name}` : `agent::${name}`;
  }
  function customDestinationKey(roomId, source) {
    return source?.trim() ? `custom:${source.trim()}:${roomId}` : `custom::${roomId}`;
  }
  function asRecord(value) {
    return value && typeof value === "object" ? value : {};
  }
  function oneLine(text, max = 72) {
    const cleaned = (text ?? "").replace(/\[\[adi:[^|\]]+\|([^\]]+)\]\]/g, "$1").trim().replace(/\s+/g, " ");
    if (cleaned.length <= max)
      return cleaned;
    return `${cleaned.slice(0, max - 1)}…`;
  }
  async function fetchJsonWithTimeout(url, init, fetchImpl, timeoutMs = 3000) {
    const controller = typeof AbortController !== "undefined" ? new AbortController : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchImpl(url, { ...init, signal: controller?.signal });
      if (!res.ok)
        return null;
      return asRecord(await res.json());
    } catch {
      return null;
    } finally {
      if (timer)
        clearTimeout(timer);
    }
  }
  async function fetchAdiDestinations(baseUrl, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const [configJson, localAgentsJson, localRoomsJson] = await Promise.all([
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/user/me/config"), { method: "GET" }, fetchImpl),
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/agents"), { method: "GET" }, fetchImpl),
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/custom-chats"), { method: "GET" }, fetchImpl)
    ]);
    const rawFeatured = Array.isArray(configJson?.featured_agents) ? configJson.featured_agents : [];
    const featuredOrder = new Map;
    const remoteSources = new Set;
    const parsedFeatured = [];
    for (const raw of rawFeatured) {
      const parsed = parseFeaturedAgentId(raw);
      if (!parsed)
        continue;
      const key = agentDestinationKey(parsed.name, parsed.source);
      if (featuredOrder.has(key))
        continue;
      const rank = featuredOrder.size;
      featuredOrder.set(key, rank);
      parsedFeatured.push({ ...parsed, rank });
      if (parsed.source)
        remoteSources.add(parsed.source);
    }
    const remoteMeta = new Map;
    await Promise.all(Array.from(remoteSources).map(async (source) => {
      const [agentsJson, roomsJson] = await Promise.all([
        fetchJsonWithTimeout(scopedApiUrl(clean, "/api/agents", source), { method: "GET" }, fetchImpl, 2500),
        fetchJsonWithTimeout(scopedApiUrl(clean, "/api/custom-chats", source), { method: "GET" }, fetchImpl, 2500)
      ]);
      const agentMap = new Map;
      if (agentsJson && Array.isArray(agentsJson.agents)) {
        for (const a of agentsJson.agents) {
          if (a.name?.trim())
            agentMap.set(a.name.trim(), a);
        }
      }
      const rooms2 = roomsJson && Array.isArray(roomsJson.rooms) ? roomsJson.rooms : [];
      remoteMeta.set(source, { agents: agentMap, rooms: rooms2 });
    }));
    const byKey = new Map;
    const addAgent = (raw, source) => {
      const name = raw.name?.trim();
      if (!name)
        return;
      if (raw.runnable === false || raw.caps?.answerable === false)
        return;
      const key = agentDestinationKey(name, source);
      const rank = featuredOrder.get(key);
      const label = (raw.display_name || raw.displayName || name).trim();
      const isStarred = rank !== undefined || Boolean(raw.starred);
      byKey.set(key, {
        key,
        kind: "agent",
        title: label,
        subtitle: source ? source : raw.backend || "Local",
        agent: name,
        ...source ? { source } : {},
        starred: isStarred,
        ...rank !== undefined ? { featuredRank: rank } : {},
        running: Boolean(raw.running)
      });
    };
    if (localAgentsJson && Array.isArray(localAgentsJson.agents)) {
      for (const agent of localAgentsJson.agents) {
        addAgent(agent, undefined);
      }
    }
    for (const [source, bundle] of remoteMeta.entries()) {
      for (const agent of bundle.agents.values()) {
        const key = agentDestinationKey(agent.name.trim(), source);
        if (featuredOrder.has(key) || agent.starred) {
          addAgent(agent, source);
        }
      }
    }
    for (const entry of parsedFeatured) {
      const key = agentDestinationKey(entry.name, entry.source);
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          kind: "agent",
          title: entry.name,
          subtitle: entry.source ?? "Local",
          agent: entry.name,
          ...entry.source ? { source: entry.source } : {},
          starred: true,
          featuredRank: entry.rank,
          running: false
        });
      }
    }
    const rooms = [];
    const addRooms = (list, source) => {
      for (const room of list) {
        const roomId = room.id?.trim();
        if (!roomId || room.hidden)
          continue;
        const key = customDestinationKey(roomId, source);
        const participants = (room.participants ?? []).map((p) => (p.label || p.id || "").trim()).filter(Boolean).slice(0, 3).join(", ");
        rooms.push({
          key,
          kind: "custom",
          title: oneLine(room.title) || participants || "Custom chat",
          subtitle: source ? `${source} · ${participants || "Chat room"}` : participants || "Chat room",
          roomId,
          ...source ? { source } : {},
          starred: true,
          running: Boolean(room.running_agents && room.running_agents.length > 0),
          lastActivity: room.updated_at ?? 0
        });
      }
    };
    if (localRoomsJson && Array.isArray(localRoomsJson.rooms)) {
      addRooms(localRoomsJson.rooms, undefined);
    }
    for (const [source, bundle] of remoteMeta.entries()) {
      addRooms(bundle.rooms, source);
    }
    rooms.sort((a, b) => Number(b.running) - Number(a.running) || (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
    const agents = Array.from(byKey.values());
    const featured = agents.filter((a) => a.featuredRank !== undefined).sort((a, b) => (a.featuredRank ?? 0) - (b.featuredRank ?? 0));
    const otherStarred = agents.filter((a) => a.featuredRank === undefined && a.starred).sort((a, b) => Number(b.running) - Number(a.running) || a.title.localeCompare(b.title));
    const remaining = agents.filter((a) => !a.starred).sort((a, b) => Number(b.running) - Number(a.running) || a.title.localeCompare(b.title));
    const destinations = [...featured, ...otherStarred, ...rooms, ...remaining];
    if (destinations.length === 0) {
      throw new Error("No ADI agents or chats found. Configure an agent in ADI first.");
    }
    return { baseUrl: clean, destinations };
  }
  async function fetchAgentChats(baseUrl, agent, source, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/runs", source), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: agent, limit: 30 })
    });
    if (!res.ok) {
      throw new Error(`Could not load chats for ${agent}: ${await readErrorMessage(res)}`);
    }
    const json = asRecord(await res.json());
    const rawRuns = Array.isArray(json.runs) ? json.runs : [];
    const chats = rawRuns.filter((run) => Boolean(run.run_id?.trim()) && !run.hidden).map((run) => {
      const runId = run.run_id.trim();
      const title = oneLine(run.title) || oneLine(run.agent_title) || oneLine(run.message) || "Untitled chat";
      return {
        key: `thread:${runId}`,
        kind: "thread",
        title,
        runId,
        running: Boolean(run.running),
        starred: Boolean(run.starred),
        lastActivity: run.last_activity ?? run.started_at ?? 0
      };
    }).sort((a, b) => Number(b.running) - Number(a.running) || Number(b.starred) - Number(a.starred) || b.lastActivity - a.lastActivity);
    return { chats };
  }
  function formatCaptureTargetLine(meta) {
    if (meta.kind === "area" || meta.selector === "region" || meta.selector === "area") {
      return `Area: ${meta.width}×${meta.height}`;
    }
    if (meta.selector) {
      return `Element: \`${meta.selector}\` (${meta.width}×${meta.height})`;
    }
    return null;
  }
  function buildChatMessage(note, meta) {
    const parts = [];
    const trimmedNote = note.trim();
    if (trimmedNote) {
      parts.push(trimmedNote);
    }
    const contextLines = [];
    if (meta.url)
      contextLines.push(`Page: ${meta.url}`);
    const targetLine = formatCaptureTargetLine(meta);
    if (targetLine) {
      contextLines.push(targetLine);
    }
    if (contextLines.length > 0) {
      parts.push(contextLines.join(`
`));
    }
    if (parts.length === 0) {
      return "Captured screenshot from page.";
    }
    return parts.join(`

`);
  }
  async function readErrorMessage(res) {
    try {
      const text = await res.text();
      try {
        const parsed = JSON.parse(text);
        if (parsed.error)
          return parsed.error;
        if (parsed.message)
          return parsed.message;
      } catch {}
      return text.trim() || `HTTP ${res.status}`;
    } catch {
      return `HTTP ${res.status}`;
    }
  }
  async function uploadAttachment(baseUrl, imageDataUrl, filename, source, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const raw = dataUrlToBytes(imageDataUrl);
    const body = new Uint8Array(raw.byteLength);
    body.set(raw);
    const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/attachment", source), {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-Adi-Filename": filename
      },
      body
    });
    if (!res.ok) {
      throw new Error(`Upload failed: ${await readErrorMessage(res)}`);
    }
    const data = await res.json();
    if (!data.id) {
      throw new Error("ADI did not return an attachment id");
    }
    return data.id;
  }
  function appendNodeQuery(path, source) {
    if (!source?.trim())
      return path;
    const sep = path.includes("?") ? "&" : "?";
    return `${path}${sep}node=${encodeURIComponent(source.trim())}`;
  }
  async function deliverToChat(baseUrl, request, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const { target } = request;
    const source = target.source;
    const attachmentId = await uploadAttachment(clean, request.imageDataUrl, request.filename, source, fetchImpl);
    const message = buildChatMessage(request.note, request.meta);
    if (target.kind === "thread" && target.agent && target.runId) {
      const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/run/reply", source), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: target.agent,
          run_id: target.runId,
          message,
          attachments: [attachmentId]
        })
      });
      if (!res.ok) {
        throw new Error(`Could not reply to chat: ${await readErrorMessage(res)}`);
      }
      const chatPath = appendNodeQuery(`/chats/${encodeURIComponent(target.runId)}`, source);
      return {
        chatPath,
        chatUrl: `${clean || window.location.origin}${chatPath}`,
        attachmentId,
        runId: target.runId
      };
    }
    if (target.kind === "custom" && target.roomId) {
      const res = await fetchImpl(scopedApiUrl(clean, "/api/custom-chats/message", source), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: target.roomId,
          text: message,
          attachments: [attachmentId]
        })
      });
      if (!res.ok) {
        throw new Error(`Could not send to chat room: ${await readErrorMessage(res)}`);
      }
      const chatPath = appendNodeQuery(`/chats/custom/${encodeURIComponent(target.roomId)}`, source);
      return {
        chatPath,
        chatUrl: `${clean || window.location.origin}${chatPath}`,
        attachmentId,
        roomId: target.roomId
      };
    }
    if (target.kind === "agent" && target.agent) {
      const res = await fetchImpl(scopedApiUrl(clean, "/api/agents/run", source), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: target.agent,
          message,
          attachments: [attachmentId],
          launched_by: "human"
        })
      });
      if (!res.ok) {
        throw new Error(`Could not start agent chat: ${await readErrorMessage(res)}`);
      }
      const data = await res.json();
      const runId = data.run_id?.trim();
      const rawPath = runId ? `/chats/${encodeURIComponent(runId)}` : `/chats?agent=${encodeURIComponent(target.agent)}`;
      const chatPath = appendNodeQuery(rawPath, source);
      return {
        chatPath,
        chatUrl: `${clean || window.location.origin}${chatPath}`,
        attachmentId,
        runId
      };
    }
    throw new Error("Invalid ADI chat target");
  }
  function buildProjectPathLabel(project, byId) {
    const parts = [];
    const seen = new Set;
    let current = project;
    while (current) {
      const id = current.id?.trim() ?? "";
      if (id && seen.has(id))
        break;
      if (id)
        seen.add(id);
      const label = (current.name || current.id || "").trim();
      if (label)
        parts.unshift(label);
      const parentId = current.parent?.trim();
      current = parentId ? byId.get(parentId) : undefined;
    }
    return parts.join(" / ");
  }
  async function fetchTaskCreateContext(baseUrl, source, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const normalizedSource = source?.trim() || undefined;
    const [fleetJson, configJson, projectsJson, agentsJson] = await Promise.all([
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/fleet"), { method: "GET" }, fetchImpl, 2500),
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/user/me/config"), { method: "GET" }, fetchImpl, 2500),
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/projects", normalizedSource), { method: "GET" }, fetchImpl, 3000),
      fetchJsonWithTimeout(scopedApiUrl(clean, "/api/agents", normalizedSource), { method: "GET" }, fetchImpl, 3000)
    ]);
    if (!projectsJson && !agentsJson) {
      throw new Error(normalizedSource ? `Could not reach ${normalizedSource} to load projects and agents.` : "Could not reach ADI to load projects and agents.");
    }
    const machines = [];
    if (fleetJson && Array.isArray(fleetJson.nodes)) {
      const seen = new Set;
      for (const node of fleetJson.nodes) {
        const petname = node.petname?.trim();
        if (!petname || seen.has(petname))
          continue;
        if (node.source === false)
          continue;
        if (Array.isArray(node.grants) && !node.grants.includes("http:app"))
          continue;
        seen.add(petname);
        machines.push({
          source: petname,
          label: (node.nickname?.trim() || petname).trim()
        });
      }
      machines.sort((a, b) => a.label.localeCompare(b.label));
    }
    const rawProjects = projectsJson && Array.isArray(projectsJson.projects) ? projectsJson.projects : [];
    const projectById = new Map;
    for (const project of rawProjects) {
      if (project.id?.trim())
        projectById.set(project.id.trim(), project);
    }
    const projects = rawProjects.filter((p) => Boolean(p.id?.trim()) && p.archived_at == null).map((p) => {
      const id = p.id.trim();
      const label = (p.name?.trim() || id).trim();
      const pathLabel = buildProjectPathLabel(p, projectById) || label;
      return { id, label, pathLabel };
    }).sort((a, b) => a.pathLabel.localeCompare(b.pathLabel));
    const rawFeatured = Array.isArray(configJson?.featured_agents) ? configJson.featured_agents : [];
    const featuredRank = new Map;
    for (const raw of rawFeatured) {
      const parsed = parseFeaturedAgentId(raw);
      if (!parsed)
        continue;
      if ((parsed.source ?? undefined) !== normalizedSource)
        continue;
      if (!featuredRank.has(parsed.name)) {
        featuredRank.set(parsed.name, featuredRank.size);
      }
    }
    const rawAgents = agentsJson && Array.isArray(agentsJson.agents) ? agentsJson.agents : [];
    const assignees = rawAgents.filter((a) => Boolean(a.name?.trim()) && a.runnable !== false && a.caps?.answerable !== false).map((a) => {
      const name = a.name.trim();
      const label = (a.display_name || a.displayName || name).trim();
      const starred = featuredRank.has(name) || Boolean(a.starred);
      return { name, label, starred };
    }).sort((a, b) => {
      const rankA = featuredRank.get(a.name);
      const rankB = featuredRank.get(b.name);
      if (rankA !== undefined && rankB !== undefined)
        return rankA - rankB;
      if (rankA !== undefined)
        return -1;
      if (rankB !== undefined)
        return 1;
      return Number(b.starred) - Number(a.starred) || a.label.localeCompare(b.label);
    });
    return { baseUrl: clean, machines, projects, assignees };
  }
  function buildTaskDetails(note, attachmentId, meta) {
    const parts = [];
    const trimmedNote = note.trim();
    if (trimmedNote) {
      parts.push(trimmedNote);
    }
    parts.push(`![Captured screenshot](/api/agents/attachment/${encodeURIComponent(attachmentId)})`);
    const contextLines = [];
    if (meta.url)
      contextLines.push(`Page: ${meta.url}`);
    const targetLine = formatCaptureTargetLine(meta);
    if (targetLine) {
      contextLines.push(targetLine);
    }
    if (contextLines.length > 0) {
      parts.push(contextLines.join(`
`));
    }
    return parts.join(`

`);
  }
  async function createTaskFromCapture(baseUrl, request, fetchImpl = fetch) {
    const clean = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    const title = request.title.trim();
    if (!title) {
      throw new Error("Task title is required");
    }
    const source = request.source?.trim() || undefined;
    const project = request.project?.trim() || undefined;
    const assignee = request.assignee?.trim() || undefined;
    const tag = request.tag?.trim() || undefined;
    const attachmentId = await uploadAttachment(clean, request.imageDataUrl, request.filename, source, fetchImpl);
    const details = buildTaskDetails(request.details, attachmentId, request.meta);
    const payload = { title, details };
    if (project)
      payload.project = project;
    if (assignee)
      payload.assignee = assignee;
    if (tag)
      payload.tag = tag;
    const res = await fetchImpl(scopedApiUrl(clean, "/api/tasks/create", source), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      throw new Error(`Could not create task: ${await readErrorMessage(res)}`);
    }
    const data = asRecord(await res.json());
    const rows = Array.isArray(data.tasks) ? data.tasks : [];
    const attachmentNeedle = `/api/agents/attachment/${encodeURIComponent(attachmentId)}`;
    let created;
    for (let i = rows.length - 1;i >= 0; i -= 1) {
      if (rows[i].details?.includes(attachmentNeedle)) {
        created = rows[i];
        break;
      }
    }
    if (!created) {
      for (let i = rows.length - 1;i >= 0; i -= 1) {
        const row = rows[i];
        if (row.title === title && (!project || row.project === project)) {
          created = row;
          break;
        }
      }
    }
    const taskId = created?.id?.trim() || undefined;
    const rawPath = taskId ? `/tasks/${encodeURIComponent(taskId)}` : "/tasks";
    const taskPath = appendNodeQuery(rawPath, source);
    const origin = clean || (typeof window !== "undefined" ? window.location.origin : "");
    return {
      taskId,
      taskPath,
      taskUrl: `${origin}${taskPath}`,
      attachmentId,
      title,
      ...source ? { source } : {}
    };
  }

  // src/shared/icons.ts
  var ICON_PATHS = {
    "arrow-up": '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
    bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
    camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    "external-link": '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    "list-tree": '<path d="M8 5h13"/><path d="M13 12h8"/><path d="M13 19h8"/><path d="M3 10a2 2 0 0 0 2 2h3"/><path d="M3 5v12a2 2 0 0 0 2 2h3"/>',
    "message-square": '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    "refresh-cw": '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    "square-dashed-mouse-pointer": '<path d="M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z"/><path d="M5 3a2 2 0 0 0-2 2"/><path d="M19 3a2 2 0 0 1 2 2"/><path d="M5 21a2 2 0 0 1-2-2"/><path d="M9 3h1"/><path d="M9 21h2"/><path d="M14 3h1"/><path d="M3 9v1"/><path d="M21 9v2"/><path d="M3 14v1"/>',
    star: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'
  };
  function iconSvg(name, size = 16) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
  }

  // src/shared/modal.ts
  var NEW_CHAT_KEY = "__new__";
  function formatRelativeAge(timestampMs) {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0)
      return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
    if (diffSec < 60)
      return "now";
    const mins = Math.floor(diffSec / 60);
    if (mins < 60)
      return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24)
      return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 14)
      return `${days}d`;
    try {
      return new Date(timestampMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch {
      return "";
    }
  }
  function openCaptureModal(shadow, image, bridge, callbacks) {
    const scrim = document.createElement("div");
    scrim.className = "scrim";
    scrim.setAttribute("role", "dialog");
    scrim.setAttribute("aria-modal", "true");
    scrim.setAttribute("aria-label", "Captured screenshot");
    const dialog = document.createElement("div");
    dialog.className = "dialog";
    const head = document.createElement("div");
    head.className = "dialog-head";
    const titleWrap = document.createElement("div");
    const title = document.createElement("h2");
    title.className = "dialog-title";
    title.innerHTML = `${iconSvg("camera", 16)}<span>Capture</span>`;
    const metaLine = document.createElement("div");
    metaLine.className = "dialog-meta";
    metaLine.textContent = `${image.width} × ${image.height} · ${formatBytes(image.bytes)}`;
    titleWrap.append(title, metaLine);
    const headActions = document.createElement("div");
    headActions.className = "dialog-head-actions";
    const retakeBtn = document.createElement("button");
    retakeBtn.type = "button";
    retakeBtn.className = "btn quiet";
    retakeBtn.innerHTML = `${iconSvg("crop", 14)}<span>Retake</span>`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn quiet icon-only";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.innerHTML = iconSvg("x", 16);
    headActions.append(retakeBtn, closeBtn);
    head.append(titleWrap, headActions);
    const body = document.createElement("div");
    body.className = "dialog-body";
    const previewFrame = document.createElement("div");
    previewFrame.className = "preview-frame";
    const isAreaCapture = image.meta.kind === "area" || image.meta.selector === "region" || image.meta.selector === "area";
    const previewStage = document.createElement("div");
    previewStage.className = "preview-stage";
    const img = document.createElement("img");
    img.src = image.dataUrl;
    img.alt = isAreaCapture ? "Captured area screenshot" : "Captured element screenshot";
    previewStage.appendChild(img);
    const previewFoot = document.createElement("div");
    previewFoot.className = "preview-foot";
    const selectorEl = document.createElement("span");
    selectorEl.className = isAreaCapture ? "preview-selector is-area" : "preview-selector";
    selectorEl.textContent = isAreaCapture ? "Selected area" : image.meta.selector;
    selectorEl.title = isAreaCapture ? "Selected area" : image.meta.selector;
    const quickActions = document.createElement("div");
    quickActions.className = "quick-actions";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn";
    copyBtn.innerHTML = `${iconSvg("copy", 14)}<span>Copy image</span>`;
    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "btn quiet";
    downloadBtn.innerHTML = `${iconSvg("download", 14)}<span>Save PNG</span>`;
    quickActions.append(copyBtn, downloadBtn);
    previewFoot.append(selectorEl, quickActions);
    previewFrame.append(previewStage, previewFoot);
    const modeSwitch = document.createElement("div");
    modeSwitch.className = "seg-control";
    modeSwitch.setAttribute("role", "tablist");
    modeSwitch.setAttribute("aria-label", "Capture action");
    const taskModeBtn = document.createElement("button");
    taskModeBtn.type = "button";
    taskModeBtn.className = "seg-btn";
    taskModeBtn.setAttribute("role", "tab");
    taskModeBtn.setAttribute("aria-selected", "true");
    taskModeBtn.innerHTML = `${iconSvg("list-tree", 14)}<span>Create task</span>`;
    const chatModeBtn = document.createElement("button");
    chatModeBtn.type = "button";
    chatModeBtn.className = "seg-btn";
    chatModeBtn.setAttribute("role", "tab");
    chatModeBtn.setAttribute("aria-selected", "false");
    chatModeBtn.innerHTML = `${iconSvg("message-square", 14)}<span>Send to chat</span>`;
    modeSwitch.append(taskModeBtn, chatModeBtn);
    const taskPanel = document.createElement("div");
    taskPanel.className = "mode-panel";
    taskPanel.setAttribute("role", "tabpanel");
    taskPanel.setAttribute("aria-label", "Create task");
    const taskTitleGroup = document.createElement("div");
    taskTitleGroup.className = "field-group";
    const taskTitleHeader = document.createElement("div");
    taskTitleHeader.className = "section-label";
    const taskTitleLabel = document.createElement("label");
    taskTitleLabel.textContent = "Title";
    const taskRefreshBtn = document.createElement("button");
    taskRefreshBtn.type = "button";
    taskRefreshBtn.className = "btn quiet";
    taskRefreshBtn.style.padding = "2px 6px";
    taskRefreshBtn.style.fontSize = "12px";
    taskRefreshBtn.innerHTML = `${iconSvg("refresh-cw", 14)}<span>Refresh</span>`;
    taskTitleHeader.append(taskTitleLabel, taskRefreshBtn);
    const taskTitleInput = document.createElement("input");
    taskTitleInput.type = "text";
    taskTitleInput.className = "input";
    taskTitleInput.placeholder = "What needs to be done?";
    taskTitleInput.setAttribute("aria-label", "Task title");
    taskTitleGroup.append(taskTitleHeader, taskTitleInput);
    const taskErrorBanner = document.createElement("div");
    taskErrorBanner.className = "inline-error";
    taskErrorBanner.style.display = "none";
    const taskMetaRow1 = document.createElement("div");
    taskMetaRow1.className = "field-row";
    const machineGroup = document.createElement("div");
    machineGroup.className = "field-group";
    machineGroup.style.display = "none";
    const machineLabel = document.createElement("label");
    machineLabel.className = "section-label";
    machineLabel.textContent = "Machine";
    const machineSelect = document.createElement("select");
    machineSelect.className = "select";
    machineSelect.setAttribute("aria-label", "Machine");
    machineGroup.append(machineLabel, machineSelect);
    const projectGroup = document.createElement("div");
    projectGroup.className = "field-group";
    const projectLabel = document.createElement("label");
    projectLabel.className = "section-label";
    projectLabel.textContent = "Project";
    const projectSelect = document.createElement("select");
    projectSelect.className = "select";
    projectSelect.setAttribute("aria-label", "Project");
    projectGroup.append(projectLabel, projectSelect);
    const assigneeGroup = document.createElement("div");
    assigneeGroup.className = "field-group";
    const assigneeLabel = document.createElement("label");
    assigneeLabel.className = "section-label";
    assigneeLabel.textContent = "Assignee";
    const assigneeSelect = document.createElement("select");
    assigneeSelect.className = "select";
    assigneeSelect.setAttribute("aria-label", "Assignee");
    assigneeGroup.append(assigneeLabel, assigneeSelect);
    const tagGroup = document.createElement("div");
    tagGroup.className = "field-group";
    const tagLabel = document.createElement("label");
    tagLabel.className = "section-label";
    tagLabel.textContent = "Tag (optional)";
    const tagInput = document.createElement("input");
    tagInput.type = "text";
    tagInput.className = "input";
    tagInput.placeholder = "e.g. ui, bug";
    tagInput.setAttribute("aria-label", "Tag");
    tagGroup.append(tagLabel, tagInput);
    const taskMetaRow2 = document.createElement("div");
    taskMetaRow2.className = "field-row";
    taskMetaRow1.append(projectGroup, assigneeGroup);
    taskMetaRow2.className = "field-row single";
    taskMetaRow2.append(tagGroup);
    taskPanel.append(taskTitleGroup, taskErrorBanner, taskMetaRow1, taskMetaRow2);
    const chatPanel = document.createElement("div");
    chatPanel.className = "mode-panel";
    chatPanel.setAttribute("role", "tabpanel");
    chatPanel.setAttribute("aria-label", "Send to chat");
    chatPanel.style.display = "none";
    const destGroup = document.createElement("div");
    destGroup.className = "field-group";
    const destHeader = document.createElement("div");
    destHeader.className = "section-label";
    const destLabel = document.createElement("span");
    destLabel.textContent = "Agent or chat";
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn quiet";
    refreshBtn.style.padding = "2px 6px";
    refreshBtn.style.fontSize = "12px";
    refreshBtn.innerHTML = `${iconSvg("refresh-cw", 14)}<span>Refresh</span>`;
    destHeader.append(destLabel, refreshBtn);
    const searchWrap = document.createElement("div");
    searchWrap.className = "search-wrap";
    const searchIcon = document.createElement("span");
    searchIcon.className = "search-ico";
    searchIcon.innerHTML = iconSvg("search", 14);
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "input";
    searchInput.placeholder = "Filter agents and chats…";
    searchInput.setAttribute("aria-label", "Filter agents and chats");
    searchWrap.append(searchIcon, searchInput);
    const destList = document.createElement("div");
    destList.className = "target-list";
    destList.setAttribute("role", "listbox");
    destList.setAttribute("aria-label", "ADI agent or chat room");
    destGroup.append(destHeader, searchWrap, destList);
    const chatGroup = document.createElement("div");
    chatGroup.className = "field-group";
    chatGroup.style.display = "none";
    const chatHeader = document.createElement("div");
    chatHeader.className = "section-label";
    const chatLabel = document.createElement("span");
    chatLabel.textContent = "Chat";
    const newChatQuickBtn = document.createElement("button");
    newChatQuickBtn.type = "button";
    newChatQuickBtn.className = "btn quiet";
    newChatQuickBtn.style.padding = "2px 6px";
    newChatQuickBtn.style.fontSize = "12px";
    newChatQuickBtn.innerHTML = `${iconSvg("plus", 14)}<span>New chat</span>`;
    chatHeader.append(chatLabel, newChatQuickBtn);
    const chatList = document.createElement("div");
    chatList.className = "chat-list";
    chatList.setAttribute("role", "listbox");
    chatList.setAttribute("aria-label", "Agent chat thread");
    chatGroup.append(chatHeader, chatList);
    chatPanel.append(destGroup, chatGroup);
    const noteGroup = document.createElement("div");
    noteGroup.className = "field-group";
    const noteLabelRow = document.createElement("div");
    noteLabelRow.className = "section-label";
    const noteLabelText = document.createElement("span");
    noteLabelText.textContent = "Details (optional)";
    const noteHint = document.createElement("span");
    noteHint.className = "section-hint";
    noteHint.textContent = isAreaCapture ? "Screenshot & area attached" : "Screenshot & element attached";
    noteLabelRow.append(noteLabelText, noteHint);
    const noteInput = document.createElement("textarea");
    noteInput.className = "textarea";
    noteInput.placeholder = "Add context, expected behavior, or instructions…";
    noteGroup.append(noteLabelRow, noteInput);
    const statusWrap = document.createElement("div");
    statusWrap.style.display = "none";
    body.append(previewFrame, modeSwitch, taskPanel, chatPanel, noteGroup, statusWrap);
    const foot = document.createElement("div");
    foot.className = "dialog-foot";
    const cancelFootBtn = document.createElement("button");
    cancelFootBtn.type = "button";
    cancelFootBtn.className = "btn quiet";
    cancelFootBtn.textContent = "Close";
    const submitBtn = document.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = "btn primary";
    submitBtn.disabled = true;
    submitBtn.innerHTML = `${iconSvg("plus", 16)}<span>Create task</span>`;
    foot.append(cancelFootBtn, submitBtn);
    dialog.append(head, body, foot);
    scrim.appendChild(dialog);
    shadow.appendChild(scrim);
    let closed = false;
    let mode = "task";
    const taskContextCache = new Map;
    let taskDefaults = {};
    let selectedTaskSource = "";
    let selectedTaskProject = "";
    let selectedTaskAssignee = "";
    let loadingTaskContext = false;
    let taskContextError = null;
    let knownMachines = [];
    let creatingTask = false;
    let chatLoadedOnce = false;
    let destinations = [];
    let selectedDestKey = null;
    let loadingDests = false;
    let destError = null;
    const chatsCache = new Map;
    let loadingChatsForKey = null;
    let chatError = null;
    let selectedChatKey = NEW_CHAT_KEY;
    let sendingChat = false;
    let sentResult = null;
    function selectedDestination() {
      return destinations.find((d) => d.key === selectedDestKey);
    }
    function currentAgentChats() {
      const dest = selectedDestination();
      if (!dest || dest.kind !== "agent")
        return [];
      return chatsCache.get(dest.key) ?? [];
    }
    function resolveSendTarget() {
      const dest = selectedDestination();
      if (!dest)
        return null;
      if (dest.kind === "custom" && dest.roomId) {
        return {
          key: dest.key,
          kind: "custom",
          title: dest.title,
          subtitle: dest.subtitle,
          roomId: dest.roomId,
          source: dest.source
        };
      }
      if (dest.kind === "agent" && dest.agent) {
        if (selectedChatKey !== NEW_CHAT_KEY) {
          const chosen = currentAgentChats().find((c) => c.key === selectedChatKey);
          if (chosen?.runId) {
            return {
              key: `${dest.key}:${chosen.runId}`,
              kind: "thread",
              title: chosen.title,
              subtitle: dest.title,
              agent: dest.agent,
              runId: chosen.runId,
              source: dest.source
            };
          }
        }
        return {
          key: `${dest.key}:new`,
          kind: "agent",
          title: dest.title,
          subtitle: "New chat",
          agent: dest.agent,
          source: dest.source
        };
      }
      return null;
    }
    function showStatus(kind, message, action) {
      statusWrap.style.display = "block";
      statusWrap.innerHTML = "";
      const line = document.createElement("div");
      line.className = `status-line ${kind}`;
      const left = document.createElement("div");
      left.className = "status-left";
      const dot = document.createElement("span");
      dot.className = kind === "ok" ? "dot-ok" : "dot-err";
      const text = document.createElement("span");
      text.textContent = message;
      left.append(dot, text);
      line.appendChild(left);
      if (action) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn";
        btn.innerHTML = `<span>${action.label}</span>${iconSvg("external-link", 14)}`;
        btn.addEventListener("click", action.onClick);
        line.appendChild(btn);
      }
      statusWrap.appendChild(line);
    }
    function updatePrimaryButton() {
      if (mode === "task") {
        const hasTitle = taskTitleInput.value.trim().length > 0;
        submitBtn.disabled = creatingTask || !hasTitle;
        if (creatingTask) {
          submitBtn.innerHTML = `<span>Creating…</span>`;
        } else {
          submitBtn.innerHTML = `${iconSvg("plus", 16)}<span>Create task</span>`;
        }
        return;
      }
      const dest = selectedDestination();
      const target = resolveSendTarget();
      const waitingChats = dest?.kind === "agent" && loadingChatsForKey === dest.key;
      submitBtn.disabled = sendingChat || loadingDests || waitingChats || !target;
      if (sendingChat) {
        submitBtn.innerHTML = `<span>Sending…</span>`;
      } else if (sentResult) {
        submitBtn.innerHTML = `${iconSvg("check", 16)}<span>Send again</span>`;
      } else if (target?.kind === "agent") {
        submitBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Start new chat</span>`;
      } else {
        submitBtn.innerHTML = `${iconSvg("arrow-up", 16)}<span>Send to ADI chat</span>`;
      }
    }
    function layoutTaskMetadata() {
      const hasMachines = knownMachines.length > 0;
      taskMetaRow1.innerHTML = "";
      taskMetaRow2.innerHTML = "";
      if (hasMachines) {
        machineGroup.style.display = "flex";
        taskMetaRow1.className = "field-row";
        taskMetaRow1.append(machineGroup, projectGroup);
        taskMetaRow2.className = "field-row";
        taskMetaRow2.append(assigneeGroup, tagGroup);
      } else {
        machineGroup.style.display = "none";
        taskMetaRow1.className = "field-row";
        taskMetaRow1.append(projectGroup, assigneeGroup);
        taskMetaRow2.className = "field-row single";
        taskMetaRow2.append(tagGroup);
      }
    }
    function persistTaskDefaults() {
      const nextProjectBySource = { ...taskDefaults.projectBySource ?? {} };
      if (selectedTaskProject) {
        nextProjectBySource[selectedTaskSource] = selectedTaskProject;
      } else {
        delete nextProjectBySource[selectedTaskSource];
      }
      taskDefaults = {
        ...selectedTaskSource ? { source: selectedTaskSource } : {},
        projectBySource: nextProjectBySource
      };
      bridge.setLastTaskDefaults?.(taskDefaults).catch(() => {});
    }
    function renderTaskSelectors() {
      layoutTaskMetadata();
      machineSelect.innerHTML = "";
      const localOpt = document.createElement("option");
      localOpt.value = "";
      localOpt.textContent = "This machine";
      machineSelect.appendChild(localOpt);
      for (const m of knownMachines) {
        if (!m.source)
          continue;
        const opt = document.createElement("option");
        opt.value = m.source;
        opt.textContent = m.label;
        machineSelect.appendChild(opt);
      }
      if (selectedTaskSource && !knownMachines.some((m) => m.source === selectedTaskSource)) {
        const opt = document.createElement("option");
        opt.value = selectedTaskSource;
        opt.textContent = selectedTaskSource;
        machineSelect.appendChild(opt);
      }
      machineSelect.value = selectedTaskSource;
      const ctx = taskContextCache.get(selectedTaskSource);
      projectSelect.innerHTML = "";
      projectSelect.disabled = loadingTaskContext && !ctx;
      const noProjOpt = document.createElement("option");
      noProjOpt.value = "";
      noProjOpt.textContent = loadingTaskContext && !ctx ? "Loading projects…" : "No project";
      projectSelect.appendChild(noProjOpt);
      if (ctx) {
        for (const proj of ctx.projects) {
          const opt = document.createElement("option");
          opt.value = proj.id;
          opt.textContent = proj.pathLabel;
          projectSelect.appendChild(opt);
        }
        if (selectedTaskProject && !ctx.projects.some((p) => p.id === selectedTaskProject)) {
          selectedTaskProject = "";
        }
        projectSelect.value = selectedTaskProject;
      }
      assigneeSelect.innerHTML = "";
      assigneeSelect.disabled = loadingTaskContext && !ctx;
      const unassignedOpt = document.createElement("option");
      unassignedOpt.value = "";
      unassignedOpt.textContent = loadingTaskContext && !ctx ? "Loading agents…" : "Unassigned";
      assigneeSelect.appendChild(unassignedOpt);
      if (ctx) {
        for (const agent of ctx.assignees) {
          const opt = document.createElement("option");
          opt.value = agent.name;
          opt.textContent = agent.label !== agent.name ? `${agent.label} (${agent.name})` : agent.label;
          assigneeSelect.appendChild(opt);
        }
        if (selectedTaskAssignee && !ctx.assignees.some((a) => a.name === selectedTaskAssignee)) {
          selectedTaskAssignee = "";
        }
        assigneeSelect.value = selectedTaskAssignee;
      }
      if (taskContextError) {
        taskErrorBanner.style.display = "flex";
        taskErrorBanner.innerHTML = "";
        const left = document.createElement("div");
        left.className = "status-left";
        const dot = document.createElement("span");
        dot.className = "dot-err";
        const msg = document.createElement("span");
        msg.textContent = taskContextError;
        left.append(dot, msg);
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn";
        retry.style.padding = "4px 10px";
        retry.style.fontSize = "12px";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => void loadTaskContext(selectedTaskSource, true));
        taskErrorBanner.append(left, retry);
      } else {
        taskErrorBanner.style.display = "none";
        taskErrorBanner.innerHTML = "";
      }
      updatePrimaryButton();
    }
    async function loadTaskContext(sourceKey, force = false) {
      if (!force && taskContextCache.has(sourceKey)) {
        loadingTaskContext = false;
        taskContextError = null;
        const savedProj = taskDefaults.projectBySource?.[sourceKey] ?? "";
        if (!selectedTaskProject && savedProj) {
          selectedTaskProject = savedProj;
        }
        renderTaskSelectors();
        return;
      }
      loadingTaskContext = true;
      taskContextError = null;
      renderTaskSelectors();
      try {
        const ctx = await bridge.getTaskContext(sourceKey || undefined);
        if (closed)
          return;
        taskContextCache.set(sourceKey, ctx);
        if (ctx.machines.length > 0 || knownMachines.length === 0) {
          knownMachines = ctx.machines;
        }
        if (selectedTaskSource === sourceKey) {
          loadingTaskContext = false;
          const savedProj = taskDefaults.projectBySource?.[sourceKey] ?? "";
          if (!selectedTaskProject && savedProj && ctx.projects.some((p) => p.id === savedProj)) {
            selectedTaskProject = savedProj;
          }
          renderTaskSelectors();
        }
      } catch (error) {
        if (closed)
          return;
        if (selectedTaskSource === sourceKey) {
          loadingTaskContext = false;
          taskContextError = error instanceof Error ? error.message : "Could not load ADI projects and agents";
          renderTaskSelectors();
        }
      }
    }
    async function initTaskContext() {
      try {
        const saved = await bridge.getLastTaskDefaults?.().catch(() => null);
        if (closed)
          return;
        if (saved && typeof saved === "object") {
          taskDefaults = saved;
          selectedTaskSource = saved.source?.trim() ?? "";
          selectedTaskProject = saved.projectBySource?.[selectedTaskSource] ?? "";
        }
      } catch {}
      await loadTaskContext(selectedTaskSource);
    }
    function renderChatList() {
      const dest = selectedDestination();
      if (!dest || dest.kind !== "agent") {
        chatGroup.style.display = "none";
        updatePrimaryButton();
        return;
      }
      chatGroup.style.display = "flex";
      chatLabel.textContent = `Chat · ${dest.title}`;
      chatList.innerHTML = "";
      if (loadingChatsForKey === dest.key) {
        const empty = document.createElement("div");
        empty.className = "target-empty";
        empty.textContent = "Loading chats…";
        chatList.appendChild(empty);
        updatePrimaryButton();
        return;
      }
      if (chatError) {
        const empty = document.createElement("div");
        empty.className = "target-empty";
        const msg = document.createElement("span");
        msg.textContent = chatError;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => void loadAgentChats(dest, true));
        empty.append(msg, retry);
        chatList.appendChild(empty);
        updatePrimaryButton();
        return;
      }
      const chats = chatsCache.get(dest.key) ?? [];
      const newRow = document.createElement("button");
      newRow.type = "button";
      newRow.className = "target-item";
      newRow.setAttribute("role", "option");
      newRow.setAttribute("aria-selected", String(selectedChatKey === NEW_CHAT_KEY));
      const newIco = document.createElement("span");
      newIco.className = "ico";
      newIco.innerHTML = iconSvg("plus", 14);
      const newText = document.createElement("span");
      newText.className = "target-text";
      const newTitle = document.createElement("span");
      newTitle.className = "target-title";
      newTitle.textContent = `New chat with ${dest.title}`;
      newText.appendChild(newTitle);
      newRow.append(newIco, newText);
      newRow.addEventListener("click", () => {
        selectedChatKey = NEW_CHAT_KEY;
        renderChatList();
      });
      chatList.appendChild(newRow);
      for (const chat of chats) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "target-item";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(selectedChatKey === chat.key));
        const ico = document.createElement("span");
        ico.className = "ico";
        ico.innerHTML = iconSvg("message-square", 14);
        const textWrap = document.createElement("span");
        textWrap.className = "target-text";
        const titleRow = document.createElement("span");
        titleRow.className = "target-title";
        if (chat.running) {
          const liveDot = document.createElement("span");
          liveDot.className = "dot-live";
          titleRow.appendChild(liveDot);
        }
        const titleSpan = document.createElement("span");
        titleSpan.textContent = chat.title;
        titleRow.appendChild(titleSpan);
        textWrap.appendChild(titleRow);
        const right = document.createElement("span");
        right.className = "target-meta-right";
        if (chat.starred) {
          const star = document.createElement("span");
          star.className = "star-ico";
          star.innerHTML = iconSvg("star", 14);
          right.appendChild(star);
        }
        const age = formatRelativeAge(chat.lastActivity);
        if (age) {
          const ageSpan = document.createElement("span");
          ageSpan.textContent = age;
          right.appendChild(ageSpan);
        }
        row.append(ico, textWrap, right);
        row.addEventListener("click", () => {
          selectedChatKey = chat.key;
          renderChatList();
        });
        chatList.appendChild(row);
      }
      updatePrimaryButton();
    }
    async function loadAgentChats(dest, force = false) {
      if (dest.kind !== "agent" || !dest.agent) {
        renderChatList();
        return;
      }
      if (!force && chatsCache.has(dest.key)) {
        const cached = chatsCache.get(dest.key) ?? [];
        selectedChatKey = cached.length > 0 ? cached[0].key : NEW_CHAT_KEY;
        chatError = null;
        renderChatList();
        return;
      }
      loadingChatsForKey = dest.key;
      chatError = null;
      renderChatList();
      try {
        const res = await bridge.listAgentChats(dest.agent, dest.source);
        if (closed)
          return;
        chatsCache.set(dest.key, res.chats);
        if (selectedDestKey === dest.key) {
          loadingChatsForKey = null;
          selectedChatKey = res.chats.length > 0 ? res.chats[0].key : NEW_CHAT_KEY;
          renderChatList();
        }
      } catch (error) {
        if (closed)
          return;
        if (selectedDestKey === dest.key) {
          loadingChatsForKey = null;
          chatError = error instanceof Error ? error.message : "Could not load chats";
          selectedChatKey = NEW_CHAT_KEY;
          renderChatList();
        }
      }
    }
    function selectDestination(dest) {
      selectedDestKey = dest.key;
      bridge.setLastDestinationKey?.(dest.key).catch(() => {});
      renderDestinations();
      if (dest.kind === "agent") {
        loadAgentChats(dest);
      } else {
        chatError = null;
        loadingChatsForKey = null;
        renderChatList();
      }
    }
    function renderDestinations() {
      destList.innerHTML = "";
      if (loadingDests) {
        const empty = document.createElement("div");
        empty.className = "target-empty";
        empty.textContent = "Loading ADI agents and chats…";
        destList.appendChild(empty);
        updatePrimaryButton();
        return;
      }
      if (destError) {
        const empty = document.createElement("div");
        empty.className = "target-empty";
        const msg = document.createElement("span");
        msg.textContent = destError;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => void loadDestinations(true));
        empty.append(msg, retry);
        destList.appendChild(empty);
        updatePrimaryButton();
        return;
      }
      const query = searchInput.value.trim().toLowerCase();
      const filtered = query ? destinations.filter((d) => d.title.toLowerCase().includes(query) || d.subtitle.toLowerCase().includes(query) || (d.agent?.toLowerCase().includes(query) ?? false) || (d.source?.toLowerCase().includes(query) ?? false)) : destinations;
      if (filtered.length === 0) {
        const empty = document.createElement("div");
        empty.className = "target-empty";
        empty.textContent = query ? "No matching agents or chats." : "No agents available.";
        destList.appendChild(empty);
        updatePrimaryButton();
        return;
      }
      const starredAgents = filtered.filter((d) => d.kind === "agent" && d.starred);
      const customChats = filtered.filter((d) => d.kind === "custom");
      const otherAgents = filtered.filter((d) => d.kind === "agent" && !d.starred);
      const appendGroup = (heading, items) => {
        if (items.length === 0)
          return;
        const label = document.createElement("div");
        label.className = "target-group-label";
        label.textContent = heading;
        destList.appendChild(label);
        for (const item of items) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "target-item";
          row.setAttribute("role", "option");
          row.setAttribute("aria-selected", String(item.key === selectedDestKey));
          const ico = document.createElement("span");
          ico.className = "ico";
          ico.innerHTML = iconSvg(item.kind === "custom" ? "users" : "bot", 14);
          const textWrap = document.createElement("span");
          textWrap.className = "target-text";
          const titleRow = document.createElement("span");
          titleRow.className = "target-title";
          if (item.running) {
            const liveDot = document.createElement("span");
            liveDot.className = "dot-live";
            titleRow.appendChild(liveDot);
          }
          const titleText = document.createElement("span");
          titleText.textContent = item.title;
          titleRow.appendChild(titleText);
          textWrap.appendChild(titleRow);
          if (item.kind === "custom" && item.subtitle) {
            const sub = document.createElement("span");
            sub.className = "target-sub";
            sub.textContent = item.subtitle;
            textWrap.appendChild(sub);
          }
          const right = document.createElement("span");
          right.className = "target-meta-right";
          if (item.source) {
            const pill = document.createElement("span");
            pill.className = "node-pill";
            pill.textContent = item.source;
            right.appendChild(pill);
          }
          if (item.kind === "agent" && item.starred) {
            const star = document.createElement("span");
            star.className = "star-ico";
            star.innerHTML = iconSvg("star", 14);
            right.appendChild(star);
          }
          row.append(ico, textWrap, right);
          row.addEventListener("click", () => selectDestination(item));
          destList.appendChild(row);
        }
      };
      appendGroup("Starred agents", starredAgents);
      appendGroup("Custom chats", customChats);
      appendGroup("All agents", otherAgents);
      updatePrimaryButton();
    }
    async function loadDestinations(forceRefresh = false) {
      chatLoadedOnce = true;
      loadingDests = true;
      destError = null;
      if (forceRefresh)
        chatsCache.clear();
      renderDestinations();
      try {
        const [res, lastKey] = await Promise.all([
          bridge.listDestinations(),
          bridge.getLastDestinationKey?.().catch(() => null) ?? Promise.resolve(null)
        ]);
        if (closed)
          return;
        destinations = res.destinations;
        const initial = (lastKey && destinations.find((d) => d.key === lastKey)) ?? (selectedDestKey && destinations.find((d) => d.key === selectedDestKey)) ?? destinations[0];
        loadingDests = false;
        if (initial) {
          selectedDestKey = initial.key;
          renderDestinations();
          if (initial.kind === "agent") {
            loadAgentChats(initial, forceRefresh);
          } else {
            renderChatList();
          }
        } else {
          renderDestinations();
        }
      } catch (error) {
        if (closed)
          return;
        loadingDests = false;
        destError = error instanceof Error ? error.message : "Could not load ADI agents";
        renderDestinations();
      }
    }
    function setMode(nextMode) {
      mode = nextMode;
      const isTask = mode === "task";
      taskModeBtn.setAttribute("aria-selected", String(isTask));
      chatModeBtn.setAttribute("aria-selected", String(!isTask));
      taskPanel.style.display = isTask ? "flex" : "none";
      chatPanel.style.display = isTask ? "none" : "flex";
      noteLabelText.textContent = isTask ? "Details (optional)" : "Note (optional)";
      noteInput.placeholder = isTask ? "Add context, expected behavior, or instructions…" : "Add instructions or context for ADI…";
      if (!isTask && !chatLoadedOnce) {
        loadDestinations();
      }
      if (isTask && !taskTitleInput.value.trim()) {
        requestAnimationFrame(() => {
          if (!closed && mode === "task")
            taskTitleInput.focus();
        });
      }
      updatePrimaryButton();
    }
    async function handleCopy() {
      copyBtn.disabled = true;
      try {
        const result = bridge.copyImage ? await bridge.copyImage(image) : await copyPngToClipboardOrDownload(image.dataUrl, image.filename);
        if (closed)
          return;
        if (result.method === "clipboard") {
          copyBtn.innerHTML = `${iconSvg("check", 14)}<span>Copied</span>`;
          showStatus("ok", "Screenshot copied to clipboard.");
        } else {
          copyBtn.innerHTML = `${iconSvg("download", 14)}<span>Saved PNG</span>`;
          showStatus("ok", "Clipboard unavailable on this page — downloaded PNG instead.");
        }
        setTimeout(() => {
          if (!closed) {
            copyBtn.innerHTML = `${iconSvg("copy", 14)}<span>Copy image</span>`;
          }
        }, 2200);
      } catch (error) {
        if (closed)
          return;
        showStatus("err", error instanceof Error ? error.message : "Could not copy image");
      } finally {
        if (!closed)
          copyBtn.disabled = false;
      }
    }
    function handleDownload() {
      const blob = dataUrlToBlob(image.dataUrl, "image/png");
      triggerPngDownload(blob, image.filename);
      showStatus("ok", `Saved ${image.filename}.`);
    }
    async function handleCreateTask() {
      if (creatingTask)
        return;
      const trimmedTitle = taskTitleInput.value.trim();
      if (!trimmedTitle) {
        showStatus("err", "Enter a task title first.");
        taskTitleInput.focus();
        return;
      }
      creatingTask = true;
      updatePrimaryButton();
      try {
        const result = await bridge.createTask({
          title: trimmedTitle,
          details: noteInput.value,
          project: selectedTaskProject || undefined,
          assignee: selectedTaskAssignee || undefined,
          tag: tagInput.value.trim() || undefined,
          source: selectedTaskSource || undefined,
          imageDataUrl: image.dataUrl,
          filename: image.filename,
          meta: image.meta
        });
        if (closed)
          return;
        persistTaskDefaults();
        taskTitleInput.value = "";
        const summary = result.taskId ? `Created task ${result.taskId}.` : `Created task “${result.title}”.`;
        showStatus("ok", summary, {
          label: "Open task",
          onClick: () => {
            bridge.openTask(result);
            close();
          }
        });
      } catch (error) {
        if (closed)
          return;
        showStatus("err", error instanceof Error ? error.message : "Failed to create ADI task");
      } finally {
        if (!closed) {
          creatingTask = false;
          updatePrimaryButton();
        }
      }
    }
    async function handleSendToChat() {
      const target = resolveSendTarget();
      if (!target || sendingChat)
        return;
      sendingChat = true;
      updatePrimaryButton();
      try {
        const result = await bridge.sendToChat({
          target,
          imageDataUrl: image.dataUrl,
          filename: image.filename,
          note: noteInput.value,
          meta: image.meta
        });
        if (closed)
          return;
        sentResult = result;
        if (selectedDestKey) {
          bridge.setLastDestinationKey?.(selectedDestKey).catch(() => {});
        }
        showStatus("ok", `Sent to ${target.title}.`, {
          label: "Open chat",
          onClick: () => {
            bridge.openChat(result);
            close();
          }
        });
      } catch (error) {
        if (closed)
          return;
        showStatus("err", error instanceof Error ? error.message : "Failed to send to ADI chat");
      } finally {
        if (!closed) {
          sendingChat = false;
          updatePrimaryButton();
        }
      }
    }
    function handleSubmit() {
      if (mode === "task") {
        handleCreateTask();
      } else {
        handleSendToChat();
      }
    }
    function close() {
      if (closed)
        return;
      closed = true;
      window.removeEventListener("keydown", onKeyDown, true);
      scrim.remove();
      callbacks.onClose();
    }
    function onKeyDown(event) {
      if (closed)
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        handleSubmit();
      }
    }
    copyBtn.addEventListener("click", () => void handleCopy());
    downloadBtn.addEventListener("click", handleDownload);
    submitBtn.addEventListener("click", handleSubmit);
    taskModeBtn.addEventListener("click", () => setMode("task"));
    chatModeBtn.addEventListener("click", () => setMode("chat"));
    taskTitleInput.addEventListener("input", updatePrimaryButton);
    taskTitleInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        handleCreateTask();
      }
    });
    taskRefreshBtn.addEventListener("click", () => {
      taskContextCache.clear();
      loadTaskContext(selectedTaskSource, true);
    });
    machineSelect.addEventListener("change", () => {
      selectedTaskSource = machineSelect.value;
      selectedTaskProject = taskDefaults.projectBySource?.[selectedTaskSource] ?? "";
      selectedTaskAssignee = "";
      persistTaskDefaults();
      loadTaskContext(selectedTaskSource);
    });
    projectSelect.addEventListener("change", () => {
      selectedTaskProject = projectSelect.value;
      persistTaskDefaults();
    });
    assigneeSelect.addEventListener("change", () => {
      selectedTaskAssignee = assigneeSelect.value;
    });
    refreshBtn.addEventListener("click", () => void loadDestinations(true));
    newChatQuickBtn.addEventListener("click", () => {
      selectedChatKey = NEW_CHAT_KEY;
      renderChatList();
    });
    searchInput.addEventListener("input", renderDestinations);
    closeBtn.addEventListener("click", close);
    cancelFootBtn.addEventListener("click", close);
    retakeBtn.addEventListener("click", () => {
      if (closed)
        return;
      closed = true;
      window.removeEventListener("keydown", onKeyDown, true);
      scrim.remove();
      callbacks.onRetake();
    });
    scrim.addEventListener("click", (event) => {
      if (event.target === scrim)
        close();
    });
    window.addEventListener("keydown", onKeyDown, true);
    renderTaskSelectors();
    initTaskContext();
    requestAnimationFrame(() => {
      if (!closed && mode === "task")
        taskTitleInput.focus();
    });
    return { close };
  }

  // src/shared/overlay-styles.ts
  var OVERLAY_CSS = `
:host {
  all: initial;
  --bg-side: #101010;
  --bg: #161616;
  --bg-hover: #1B1B1B;
  --bg-raise: #1E1E1E;
  --bg-active: #232323;
  --line: rgba(255, 255, 255, .07);
  --line-strong: rgba(255, 255, 255, .13);
  --ink: #ECEAE6;
  --ink-2: #A9A6A0;
  --ink-3: #6F6C67;
  --code: #D6D3CD;
  --accent: #E8532A;
  --accent-hover: #F05F35;
  --on-accent: #FFFFFF;
  --ok: #4CB77A;
  --ok-soft: rgba(76, 183, 122, .12);
  --err: #E25C5C;
  --err-soft: rgba(226, 92, 92, .12);
  --btn: rgba(255, 255, 255, .08);
  --btn-hover: rgba(255, 255, 255, .12);
  --chip: rgba(255, 255, 255, .07);
  --scrim: rgba(0, 0, 0, .55);
  --sans: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --r-sm: 4px;
  --r: 6px;
  --r-lg: 10px;
  --r-pill: 999px;
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  color: var(--ink);
  font-feature-settings: "tnum";
  -webkit-font-smoothing: antialiased;
}

*, *::before, *::after {
  box-sizing: border-box;
}

/* ---- Picker mode -------------------------------------------------------------------- */

.picker-layer {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  cursor: crosshair;
  user-select: none;
  pointer-events: none;
}

.picker-layer.area-mode {
  pointer-events: auto;
  cursor: crosshair;
}

.picker-scrim {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, .38);
  pointer-events: none;
  display: none;
}

.picker-guide-x {
  position: fixed;
  left: 0;
  right: 0;
  height: 1px;
  background: rgba(236, 234, 230, .28);
  pointer-events: none;
  display: none;
}

.picker-guide-y {
  position: fixed;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(236, 234, 230, .28);
  pointer-events: none;
  display: none;
}

.picker-box {
  position: fixed;
  border: 2px solid var(--ink);
  background: rgba(236, 234, 230, .06);
  box-shadow: 0 0 0 99999px rgba(0, 0, 0, .38);
  border-radius: 2px;
  pointer-events: none;
  display: none;
}

.picker-badge {
  position: fixed;
  display: none;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--r);
  background: var(--bg-side);
  border: 1px solid var(--line-strong);
  color: var(--ink);
  font-size: 12px;
  pointer-events: none;
  max-width: min(440px, calc(100vw - 16px));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-badge .tag {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--code);
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-badge .tag.is-area {
  font-family: var(--sans);
  color: var(--ink-2);
}

.picker-badge .dims {
  color: var(--ink-3);
  font-size: 12px;
  flex-shrink: 0;
}

.picker-bar {
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  width: max-content;
  max-width: calc(100vw - 24px);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  background: var(--bg-side);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  color: var(--ink-2);
  font-size: 13px;
  pointer-events: auto;
  cursor: default;
  z-index: 2147483647;
}

.picker-bar .btn {
  flex-shrink: 0;
}

@media (max-width: 720px) {
  .picker-hints,
  .picker-sep {
    display: none;
  }
}

.picker-mode {
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
  flex-shrink: 0;
}

.picker-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.25;
  cursor: pointer;
  white-space: nowrap;
}

.picker-mode-btn:hover {
  color: var(--ink);
}

.picker-mode-btn[aria-selected="true"] {
  background: var(--bg-active);
  color: var(--ink);
  font-weight: 500;
}

.picker-hints {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  white-space: nowrap;
}

.picker-bar strong {
  color: var(--ink);
  font-weight: 500;
}

.picker-bar kbd {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--code);
  background: var(--chip);
  padding: 1px 5px;
  border-radius: var(--r-sm);
}

.picker-sep {
  width: 1px;
  height: 14px;
  background: var(--line-strong);
}

/* ---- Post-capture modal ------------------------------------------------------------- */

.scrim {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  background: var(--scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.dialog {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  overflow: hidden;
}

.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--bg-side);
  border-bottom: 1px solid var(--line);
}

.dialog-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
  margin: 0;
}

.dialog-meta {
  font-size: 12px;
  color: var(--ink-3);
}

.dialog-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dialog-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-y: auto;
}

.preview-frame {
  background: var(--bg-side);
  border: 1px solid var(--line);
  border-radius: var(--r);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.preview-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 84px;
  max-height: 196px;
  overflow: hidden;
  border-radius: var(--r-sm);
  background-image:
    linear-gradient(45deg, rgba(255,255,255,.03) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(255,255,255,.03) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(255,255,255,.03) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(255,255,255,.03) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}

.preview-stage img {
  max-width: 100%;
  max-height: 196px;
  object-fit: contain;
  display: block;
}

.preview-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-3);
}

.preview-selector {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--code);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-selector.is-area {
  font-family: var(--sans);
  color: var(--ink-2);
}

.quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* ---- Segmented mode control (DESIGN.md §6: never orange, never outlined) ------------ */

.seg-control {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 3px;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.3;
  cursor: pointer;
}

.seg-btn:hover {
  color: var(--ink);
}

.seg-btn[aria-selected="true"] {
  background: var(--bg-active);
  color: var(--ink);
  font-weight: 500;
}

.mode-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  margin-bottom: 6px;
}

.section-hint {
  font-weight: 400;
  color: var(--ink-3);
}

.field-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.field-row.single {
  grid-template-columns: 1fr;
}

.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.search-wrap .search-ico {
  position: absolute;
  left: 10px;
  color: var(--ink-3);
  display: inline-flex;
  pointer-events: none;
}

.input, .textarea, .select {
  width: 100%;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.5;
  padding: 8px 10px;
  outline: none;
}

.select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 28px;
  cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23A9A6A0' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 9px center;
  text-overflow: ellipsis;
}

.select:disabled {
  opacity: .55;
  cursor: default;
}

.search-wrap .input {
  padding-left: 32px;
}

.input::placeholder, .textarea::placeholder {
  color: var(--ink-3);
}

.input:focus, .textarea:focus, .select:focus {
  border-color: var(--ink-2);
}

.textarea {
  resize: vertical;
  min-height: 64px;
  max-height: 140px;
}

.inline-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r);
  background: var(--err-soft);
  color: var(--ink);
  font-size: 12.5px;
}

.target-list {
  margin-top: 6px;
  max-height: 148px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--bg-side);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.chat-list {
  margin-top: 6px;
  max-height: 132px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--bg-side);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.target-meta-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  color: var(--ink-3);
  font-size: 11.5px;
}

.node-pill {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--code);
  background: var(--chip);
  padding: 1px 6px;
  border-radius: var(--r-pill);
}

.star-ico {
  color: var(--ink-2);
  display: inline-flex;
  flex-shrink: 0;
}

.target-group-label {
  font-size: 11.5px;
  color: var(--ink-3);
  padding: 6px 8px 2px;
}

.target-item {
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--ink);
  font-family: var(--sans);
  text-align: left;
  padding: 7px 8px;
  border-radius: var(--r);
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.target-item:hover {
  background: var(--bg-hover);
}

.target-item[aria-selected="true"] {
  background: var(--bg-active);
}

.target-item .ico {
  color: var(--ink-3);
  display: inline-flex;
  flex-shrink: 0;
}

.target-item[aria-selected="true"] .ico {
  color: var(--ink-2);
}

.target-text {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
}

.target-title {
  font-size: 13.5px;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: flex;
  align-items: center;
  gap: 6px;
}

.target-sub {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dot-live {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--accent);
  flex-shrink: 0;
}

.dot-ok {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--ok);
  flex-shrink: 0;
}

.dot-err {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--err);
  flex-shrink: 0;
}

.target-empty {
  padding: 12px 10px;
  font-size: 13px;
  color: var(--ink-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.status-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r);
  font-size: 13px;
}

.status-line.ok {
  background: var(--ok-soft);
  color: var(--ink);
}

.status-line.err {
  background: var(--err-soft);
  color: var(--ink);
}

.status-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dialog-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  background: var(--bg-side);
  border-top: 1px solid var(--line);
}

/* ---- Buttons (DESIGN.md §6: exactly one orange primary button) ---------------------- */

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: var(--r);
  border: 0;
  font-family: var(--sans);
  font-size: 13.5px;
  font-weight: 500;
  line-height: 1.25;
  color: var(--ink);
  background: var(--btn);
  cursor: pointer;
  white-space: nowrap;
}

.btn:hover:not(:disabled) {
  background: var(--btn-hover);
}

.btn:disabled {
  opacity: .45;
  cursor: default;
}

.btn.primary {
  background: var(--accent);
  color: var(--on-accent);
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
}

.btn.quiet {
  background: transparent;
  color: var(--ink-2);
  padding: 6px 10px;
}

.btn.quiet:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--ink);
}

.btn.icon-only {
  padding: 6px;
}
`;

  // src/shared/selector.ts
  var MAX_CLASS_NAMES = 2;
  var MAX_SELECTOR_DEPTH = 4;
  function escapeCssIdent(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return value.replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }
  function significantClasses(el) {
    const raw = typeof el.className === "string" ? el.className : el.getAttribute("class") ?? "";
    return raw.trim().split(/\s+/).filter((c) => c.length > 0 && c.length <= 36 && !/^(hover|focus|active|js-|ng-|css-)/.test(c)).slice(0, MAX_CLASS_NAMES);
  }
  function describeElementTag(el) {
    const tag = el.tagName.toLowerCase();
    const id = el.id?.trim();
    if (id && id.length <= 32) {
      return `${tag}#${id}`;
    }
    const classes = significantClasses(el);
    if (classes.length > 0) {
      return `${tag}.${classes.join(".")}`;
    }
    const role = el.getAttribute("role")?.trim();
    if (role) {
      return `${tag}[role="${role}"]`;
    }
    return tag;
  }
  function buildCssSelector(el) {
    const segments = [];
    let current = el;
    while (current && current.nodeType === 1 && segments.length < MAX_SELECTOR_DEPTH) {
      const tag = current.tagName.toLowerCase();
      if (tag === "html" || tag === "body") {
        segments.unshift(tag);
        break;
      }
      const id = current.id?.trim();
      if (id && id.length <= 48) {
        segments.unshift(`#${escapeCssIdent(id)}`);
        break;
      }
      const testId = current.getAttribute("data-testid")?.trim() || current.getAttribute("data-test-id")?.trim();
      if (testId && testId.length <= 48) {
        segments.unshift(`${tag}[data-testid="${testId.replace(/"/g, "\\\"")}"]`);
        break;
      }
      const classes = significantClasses(current);
      let piece = tag;
      if (classes.length > 0) {
        piece += "." + classes.map(escapeCssIdent).join(".");
      } else if (current.parentElement) {
        const sameTagSiblings = Array.from(current.parentElement.children).filter((child) => child.tagName === current.tagName);
        if (sameTagSiblings.length > 1) {
          const index = sameTagSiblings.indexOf(current) + 1;
          piece += `:nth-of-type(${index})`;
        }
      }
      segments.unshift(piece);
      current = current.parentElement;
    }
    return segments.join(" > ") || el.tagName.toLowerCase();
  }
  function buildCaptureFilename(meta) {
    let host = "page";
    try {
      host = new URL(meta.url).hostname.replace(/^www\./, "") || "page";
    } catch {}
    const slug = `${host}-${meta.tagLabel}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    return `capture-${slug || "element"}-${stamp}.png`;
  }
  function extractElementMeta(el, width, height) {
    return {
      url: typeof window !== "undefined" ? window.location.href : "",
      pageTitle: typeof document !== "undefined" ? document.title.trim() : "",
      selector: buildCssSelector(el),
      tagLabel: describeElementTag(el),
      kind: "element",
      width: Math.round(width),
      height: Math.round(height)
    };
  }

  // src/shared/picker.ts
  var MIN_AREA_DRAG_PX = 6;
  function clampRectToViewport(raw, viewportWidth, viewportHeight) {
    const vw = Math.max(0, viewportWidth);
    const vh = Math.max(0, viewportHeight);
    const left = Math.max(0, Math.min(vw, raw.left));
    const top = Math.max(0, Math.min(vh, raw.top));
    const right = Math.max(left, Math.min(vw, raw.left + raw.width));
    const bottom = Math.max(top, Math.min(vh, raw.top + raw.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }
  function computeDragRect(startX, startY, currentX, currentY, viewportWidth, viewportHeight) {
    return clampRectToViewport({
      left: Math.min(startX, currentX),
      top: Math.min(startY, currentY),
      width: Math.abs(currentX - startX),
      height: Math.abs(currentY - startY)
    }, viewportWidth, viewportHeight);
  }
  function buildAreaMeta(rect, url, pageTitle) {
    return {
      url,
      pageTitle: pageTitle.trim(),
      selector: "area",
      tagLabel: "area",
      kind: "area",
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
  }
  function startElementPicker(shadow, hostEl, onPick, onCancel, options) {
    const layer = document.createElement("div");
    layer.className = "picker-layer";
    const scrim = document.createElement("div");
    scrim.className = "picker-scrim";
    const guideX = document.createElement("div");
    guideX.className = "picker-guide-x";
    const guideY = document.createElement("div");
    guideY.className = "picker-guide-y";
    const box = document.createElement("div");
    box.className = "picker-box";
    const badge = document.createElement("div");
    badge.className = "picker-badge";
    const badgeTag = document.createElement("span");
    badgeTag.className = "tag";
    const badgeDims = document.createElement("span");
    badgeDims.className = "dims";
    badge.append(badgeTag, badgeDims);
    const bar = document.createElement("div");
    bar.className = "picker-bar";
    const modeSwitch = document.createElement("div");
    modeSwitch.className = "picker-mode";
    modeSwitch.setAttribute("role", "tablist");
    modeSwitch.setAttribute("aria-label", "Capture mode");
    const elementModeBtn = document.createElement("button");
    elementModeBtn.type = "button";
    elementModeBtn.className = "picker-mode-btn";
    elementModeBtn.setAttribute("role", "tab");
    elementModeBtn.setAttribute("data-mode", "element");
    elementModeBtn.innerHTML = `${iconSvg("square-dashed-mouse-pointer", 14)}<span>Element</span>`;
    const areaModeBtn = document.createElement("button");
    areaModeBtn.type = "button";
    areaModeBtn.className = "picker-mode-btn";
    areaModeBtn.setAttribute("role", "tab");
    areaModeBtn.setAttribute("data-mode", "area");
    areaModeBtn.innerHTML = `${iconSvg("crop", 14)}<span>Area</span>`;
    modeSwitch.append(elementModeBtn, areaModeBtn);
    const sep = document.createElement("span");
    sep.className = "picker-sep";
    const hints = document.createElement("span");
    hints.className = "picker-hints";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn quiet";
    cancelBtn.textContent = "Cancel";
    bar.append(modeSwitch, sep, hints, cancelBtn);
    layer.append(scrim, guideX, guideY, box, badge);
    shadow.append(layer, bar);
    let active = true;
    let mode = options?.initialMode === "area" ? "area" : "element";
    let hoveredEl = null;
    const childHistory = [];
    let lastPointerX = null;
    let lastPointerY = null;
    let pointerDown = false;
    let dragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragRect = null;
    let suppressNextClick = false;
    function clampToViewport(raw) {
      return clampRectToViewport(raw, window.innerWidth, window.innerHeight);
    }
    function syncLayerInteractivity() {
      const capturePointer = mode === "area" || dragging;
      hostEl.style.pointerEvents = capturePointer ? "auto" : "none";
      layer.classList.toggle("area-mode", capturePointer);
    }
    function hideGuides() {
      guideX.style.display = "none";
      guideY.style.display = "none";
    }
    function showGuides(x, y) {
      guideX.style.top = `${y}px`;
      guideY.style.left = `${x}px`;
      guideX.style.display = "block";
      guideY.style.display = "block";
    }
    function renderHighlight(rect, label, isArea = false) {
      if (rect.width < 2 || rect.height < 2) {
        box.style.display = "none";
        badge.style.display = "none";
        scrim.style.display = mode === "area" ? "block" : "none";
        return;
      }
      scrim.style.display = "none";
      box.style.display = "block";
      box.style.left = `${rect.x}px`;
      box.style.top = `${rect.y}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      badgeTag.textContent = label;
      badgeTag.classList.toggle("is-area", isArea);
      badgeDims.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
      badge.style.display = "flex";
      const badgeHeight = 28;
      const preferTop = rect.y - badgeHeight - 8;
      const top = preferTop >= 8 ? preferTop : Math.min(window.innerHeight - badgeHeight - 64, rect.y + rect.height + 8);
      const left = Math.max(8, Math.min(window.innerWidth - 280, rect.x));
      badge.style.left = `${left}px`;
      badge.style.top = `${Math.max(8, top)}px`;
    }
    function highlightElement(el) {
      hoveredEl = el;
      if (!el) {
        box.style.display = "none";
        badge.style.display = "none";
        return;
      }
      const domRect = el.getBoundingClientRect();
      const clamped = clampToViewport(domRect);
      const meta = extractElementMeta(el, clamped.width, clamped.height);
      renderHighlight(clamped, meta.tagLabel, false);
    }
    function elementAtPoint(x, y) {
      const prev = hostEl.style.pointerEvents;
      hostEl.style.pointerEvents = "none";
      const candidates = document.elementsFromPoint(x, y);
      hostEl.style.pointerEvents = prev;
      for (const el of candidates) {
        if (el === hostEl || hostEl.contains(el))
          continue;
        return el;
      }
      return null;
    }
    function isInBar(event) {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      return path.includes(bar);
    }
    function renderModeBar() {
      const isArea = mode === "area";
      elementModeBtn.setAttribute("aria-selected", String(!isArea));
      areaModeBtn.setAttribute("aria-selected", String(isArea));
      hints.innerHTML = isArea ? `
        <span><kbd>Drag</kbd> select area</span>
        <span><kbd>Tab</kbd> switch</span>
        <span><kbd>Esc</kbd> cancel</span>
      ` : `
        <span><kbd>Click</kbd> element</span>
        <span><kbd>Drag</kbd> area</span>
        <span><kbd>↑</kbd><kbd>↓</kbd> parent/child</span>
        <span><kbd>Tab</kbd> switch</span>
        <span><kbd>Esc</kbd> cancel</span>
      `;
    }
    function setMode(nextMode) {
      if (!active)
        return;
      mode = nextMode;
      pointerDown = false;
      dragging = false;
      dragRect = null;
      childHistory.length = 0;
      renderModeBar();
      syncLayerInteractivity();
      if (mode === "area") {
        hoveredEl = null;
        box.style.display = "none";
        badge.style.display = "none";
        scrim.style.display = "block";
        if (lastPointerX !== null && lastPointerY !== null) {
          showGuides(lastPointerX, lastPointerY);
        } else {
          hideGuides();
        }
      } else {
        scrim.style.display = "none";
        hideGuides();
        if (lastPointerX !== null && lastPointerY !== null) {
          highlightElement(elementAtPoint(lastPointerX, lastPointerY));
        } else {
          highlightElement(null);
        }
      }
    }
    function swallowTrailingClick() {
      const handler = (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.removeEventListener("click", handler, true);
      };
      window.addEventListener("click", handler, true);
      setTimeout(() => {
        window.removeEventListener("click", handler, true);
      }, 150);
    }
    function cleanup() {
      if (!active)
        return;
      active = false;
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange, true);
      window.removeEventListener("blur", onWindowBlur, true);
      document.documentElement.removeEventListener("mouseleave", onMouseLeave);
      hostEl.style.pointerEvents = "none";
      layer.remove();
      bar.remove();
    }
    function confirmCapture(rect, meta, element, capturedMode) {
      if (rect.width < 2 || rect.height < 2)
        return;
      cleanup();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          onPick({
            rect: {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio || 1
            },
            meta,
            element,
            mode: capturedMode
          });
        });
      });
    }
    function resetAbandonedDrag(clientX, clientY) {
      pointerDown = false;
      dragging = false;
      dragRect = null;
      syncLayerInteractivity();
      if (mode === "area") {
        box.style.display = "none";
        badge.style.display = "none";
        scrim.style.display = "block";
        if (typeof clientX === "number" && typeof clientY === "number") {
          showGuides(clientX, clientY);
        }
      } else if (typeof clientX === "number" && typeof clientY === "number") {
        highlightElement(elementAtPoint(clientX, clientY));
      } else {
        highlightElement(hoveredEl);
      }
    }
    function onMouseMove(event) {
      if (!active)
        return;
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;
      if (pointerDown && !dragging) {
        const distance = Math.hypot(event.clientX - dragStartX, event.clientY - dragStartY);
        if (mode === "area" && distance >= 2 || distance >= MIN_AREA_DRAG_PX) {
          dragging = true;
          hideGuides();
          syncLayerInteractivity();
        }
      }
      if (dragging) {
        event.preventDefault();
        event.stopPropagation();
        dragRect = computeDragRect(dragStartX, dragStartY, event.clientX, event.clientY, window.innerWidth, window.innerHeight);
        renderHighlight(dragRect, "Selected area", true);
        return;
      }
      if (isInBar(event)) {
        hideGuides();
        return;
      }
      if (mode === "area") {
        showGuides(event.clientX, event.clientY);
        return;
      }
      const el = elementAtPoint(event.clientX, event.clientY);
      if (el && el !== hoveredEl) {
        childHistory.length = 0;
        highlightElement(el);
      }
    }
    function onMouseDown(event) {
      if (!active || isInBar(event))
        return;
      if (event.button !== 0)
        return;
      event.preventDefault();
      event.stopPropagation();
      pointerDown = true;
      dragStartX = event.clientX;
      dragStartY = event.clientY;
      dragRect = { x: dragStartX, y: dragStartY, width: 0, height: 0 };
      if (mode === "area" || event.shiftKey) {
        dragging = true;
        hideGuides();
        syncLayerInteractivity();
        renderHighlight(dragRect, "Selected area", true);
      }
    }
    function onMouseUp(event) {
      if (!active || !pointerDown)
        return;
      pointerDown = false;
      if (dragging) {
        event.preventDefault();
        event.stopPropagation();
        dragging = false;
        const finalRect = dragRect;
        dragRect = null;
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 100);
        if (finalRect && finalRect.width >= MIN_AREA_DRAG_PX && finalRect.height >= MIN_AREA_DRAG_PX) {
          swallowTrailingClick();
          confirmCapture(finalRect, buildAreaMeta(finalRect, window.location.href, document.title), null, "area");
        } else {
          resetAbandonedDrag(event.clientX, event.clientY);
        }
        return;
      }
      if (mode === "area") {
        event.preventDefault();
        event.stopPropagation();
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 100);
        resetAbandonedDrag(event.clientX, event.clientY);
      }
    }
    function onClick(event) {
      if (!active || isInBar(event))
        return;
      event.preventDefault();
      event.stopPropagation();
      if (dragging || suppressNextClick || mode === "area")
        return;
      const target = hoveredEl ?? elementAtPoint(event.clientX, event.clientY);
      if (!target)
        return;
      const clamped = clampToViewport(target.getBoundingClientRect());
      const meta = extractElementMeta(target, clamped.width, clamped.height);
      confirmCapture(clamped, meta, target, "element");
    }
    function onKeyDown(event) {
      if (!active)
        return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cleanup();
        onCancel();
        return;
      }
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        if (!dragging) {
          setMode(mode === "element" ? "area" : "element");
        }
        return;
      }
      if (mode !== "element")
        return;
      if (event.key === "ArrowUp" && hoveredEl?.parentElement) {
        event.preventDefault();
        event.stopPropagation();
        if (hoveredEl.parentElement.tagName.toLowerCase() !== "html") {
          childHistory.push(hoveredEl);
          highlightElement(hoveredEl.parentElement);
        }
        return;
      }
      if (event.key === "ArrowDown" && childHistory.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        const child = childHistory.pop() ?? null;
        if (child)
          highlightElement(child);
        return;
      }
      if (event.key === "Enter" && hoveredEl) {
        event.preventDefault();
        event.stopPropagation();
        const clamped = clampToViewport(hoveredEl.getBoundingClientRect());
        const meta = extractElementMeta(hoveredEl, clamped.width, clamped.height);
        confirmCapture(clamped, meta, hoveredEl, "element");
      }
    }
    function onViewportChange() {
      if (!active || dragging || mode !== "element" || !hoveredEl)
        return;
      highlightElement(hoveredEl);
    }
    function onWindowBlur() {
      if (!active || !pointerDown && !dragging)
        return;
      resetAbandonedDrag();
    }
    function onMouseLeave() {
      if (!active || dragging)
        return;
      hideGuides();
    }
    elementModeBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setMode("element");
    });
    areaModeBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setMode("area");
    });
    cancelBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      cleanup();
      onCancel();
    });
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange, true);
    window.addEventListener("blur", onWindowBlur, true);
    document.documentElement.addEventListener("mouseleave", onMouseLeave);
    setMode(mode);
    return {
      cancel() {
        cleanup();
      },
      setMode(nextMode) {
        setMode(nextMode);
      },
      getMode() {
        return mode;
      }
    };
  }

  // src/shared/controller.ts
  var HOST_ELEMENT_ID = "adi-capture-overlay-host";

  class CaptureController {
    bridge;
    host = null;
    shadow = null;
    picker = null;
    modal = null;
    capturing = false;
    lastMode = "element";
    constructor(bridge) {
      this.bridge = bridge;
    }
    isActive() {
      return this.picker !== null || this.modal !== null || this.capturing;
    }
    start(mode = "element") {
      this.stop();
      this.lastMode = mode;
      const { host, shadow } = this.ensureMount();
      this.picker = startElementPicker(shadow, host, (picked) => {
        this.picker = null;
        this.lastMode = picked.mode;
        this.captureAndOpenModal(picked.rect, picked.meta, picked.element);
      }, () => {
        this.picker = null;
        this.unmount();
      }, { initialMode: mode });
    }
    stop() {
      this.capturing = false;
      if (this.picker) {
        this.picker.cancel();
        this.picker = null;
      }
      if (this.modal) {
        this.modal.close();
        this.modal = null;
      }
      this.unmount();
    }
    ensureMount() {
      if (this.host && this.shadow && document.documentElement.contains(this.host)) {
        return { host: this.host, shadow: this.shadow };
      }
      const existing = document.getElementById(HOST_ELEMENT_ID);
      existing?.remove();
      const host = document.createElement("div");
      host.id = HOST_ELEMENT_ID;
      host.style.position = "fixed";
      host.style.inset = "0";
      host.style.zIndex = "2147483647";
      host.style.pointerEvents = "none";
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = OVERLAY_CSS;
      shadow.appendChild(style);
      document.documentElement.appendChild(host);
      this.host = host;
      this.shadow = shadow;
      return { host, shadow };
    }
    unmount() {
      this.host?.remove();
      this.host = null;
      this.shadow = null;
    }
    showErrorToast(message) {
      const { shadow } = this.ensureMount();
      const toast = document.createElement("div");
      toast.className = "picker-bar";
      toast.innerHTML = `<span class="dot-err"></span><strong>Capture failed</strong><span></span>`;
      const detail = toast.querySelector("span:last-child");
      if (detail)
        detail.textContent = message;
      shadow.appendChild(toast);
      setTimeout(() => {
        toast.remove();
        if (!this.isActive())
          this.unmount();
      }, 3500);
    }
    async captureAndOpenModal(rect, meta, element) {
      this.capturing = true;
      try {
        const captured = await this.bridge.captureRegion(rect, element);
        let image;
        const filename = buildCaptureFilename(meta);
        if (captured.cropped) {
          const dims = await measureDataUrl(captured.dataUrl, rect.width, rect.height);
          image = {
            dataUrl: captured.dataUrl,
            width: dims.width,
            height: dims.height,
            bytes: dims.bytes,
            filename,
            meta: { ...meta, width: dims.width, height: dims.height }
          };
        } else {
          const cropped = await cropScreenshotDataUrl(captured.dataUrl, rect);
          image = {
            dataUrl: cropped.dataUrl,
            width: cropped.width,
            height: cropped.height,
            bytes: cropped.bytes,
            filename,
            meta: { ...meta, width: cropped.width, height: cropped.height }
          };
        }
        if (!this.capturing)
          return;
        this.capturing = false;
        const { host, shadow } = this.ensureMount();
        host.style.pointerEvents = "auto";
        this.modal = openCaptureModal(shadow, image, this.bridge, {
          onRetake: () => {
            this.modal = null;
            this.start(this.lastMode);
          },
          onClose: () => {
            this.modal = null;
            this.unmount();
          }
        });
      } catch (error) {
        this.capturing = false;
        this.showErrorToast(error instanceof Error ? error.message : "Could not capture screenshot");
      }
    }
  }

  // src/shared/dom-capture.ts
  var INLINED_STYLE_PROPS = [
    "display",
    "position",
    "top",
    "right",
    "bottom",
    "left",
    "width",
    "height",
    "min-width",
    "min-height",
    "max-width",
    "max-height",
    "margin",
    "padding",
    "box-sizing",
    "overflow",
    "overflow-x",
    "overflow-y",
    "flex",
    "flex-direction",
    "flex-wrap",
    "align-items",
    "align-content",
    "align-self",
    "justify-content",
    "justify-items",
    "justify-self",
    "gap",
    "row-gap",
    "column-gap",
    "grid-template-columns",
    "grid-template-rows",
    "grid-column",
    "grid-row",
    "color",
    "background-color",
    "background-image",
    "background-size",
    "background-position",
    "background-repeat",
    "border-top",
    "border-right",
    "border-bottom",
    "border-left",
    "border-radius",
    "outline",
    "box-shadow",
    "opacity",
    "visibility",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-variant-numeric",
    "line-height",
    "letter-spacing",
    "text-align",
    "text-decoration",
    "text-transform",
    "text-overflow",
    "white-space",
    "word-break",
    "vertical-align",
    "list-style",
    "fill",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "transform",
    "object-fit"
  ];
  function parseCssColor(raw) {
    if (!raw)
      return false;
    const trimmed = raw.trim().toLowerCase();
    return trimmed !== "" && trimmed !== "transparent" && trimmed !== "rgba(0, 0, 0, 0)";
  }
  function resolveBackdropColor(el) {
    let cur = el;
    while (cur) {
      const bg = getComputedStyle(cur).backgroundColor;
      if (parseCssColor(bg))
        return bg;
      cur = cur.parentElement;
    }
    const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
    if (parseCssColor(htmlBg))
      return htmlBg;
    return "#161616";
  }
  function inlineImageToDataUrl(img) {
    try {
      if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0)
        return null;
      if (img.src.startsWith("data:"))
        return img.src;
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d");
      if (!ctx)
        return null;
      ctx.drawImage(img, 0, 0);
      return c.toDataURL("image/png");
    } catch {
      return null;
    }
  }
  function cloneWithInlineStyles(source) {
    const isRootDoc = source.tagName === "BODY" || source.tagName === "HTML";
    const clone = isRootDoc ? document.createElement("div") : source.cloneNode(false);
    const computed = getComputedStyle(source);
    if (clone instanceof HTMLElement || clone instanceof SVGElement) {
      const cssParts = [];
      for (const prop of INLINED_STYLE_PROPS) {
        let val = computed.getPropertyValue(prop);
        if (!val)
          continue;
        if (prop === "background-image" && /url\(/i.test(val) && !/url\(["']?data:/i.test(val)) {
          continue;
        }
        cssParts.push(`${prop}:${val}`);
      }
      clone.setAttribute("style", cssParts.join(";"));
    }
    if (source instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
      clone.setAttribute("value", source.value);
      if (source.checked)
        clone.setAttribute("checked", "checked");
    } else if (source instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
      clone.textContent = source.value;
    } else if (source instanceof HTMLImageElement && clone instanceof HTMLImageElement) {
      const inlined = inlineImageToDataUrl(source);
      if (inlined) {
        clone.setAttribute("src", inlined);
        clone.removeAttribute("srcset");
      } else {
        clone.removeAttribute("src");
        clone.removeAttribute("srcset");
      }
    } else if (source instanceof HTMLCanvasElement) {
      try {
        const replacement = document.createElement("img");
        replacement.src = source.toDataURL("image/png");
        replacement.setAttribute("style", clone.getAttribute("style") ?? "");
        return replacement;
      } catch {}
    }
    for (const child of Array.from(source.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child;
        if (el.id === "adi-capture-overlay-host" || el.tagName === "SCRIPT")
          continue;
        clone.appendChild(cloneWithInlineStyles(el));
      } else if (child.nodeType === Node.TEXT_NODE) {
        clone.appendChild(document.createTextNode(child.textContent ?? ""));
      }
    }
    return clone;
  }
  function loadSvgImage(svgMarkup) {
    return new Promise((resolve, reject) => {
      const img = new Image;
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("SVG foreignObject failed to load"));
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
    });
  }
  async function tryForeignObjectCapture(element, rect, backdrop) {
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, Math.max(1, rect.devicePixelRatio || window.devicePixelRatio || 1));
    const elRect = element.getBoundingClientRect();
    const offsetX = elRect.left - rect.x;
    const offsetY = elRect.top - rect.y;
    const cloned = cloneWithInlineStyles(element);
    if (cloned instanceof HTMLElement) {
      cloned.style.margin = "0";
      cloned.style.position = "relative";
      cloned.style.left = `${offsetX}px`;
      cloned.style.top = `${offsetY}px`;
      cloned.style.width = `${elRect.width}px`;
      cloned.style.height = `${elRect.height}px`;
    }
    const wrapper = document.createElement("div");
    wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
    wrapper.setAttribute("style", `width:${width}px;height:${height}px;overflow:hidden;background:${backdrop};margin:0;padding:0;box-sizing:border-box;`);
    wrapper.appendChild(cloned);
    const serialized = new XMLSerializer().serializeToString(wrapper);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` + `<foreignObject x="0" y="0" width="100%" height="100%">${serialized}</foreignObject>` + `</svg>`;
    const img = await loadSvgImage(svg);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx)
      return null;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = backdrop;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  }
  function roundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }
  function drawSvgElement(ctx, svgEl, x, y, w, h) {
    return new Promise((resolve) => {
      try {
        const clone = svgEl.cloneNode(true);
        const computed = getComputedStyle(svgEl);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(w));
        clone.setAttribute("height", String(h));
        clone.style.color = computed.color;
        if (!clone.getAttribute("stroke") && computed.stroke && computed.stroke !== "none") {
          clone.setAttribute("stroke", computed.stroke);
        }
        if (!clone.getAttribute("fill") && computed.fill) {
          clone.setAttribute("fill", computed.fill);
        }
        const markup = new XMLSerializer().serializeToString(clone).replace(/currentColor/gi, computed.color || "#ECEAE6");
        const img = new Image;
        img.onload = () => {
          try {
            ctx.drawImage(img, x, y, w, h);
          } catch {}
          resolve();
        };
        img.onerror = () => resolve();
        img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
      } catch {
        resolve();
      }
    });
  }
  function paintTextNode(ctx, textNode, parentStyle, originX, originY) {
    const raw = textNode.nodeValue ?? "";
    if (!raw.trim())
      return;
    const fontSize = parseFloat(parentStyle.fontSize) || 14;
    const fontWeight = parentStyle.fontWeight || "400";
    const fontStyle = parentStyle.fontStyle === "italic" ? "italic " : "";
    const fontFamily = parentStyle.fontFamily || "system-ui, sans-serif";
    ctx.font = `${fontStyle}${fontWeight} ${fontSize}px ${fontFamily}`;
    ctx.fillStyle = parentStyle.color || "#ECEAE6";
    ctx.textBaseline = "top";
    const range = document.createRange();
    let start = 0;
    while (start < raw.length) {
      while (start < raw.length && /\s/.test(raw[start]) && parentStyle.whiteSpace === "normal") {
        start++;
      }
      if (start >= raw.length)
        break;
      range.setStart(textNode, start);
      range.setEnd(textNode, start + 1);
      const firstRect = range.getBoundingClientRect();
      if (firstRect.width === 0 && firstRect.height === 0) {
        start++;
        continue;
      }
      let end = start + 1;
      let lineRect = firstRect;
      while (end < raw.length) {
        if (raw[end] === `
`)
          break;
        range.setStart(textNode, end);
        range.setEnd(textNode, end + 1);
        const nextRect = range.getBoundingClientRect();
        if (nextRect.height > 0 && Math.abs(nextRect.top - firstRect.top) > fontSize * 0.6) {
          break;
        }
        if (nextRect.width > 0)
          lineRect = nextRect;
        end++;
      }
      const lineText = raw.slice(start, end).replace(/\s+/g, " ").trim();
      if (lineText) {
        const yOffset = Math.max(0, (lineRect.height - fontSize) * 0.35);
        ctx.fillText(lineText, firstRect.left - originX, firstRect.top - originY + yOffset);
      }
      start = raw[end] === `
` ? end + 1 : end;
    }
  }
  async function paintDomToCanvas(root, rect, backdrop) {
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, Math.max(1, rect.devicePixelRatio || window.devicePixelRatio || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const rawCtx = canvas.getContext("2d");
    if (!rawCtx) {
      throw new Error("Could not create 2D canvas context");
    }
    const ctx = rawCtx;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = backdrop;
    ctx.fillRect(0, 0, width, height);
    const originX = rect.x;
    const originY = rect.y;
    const clipRight = rect.x + rect.width;
    const clipBottom = rect.y + rect.height;
    const svgTasks = [];
    function intersects(r) {
      return r.width > 0 && r.height > 0 && r.right > originX && r.left < clipRight && r.bottom > originY && r.top < clipBottom;
    }
    function walk(el) {
      if (el.id === "adi-capture-overlay-host" || el.tagName === "SCRIPT" || el.tagName === "STYLE") {
        return;
      }
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden")
        return;
      const opacity = parseFloat(style.opacity);
      if (Number.isFinite(opacity) && opacity <= 0)
        return;
      const r = el.getBoundingClientRect();
      if (!intersects(r)) {
        if (style.overflow !== "visible")
          return;
      }
      const x = r.left - originX;
      const y = r.top - originY;
      const w = r.width;
      const h = r.height;
      const radius = parseFloat(style.borderTopLeftRadius) || 0;
      ctx.save();
      if (Number.isFinite(opacity) && opacity < 1) {
        ctx.globalAlpha *= opacity;
      }
      if (w > 0 && h > 0) {
        if (parseCssColor(style.backgroundColor)) {
          roundedRectPath(ctx, x, y, w, h, radius);
          ctx.fillStyle = style.backgroundColor;
          ctx.fill();
        }
        const bw = parseFloat(style.borderTopWidth) || 0;
        if (bw > 0 && parseCssColor(style.borderTopColor)) {
          roundedRectPath(ctx, x + bw / 2, y + bw / 2, Math.max(0, w - bw), Math.max(0, h - bw), radius);
          ctx.strokeStyle = style.borderTopColor;
          ctx.lineWidth = bw;
          ctx.stroke();
        }
      }
      if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0 && w > 0 && h > 0) {
        try {
          ctx.drawImage(el, x, y, w, h);
        } catch {}
      } else if (el instanceof HTMLCanvasElement && w > 0 && h > 0) {
        try {
          ctx.drawImage(el, x, y, w, h);
        } catch {}
      } else if (el instanceof SVGSVGElement && w > 0 && h > 0) {
        svgTasks.push(() => drawSvgElement(ctx, el, x, y, w, h));
        ctx.restore();
        return;
      } else if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value.trim()) {
        const padL = parseFloat(style.paddingLeft) || 8;
        const padT = parseFloat(style.paddingTop) || 6;
        const fontSize = parseFloat(style.fontSize) || 14;
        ctx.font = `${style.fontWeight || "400"} ${fontSize}px ${style.fontFamily || "system-ui"}`;
        ctx.fillStyle = style.color || "#ECEAE6";
        ctx.textBaseline = "top";
        ctx.fillText(el.value, x + padL, y + padT, Math.max(10, w - padL * 2));
      }
      if (style.overflow === "hidden" || style.overflow === "clip" || style.overflow === "auto" || style.overflow === "scroll") {
        roundedRectPath(ctx, x, y, Math.max(0, w), Math.max(0, h), radius);
        ctx.clip();
      }
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          walk(child);
        } else if (child.nodeType === Node.TEXT_NODE) {
          paintTextNode(ctx, child, style, originX, originY);
        }
      }
      ctx.restore();
    }
    walk(root);
    for (const task of svgTasks) {
      await task();
    }
    return canvas.toDataURL("image/png");
  }
  async function captureElementInPage(element, rect) {
    const root = element ?? document.body;
    const backdrop = resolveBackdropColor(root);
    try {
      const dataUrl = await tryForeignObjectCapture(root, rect, backdrop);
      if (dataUrl && dataUrl.startsWith("data:image/png;base64,") && dataUrl.length > 100) {
        return dataUrl;
      }
    } catch {}
    return paintDomToCanvas(root, rect, backdrop);
  }

  // src/app/capture-overlay.ts
  var LAST_DEST_STORAGE_KEY = "adi.capture.lastDestinationKey.v1";
  var LAST_TASK_DEFAULTS_STORAGE_KEY = "adi.capture.lastTaskDefaults.v1";
  var win = window;
  var pendingNative = new Map;
  var nextReqId = 1;
  win.__adiNativeCaptureCallback = (requestId, payload, error) => {
    const entry = pendingNative.get(requestId);
    if (!entry)
      return;
    pendingNative.delete(requestId);
    if (error) {
      entry.reject(new Error(error));
    } else {
      entry.resolve(payload ?? "");
    }
  };
  function callNative(action, payload) {
    const handler = win.webkit?.messageHandlers?.adiCapture;
    if (!handler) {
      return Promise.reject(new Error("Native ADI capture bridge is unavailable"));
    }
    const requestId = `cap-${Date.now()}-${nextReqId++}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (pendingNative.delete(requestId)) {
          reject(new Error("Native capture timed out"));
        }
      }, 15000);
      pendingNative.set(requestId, {
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        }
      });
      handler.postMessage({ action, requestId, ...payload });
    });
  }
  function hasNativeBridge() {
    return Boolean(win.webkit?.messageHandlers?.adiCapture);
  }
  function createAppBridge() {
    return {
      async captureRegion(rect, element) {
        if (hasNativeBridge()) {
          const dataUrl2 = await callNative("capture", {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height
          });
          if (!dataUrl2) {
            throw new Error("ADI.app returned an empty screenshot");
          }
          return { dataUrl: dataUrl2, cropped: true };
        }
        const dataUrl = await captureElementInPage(element ?? null, rect);
        return { dataUrl, cropped: true };
      },
      async copyImage(image) {
        if (hasNativeBridge()) {
          await callNative("copy", { dataUrl: image.dataUrl, filename: image.filename });
          return { method: "clipboard" };
        }
        return copyPngToClipboardOrDownload(image.dataUrl, image.filename);
      },
      async getTaskContext(source) {
        return fetchTaskCreateContext("", source);
      },
      async createTask(request) {
        return createTaskFromCapture("", request);
      },
      openTask(result) {
        const event = new CustomEvent("adi:capture-navigate", {
          detail: { path: result.taskPath, url: result.taskUrl },
          cancelable: true
        });
        const handled = !window.dispatchEvent(event);
        if (!handled) {
          window.location.assign(result.taskPath);
        }
      },
      async getLastTaskDefaults() {
        try {
          const raw = localStorage.getItem(LAST_TASK_DEFAULTS_STORAGE_KEY);
          if (!raw)
            return null;
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      },
      async setLastTaskDefaults(defaults) {
        try {
          localStorage.setItem(LAST_TASK_DEFAULTS_STORAGE_KEY, JSON.stringify(defaults));
        } catch {}
      },
      async listDestinations() {
        return fetchAdiDestinations("");
      },
      async listAgentChats(agent, source) {
        return fetchAgentChats("", agent, source);
      },
      async sendToChat(request) {
        return deliverToChat("", request);
      },
      openChat(result) {
        const event = new CustomEvent("adi:capture-navigate", {
          detail: { path: result.chatPath, url: result.chatUrl },
          cancelable: true
        });
        const handled = !window.dispatchEvent(event);
        if (!handled) {
          window.location.assign(result.chatPath);
        }
      },
      async getLastDestinationKey() {
        try {
          return localStorage.getItem(LAST_DEST_STORAGE_KEY);
        } catch {
          return null;
        }
      },
      async setLastDestinationKey(key) {
        try {
          localStorage.setItem(LAST_DEST_STORAGE_KEY, key);
        } catch {}
      }
    };
  }
  if (!win.__adiAppCapture) {
    const controller = new CaptureController(createAppBridge());
    win.__adiAppCapture = {
      start: (mode) => controller.start(mode),
      stop: () => controller.stop(),
      isActive: () => controller.isActive()
    };
  }
})();
