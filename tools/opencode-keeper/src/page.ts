/** The local window. One page: the file, the sessions, then the confirmations. */
export function page(initialPath: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenCode 1.x 归档</title>
  <style>
    :root {
      color-scheme: light;
      --ink: #1c1915;
      --muted: #5e584f;
      --paper: #f4f0e6;
      --card: #fffdf8;
      --line: #e3d9c8;
      --keep: #1d6b45;
      --archive: #8c4a28;
      --danger: #8d2f2f;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font: 16px/1.45 "Iowan Old Style", Palatino, "Palatino Linotype", "Songti SC", serif;
      color: var(--ink);
      background: var(--paper);
    }
    main { max-width: 960px; margin: 0 auto; padding: 32px 20px 80px; }
    h1 { font-size: 28px; font-weight: 600; margin: 0 0 8px; }
    h2 { font-size: 18px; margin: 28px 0 8px; }
    p { margin: 0 0 12px; }
    .lede { color: var(--muted); max-width: 62ch; }
    form.lookup { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-top: 20px; }
    label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); }
    label.grow { flex: 1 1 320px; }
    input[type="text"], input[type="number"] {
      font: inherit;
      color: var(--ink);
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 6px;
      padding: 8px 10px;
    }
    input[type="text"] { width: 100%; }
    input[type="number"] { width: 8ch; }
    button, .button {
      font: inherit;
      border-radius: 6px;
      border: 1px solid var(--ink);
      background: var(--ink);
      color: var(--paper);
      padding: 8px 14px;
      cursor: pointer;
    }
    button.secondary, .button.secondary { background: transparent; color: var(--ink); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .bar { display: flex; height: 18px; border-radius: 999px; overflow: hidden; background: var(--line); margin: 8px 0; }
    .bar span { display: block; height: 100%; }
    .bar .keep { background: var(--keep); }
    .bar .archive { background: var(--archive); }
    .legend { display: flex; gap: 16px; color: var(--muted); font-size: 14px; }
    .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; }
    .facts { display: flex; flex-wrap: wrap; gap: 16px; color: var(--muted); font-size: 14px; }
    .note { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
    .warn { border-color: var(--archive); }
    .table-wrap {
      overflow: auto;
      max-block-size: min(520px, 70vh);
      container-type: inline-size;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--card);
    }
    table { border-collapse: separate; border-spacing: 0; width: 100%; }
    caption { text-align: left; padding: 10px 12px; font-weight: 600; }
    th, td { padding: 8px 12px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); white-space: nowrap; }
    thead { position: sticky; inset-block-start: 0; z-index: 1; }
    th { background: #f7f1e6; font-weight: 600; }
    tbody th { position: sticky; inset-inline-start: 0; background: var(--card); z-index: 0; }
    td.notes { white-space: normal; color: var(--muted); min-width: 16ch; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    dialog {
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 20px;
      max-width: 460px;
      background: var(--card);
      color: var(--ink);
    }
    dialog::backdrop { background: rgb(28 25 21 / 35%); }
    dialog form { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
    #status { min-height: 1.4em; margin-top: 12px; }
    #hits { list-style: none; padding: 0; }
    #hits li { padding: 8px 0; border-bottom: 1px solid var(--line); }
    #hits .meta { color: var(--muted); font-size: 14px; }
    @container (max-width: 640px) {
      thead { display: none; }
      tr { display: block; padding: 8px 0; border-bottom: 1px solid var(--line); }
      th, td { display: block; border: 0; white-space: normal; }
      tbody th { position: static; }
    }
  </style>
</head>
<body>
  <main>
    <h1>OpenCode 1.x 归档</h1>
    <p class="lede">看清 <code>message</code> 和 <code>part</code> 里什么还新、什么可以整条搬走。近窗口里的消息留在原库。更早的消息和它的全部分片写进旁边的归档库，再从原库删除。会话行只在没有任何还活着的引用时才一起走。</p>
    <form class="lookup" id="lookup">
      <button type="button" id="choose">选择数据库</button>
      <label>保留最近
        <input id="days" type="number" name="days" min="1" max="3650" value="30">
      </label>
      <button type="submit" id="reload" class="secondary" disabled>重新查看</button>
    </form>
    <p id="chosen" class="lede"></p>
    <p id="status" role="status"></p>
    <section id="report" hidden>
      <h2>文件</h2>
      <div class="facts" id="facts"></div>
      <div class="bar" id="bar" aria-hidden="true"></div>
      <div class="legend" id="legend"></div>
      <p id="block" class="note warn" hidden></p>
      <h2 id="session-heading">会话</h2>
      <div class="table-wrap" tabindex="0" role="region" aria-labelledby="session-heading">
        <table>
          <caption>按这条规则，每个会话留下多少、归档多少</caption>
          <thead>
            <tr>
              <th>会话</th>
              <th>留下</th>
              <th>归档</th>
              <th>会话行</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody id="sessions"></tbody>
        </table>
      </div>
      <div class="actions">
        <button type="button" id="archive" disabled>归档早于窗口的消息</button>
        <button type="button" class="secondary" id="vacuum">收回空页</button>
      </div>
      <h2>搜归档</h2>
      <form id="search" class="lookup">
        <label class="grow">词
          <input id="q" type="text" name="q">
        </label>
        <button type="submit" class="secondary">搜索</button>
      </form>
      <ul id="hits"></ul>
    </section>
  </main>
  <dialog id="confirm" aria-labelledby="confirm-title">
    <h2 id="confirm-title">从原库移走这些消息</h2>
    <p id="confirm-body"></p>
    <form method="dialog">
      <button type="submit" class="secondary" value="cancel">留下</button>
      <button type="submit" value="go">写入归档并移走</button>
    </form>
  </dialog>
  <dialog id="vacuum-dialog" aria-labelledby="vacuum-title">
    <h2 id="vacuum-title">收回空页</h2>
    <p>不删任何一行。先把库复制一份备份，再压缩文件。需要大约一倍的空闲磁盘，OpenCode 不能正开着这份库。</p>
    <form method="dialog">
      <button type="submit" class="secondary" value="cancel">取消</button>
      <button type="submit" value="go">备份并压缩</button>
    </form>
  </dialog>
  <script>
    const status = document.querySelector("#status");
    const report = document.querySelector("#report");
    const daysInput = document.querySelector("#days");
    const archiveButton = document.querySelector("#archive");
    const reloadButton = document.querySelector("#reload");
    const confirmDialog = document.querySelector("#confirm");
    const vacuumDialog = document.querySelector("#vacuum-dialog");
    const tauri = window.__TAURI__;
    let path = ${JSON.stringify(initialPath)};
    let lastPlan = null;

    if (!tauri) {
      status.textContent = "这是桌面窗口里的界面。请运行桌面应用，而不是在浏览器里打开这个文件。";
    } else if (path) {
      document.querySelector("#chosen").textContent = path;
      reloadButton.disabled = false;
    }

    const bytes = (n) => {
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
      return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
    };

    async function call(command, args) {
      if (!tauri) throw new Error("桌面接口不在");
      return tauri.core.invoke(command, args);
    }

    function render(data) {
      lastPlan = data;
      report.hidden = false;
      const facts = data.facts;
      const plan = data.plan;
      document.querySelector("#facts").textContent =
        "文件 " + bytes(facts.bytes) +
        " · WAL " + bytes(facts.walBytes) +
        " · 空闲页 " + bytes(facts.freelistBytes) +
        " · 归档库 " + facts.archivePath;
      const total = Math.max(1, plan.keepBytes + plan.archiveBytes);
      document.querySelector("#bar").innerHTML =
        '<span class="keep" style="width:' + (plan.keepBytes / total * 100) + '%"></span>' +
        '<span class="archive" style="width:' + (plan.archiveBytes / total * 100) + '%"></span>';
      document.querySelector("#legend").innerHTML =
        '<span><i style="background:var(--keep)"></i>留下 ' + plan.keepMessages + " 条 · " + bytes(plan.keepBytes) + "</span>" +
        '<span><i style="background:var(--archive)"></i>归档 ' + plan.archiveMessages + " 条 · " + bytes(plan.archiveBytes) + "</span>";
      const block = document.querySelector("#block");
      if (data.blockedReason) {
        block.hidden = false;
        block.textContent = data.blockedReason;
        archiveButton.disabled = true;
      } else {
        block.hidden = true;
        archiveButton.disabled = plan.archiveMessages === 0;
      }
      const body = document.querySelector("#sessions");
      body.replaceChildren();
      for (const session of plan.sessions) {
        const row = document.createElement("tr");
        const title = document.createElement("th");
        title.textContent = session.title;
        const keep = document.createElement("td");
        keep.textContent = String(session.keepMessages);
        const archived = document.createElement("td");
        archived.textContent = String(session.archiveMessages);
        const action = document.createElement("td");
        action.textContent = session.sessionAction === "archive" ? "一起归档" : "留在原库";
        const notes = document.createElement("td");
        notes.className = "notes";
        notes.textContent = session.notes.join("；");
        row.append(title, keep, archived, action, notes);
        body.append(row);
      }
    }

    async function refresh() {
      status.textContent = "正在读库…";
      try {
        const data = await call("inspect", { path, days: Number(daysInput.value) });
        render(data);
        status.textContent = "";
      } catch (error) {
        status.textContent = error.message || String(error);
      }
    }

    document.querySelector("#choose").addEventListener("click", async () => {
      if (!tauri) return;
      const picked = await tauri.dialog.open({
        title: "选择 OpenCode 1.x 数据库",
        filters: [{ name: "SQLite", extensions: ["db"] }],
        multiple: false,
      });
      if (typeof picked !== "string") return;
      path = picked;
      document.querySelector("#chosen").textContent = path;
      reloadButton.disabled = false;
      await refresh();
    });

    document.querySelector("#lookup").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!path) return;
      await refresh();
    });

    archiveButton.addEventListener("click", () => {
      if (!lastPlan) return;
      document.querySelector("#confirm-body").textContent =
        "将归档 " + lastPlan.plan.archiveMessages + " 条消息（" + bytes(lastPlan.plan.archiveBytes) +
        "），其中 " + lastPlan.plan.sessions.filter((row) => row.sessionAction === "archive").length +
        " 个会话行会一起离开原库。留下的消息和待办不动。";
      confirmDialog.showModal();
    });

    confirmDialog.addEventListener("close", async () => {
      if (confirmDialog.returnValue !== "go") return;
      status.textContent = "正在写入归档…";
      archiveButton.disabled = true;
      try {
        const result = await call("archive", { path, days: Number(daysInput.value) });
        status.textContent = "已归档 " + result.archivedMessages + " 条消息。归档库在 " + result.archivePath;
        await refresh();
      } catch (error) {
        status.textContent = error.message;
        archiveButton.disabled = false;
      }
    });

    document.querySelector("#vacuum").addEventListener("click", () => vacuumDialog.showModal());
    vacuumDialog.addEventListener("close", async () => {
      if (vacuumDialog.returnValue !== "go") return;
      status.textContent = "正在备份并压缩…";
      try {
        const result = await call("vacuum", { path });
        status.textContent = "备份在 " + result.backup + "。文件从 " + bytes(result.before) + " 到 " + bytes(result.after);
        await refresh();
      } catch (error) {
        status.textContent = error.message;
      }
    });

    document.querySelector("#search").addEventListener("submit", async (event) => {
      event.preventDefault();
      const hits = document.querySelector("#hits");
      hits.replaceChildren();
      try {
        const payload = await call("search", { path, q: document.querySelector("#q").value });
        if (payload.hits.length === 0) {
          const item = document.createElement("li");
          item.textContent = "归档里没有匹配。";
          hits.append(item);
          return;
        }
        for (const hit of payload.hits) {
          const item = document.createElement("li");
          const meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = hit.title + " · " + hit.directory;
          const body = document.createElement("div");
          body.textContent = hit.snippet;
          item.append(meta, body);
          hits.append(item);
        }
      } catch (error) {
        status.textContent = error.message;
      }
    });
  </script>
</body>
</html>`
}

