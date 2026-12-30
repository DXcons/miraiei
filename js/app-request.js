/* ==========================================================
   アプリ修正依頼(2026-12-31 酒井様要望：中田様がメールを立ち上げなくても、アプリの画面から直してほしい点を送れるように)
   画面の右端に「アプリ修正依頼」のタブ → 押すと左へ伸びて、記入欄・画像(スクリーンショット)・送信ボタン。
   保存先：Firestore settings コレクション(ルールを変えずに済むよう settings に置く。受注残の入金と同じ考え方)
     settings/appRequest_<ID>       { kind:"appRequest", text, page, pageTitle, by, on, at, atText, imageCount, status:"未対応", reply?, repliedAtText? }
     settings/appRequestImg_<ID>_<n> { kind:"appRequestImg", reqId, n, data(JPEGのdataURL) }  画像は一覧を軽くするため別のドキュメント
   管理者(酒井)は PC の見回り(AI読み取り/ai_worker.py)の通知と、取り込みデータ/app_requests.py で受け取り・返信する。
   ========================================================== */
(function () {
  if (/login\.html$/.test(location.pathname) || window.__appRequestLoaded) return;
  window.__appRequestLoaded = true;

  const COL = "settings";
  const MAX_IMAGES = 4;
  const MAX_DATAURL = 850 * 1024; // 1ドキュメント1MBまでなので、少し余裕を持たせる
  const SEEN_KEY = "miraiei.appRequestSeen.v1";
  let images = []; // dataURL
  let history = [];
  let sending = false;

  const css = `
  #arTab { position: fixed; right: 0; top: 42%; z-index: 9000; writing-mode: vertical-rl; letter-spacing: 2px;
    background: #2f6fde; color: #fff; border: none; border-radius: 8px 0 0 8px; padding: 12px 7px; font-size: 14px;
    font-weight: 600; cursor: pointer; box-shadow: -2px 2px 8px rgba(0,0,0,.18); font-family: inherit; }
  #arTab:hover { background: #2559b8; }
  #arTab .ar-dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #ff4d4f; margin-bottom: 6px; }
  #arTab .ar-dot[hidden] { display: none; }
  #arPanel { position: fixed; top: 0; right: 0; height: 100vh; width: min(420px, 100vw); z-index: 9001; background: #fff;
    box-shadow: -6px 0 24px rgba(0,0,0,.2); transform: translateX(105%); transition: transform .25s ease;
    display: flex; flex-direction: column; font-size: 14.5px; color: #1f2937; }
  #arPanel.open { transform: translateX(0); }
  #arPanel .ar-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px;
    background: #2f6fde; color: #fff; font-weight: 700; font-size: 16px; }
  #arPanel .ar-head button { background: transparent; border: none; color: #fff; font-size: 22px; cursor: pointer; line-height: 1; }
  #arPanel .ar-body { padding: 12px 14px; overflow-y: auto; flex: 1; }
  #arPanel .ar-note { font-size: 13px; color: #6b7280; margin: 2px 0 8px; line-height: 1.5; }
  #arText { width: 100%; box-sizing: border-box; min-height: 130px; resize: vertical; font-size: 15px; padding: 8px;
    border: 1px solid #cfd6e0; border-radius: 6px; font-family: inherit; }
  #arDrop { margin-top: 8px; border: 2px dashed #cfd6e0; border-radius: 8px; padding: 10px; text-align: center; color: #6b7280; font-size: 13px; }
  #arDrop.dragging { border-color: #2f6fde; background: #eef4ff; }
  #arPanel .ar-btns { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; margin-top: 6px; }
  #arPanel .ar-btn { border: 1px solid #cfd6e0; background: #fff; border-radius: 6px; padding: 5px 10px; font-size: 13.5px; cursor: pointer; font-family: inherit; }
  #arPanel .ar-btn:hover { background: #f3f6fa; }
  #arThumbs { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  #arThumbs .ar-thumb { position: relative; }
  #arThumbs img { width: 120px; height: 80px; object-fit: cover; border: 1px solid #cfd6e0; border-radius: 4px; cursor: zoom-in; }
  #arThumbs .ar-x { position: absolute; top: -6px; right: -6px; width: 20px; height: 20px; border-radius: 50%; border: none;
    background: #ef4444; color: #fff; font-size: 13px; line-height: 20px; cursor: pointer; padding: 0; }
  #arSend { width: 100%; margin-top: 10px; background: #2f6fde; color: #fff; border: none; border-radius: 6px; padding: 10px;
    font-size: 15.5px; font-weight: 700; cursor: pointer; font-family: inherit; }
  #arSend:disabled { background: #9db8ea; cursor: default; }
  #arStatus { margin-top: 6px; font-size: 13.5px; min-height: 1.2em; }
  #arPanel h4 { margin: 16px 0 6px; font-size: 14.5px; border-top: 1px solid #e5e7eb; padding-top: 12px; }
  #arHistory .ar-item { border: 1px solid #e5e7eb; border-radius: 6px; padding: 7px 9px; margin-bottom: 6px; font-size: 13.5px; }
  #arHistory .ar-meta { color: #6b7280; font-size: 12.5px; display: flex; justify-content: space-between; gap: 6px; }
  #arHistory .ar-st { border-radius: 10px; padding: 0 7px; font-size: 12px; white-space: nowrap; }
  #arHistory .st-未対応 { background: #fef3c7; color: #92400e; }
  #arHistory .st-対応中 { background: #dbeafe; color: #1e40af; }
  #arHistory .st-対応済み { background: #dcfce7; color: #166534; }
  #arHistory .ar-txt { white-space: pre-wrap; margin-top: 3px; max-height: 4.5em; overflow: hidden; }
  #arHistory .ar-reply { margin-top: 5px; background: #f0f7ff; border-left: 3px solid #2f6fde; padding: 4px 7px; white-space: pre-wrap; }
  #arZoom { position: fixed; inset: 0; z-index: 9100; background: rgba(0,0,0,.7); display: none; align-items: center; justify-content: center; cursor: zoom-out; }
  #arZoom img { max-width: 94vw; max-height: 94vh; background: #fff; }
  @media print { #arTab, #arPanel, #arZoom { display: none !important; } }`;

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function pad(n) { return String(n).padStart(2, "0"); }
  function nowText() { const d = new Date(); return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  function seenAt() { try { return localStorage.getItem(SEEN_KEY) || ""; } catch (e) { return ""; } }
  function setSeen(v) { try { localStorage.setItem(SEEN_KEY, v); } catch (e) {} }

  function build() {
    const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
    const tab = document.createElement("button");
    tab.id = "arTab"; tab.type = "button"; tab.title = "直してほしい点を、この画面から送れます";
    tab.innerHTML = `<span class="ar-dot" hidden></span>アプリ修正依頼`;
    document.body.appendChild(tab);
    const panel = document.createElement("div");
    panel.id = "arPanel";
    panel.innerHTML = `
      <div class="ar-head"><span>✏️ アプリ修正依頼</span><button type="button" id="arClose" title="閉じる">×</button></div>
      <div class="ar-body">
        <div class="ar-note">直してほしい点・ほしい機能を書いて「送信」を押してください。開いている画面の場所も一緒に送られます。</div>
        <textarea id="arText" placeholder="例：出荷待ちの一覧で、納期の近い順に並べてほしい"></textarea>
        <div id="arDrop">画像（スクリーンショット）を付けるときは、ここに<b>貼り付け（Ctrl＋V）</b>か<b>ドラッグ</b>
          <div class="ar-btns">
            <button type="button" class="ar-btn" id="arShot" title="この画面をそのまま画像にして付けます">📷 今の画面を付ける</button>
            <button type="button" class="ar-btn" id="arPick">🖼 画像を選ぶ</button>
          </div>
          <div class="ar-note" style="margin:6px 0 0;">画面の一部だけ切り取るときは Windows＋Shift＋S で範囲を選び、ここで Ctrl＋V</div>
          <input type="file" id="arFile" accept="image/*" multiple hidden>
        </div>
        <div id="arThumbs"></div>
        <button type="button" id="arSend">送信</button>
        <div id="arStatus"></div>
        <h4>これまでの依頼</h4>
        <div id="arHistory"><div class="ar-note">読み込み中…</div></div>
      </div>`;
    document.body.appendChild(panel);
    const zoom = document.createElement("div"); zoom.id = "arZoom"; zoom.innerHTML = "<img alt=''>"; document.body.appendChild(zoom);
    zoom.addEventListener("click", () => { zoom.style.display = "none"; });

    tab.addEventListener("click", () => { panel.classList.contains("open") ? close() : open(); });
    panel.querySelector("#arClose").addEventListener("click", close);
    panel.querySelector("#arPick").addEventListener("click", () => panel.querySelector("#arFile").click());
    panel.querySelector("#arFile").addEventListener("change", (ev) => { addFiles(ev.target.files); ev.target.value = ""; });
    panel.querySelector("#arShot").addEventListener("click", captureScreen);
    panel.querySelector("#arSend").addEventListener("click", send);
    panel.addEventListener("paste", (ev) => {
      const files = Array.from(ev.clipboardData ? ev.clipboardData.files : []).filter((f) => f.type.startsWith("image/"));
      if (files.length) { ev.preventDefault(); addFiles(files); }
    });
    const drop = panel.querySelector("#arDrop");
    ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.add("dragging"); }));
    ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.remove("dragging"); }));
    drop.addEventListener("drop", (ev) => addFiles(ev.dataTransfer.files));
    panel.querySelector("#arThumbs").addEventListener("click", (ev) => {
      const x = ev.target.closest("[data-ar-x]");
      if (x) { images.splice(Number(x.dataset.arX), 1); renderThumbs(); return; }
      const img = ev.target.closest("img");
      if (img) { zoom.querySelector("img").src = img.src; zoom.style.display = "flex"; }
    });
    panel.querySelector("#arHistory").addEventListener("click", async (ev) => {
      const b = ev.target.closest("[data-ar-imgs]");
      if (!b) return;
      const id = b.dataset.arImgs, n = Number(b.dataset.n) || 0;
      for (let i = 0; i < n; i++) {
        const d = await db.collection(COL).doc(`appRequestImg_${id}_${i}`).get();
        if (d.exists) { zoom.querySelector("img").src = d.data().data; zoom.style.display = "flex"; break; }
      }
    });
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && panel.classList.contains("open") && zoom.style.display !== "flex") close(); });
  }

  function open() {
    document.getElementById("arPanel").classList.add("open");
    setTimeout(() => document.getElementById("arText").focus(), 260);
    loadHistory();
  }
  function close() { document.getElementById("arPanel").classList.remove("open"); }

  // 画像を縮小してJPEGのdataURLにする(1ドキュメントに入る大きさまで小さくする)
  async function toDataUrl(source) {
    const img = source instanceof HTMLCanvasElement ? source : await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(source);
      const im = new Image();
      im.onload = () => { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = () => { URL.revokeObjectURL(url); reject(new Error("画像を読み込めませんでした")); };
      im.src = url;
    });
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    for (const [edge, q] of [[1800, 0.8], [1500, 0.72], [1200, 0.65], [900, 0.6], [700, 0.5]]) {
      const s = Math.min(1, edge / Math.max(w0, h0));
      const c = document.createElement("canvas");
      c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
      const ctx = c.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const d = c.toDataURL("image/jpeg", q);
      if (d.length <= MAX_DATAURL) return d;
    }
    throw new Error("画像が大きすぎます");
  }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
    const status = document.getElementById("arStatus");
    for (const f of files) {
      if (images.length >= MAX_IMAGES) { status.textContent = `画像は${MAX_IMAGES}枚までです。`; break; }
      try { images.push(await toDataUrl(f)); } catch (e) { status.textContent = `「${f.name}」を付けられませんでした。`; }
    }
    renderThumbs();
  }

  function renderThumbs() {
    document.getElementById("arThumbs").innerHTML = images.map((d, i) =>
      `<div class="ar-thumb"><img src="${d}" alt="画像${i + 1}"><button type="button" class="ar-x" data-ar-x="${i}" title="外す">×</button></div>`).join("");
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script"); s.src = src; s.onload = resolve; s.onerror = () => reject(new Error("読み込めませんでした"));
      document.head.appendChild(s);
    });
  }

  // 今の画面を画像にする(パネルは写さない)
  async function captureScreen() {
    const status = document.getElementById("arStatus");
    if (images.length >= MAX_IMAGES) { status.textContent = `画像は${MAX_IMAGES}枚までです。`; return; }
    status.textContent = "画面を撮っています…";
    try {
      if (!window.html2canvas) await loadScript("https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js");
      const panel = document.getElementById("arPanel"), tab = document.getElementById("arTab");
      panel.style.visibility = "hidden"; tab.style.visibility = "hidden";
      let canvas;
      try {
        canvas = await window.html2canvas(document.body, {
          x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight,
          windowWidth: document.documentElement.clientWidth, scale: 1, useCORS: true, logging: false, backgroundColor: "#ffffff",
          ignoreElements: (el) => el.id === "arPanel" || el.id === "arTab" || el.id === "arZoom",
        });
      } finally {
        panel.style.visibility = ""; tab.style.visibility = "";
      }
      images.push(await toDataUrl(canvas));
      renderThumbs();
      status.textContent = "今の画面を付けました。";
    } catch (e) {
      console.error("画面を撮れませんでした", e);
      status.textContent = "画面を撮れませんでした。Windows＋Shift＋S で切り取って Ctrl＋V で貼り付けてください。";
    }
  }

  async function send() {
    if (sending) return;
    const text = document.getElementById("arText").value.trim();
    const status = document.getElementById("arStatus");
    if (!text && !images.length) { status.textContent = "直してほしい内容を書いてください。"; return; }
    sending = true;
    const btn = document.getElementById("arSend"); btn.disabled = true; btn.textContent = "送信中…";
    try {
      const ref = db.collection(COL).doc();
      const id = ref.id;
      for (let i = 0; i < images.length; i++) {
        await db.collection(COL).doc(`appRequestImg_${id}_${i}`).set({ kind: "appRequestImg", reqId: id, n: i, data: images[i] });
      }
      const user = auth.currentUser;
      await db.collection(COL).doc(`appRequest_${id}`).set({
        kind: "appRequest", text, imageCount: images.length,
        page: location.pathname.split("/").pop() + location.search, pageTitle: document.title,
        by: user ? user.email : "", on: typeof deviceId === "function" ? deviceId() : "",
        screen: `${window.innerWidth}x${window.innerHeight}`,
        at: firebase.firestore.FieldValue.serverTimestamp(), atText: nowText(), status: "未対応",
      });
      document.getElementById("arText").value = "";
      images = []; renderThumbs();
      status.textContent = "✅ 送信しました。ありがとうございます。対応したら下の「これまでの依頼」に返事が出ます。";
      loadHistory();
    } catch (e) {
      console.error("送信できませんでした", e);
      status.textContent = "送信できませんでした。通信を確かめて、もう一度押してください。";
    } finally {
      sending = false; btn.disabled = false; btn.textContent = "送信";
    }
  }

  async function loadHistory() {
    const box = document.getElementById("arHistory");
    try {
      const snap = await db.collection(COL).where("kind", "==", "appRequest").get();
      history = snap.docs.map((d) => ({ id: d.id.replace(/^appRequest_/, ""), ...d.data() }))
        .sort((a, b) => String(b.atText || "").localeCompare(String(a.atText || "")));
      renderHistory();
      markRepliesSeen();
    } catch (e) {
      console.error("依頼の一覧を読み込めませんでした", e);
      box.innerHTML = `<div class="ar-note">一覧を読み込めませんでした。</div>`;
    }
  }

  function renderHistory() {
    const box = document.getElementById("arHistory");
    box.innerHTML = history.length ? history.slice(0, 20).map((r) => `
      <div class="ar-item">
        <div class="ar-meta"><span>${esc(r.atText || "")}・${esc((r.by || "").split("@")[0])}</span><span class="ar-st st-${esc(r.status || "未対応")}">${esc(r.status || "未対応")}</span></div>
        <div class="ar-txt">${esc(r.text || "")}</div>
        ${r.imageCount ? `<button type="button" class="ar-btn" style="margin-top:4px;" data-ar-imgs="${esc(r.id)}" data-n="${Number(r.imageCount) || 0}">🖼 画像 ${Number(r.imageCount)}枚</button>` : ""}
        ${r.reply ? `<div class="ar-reply">💬 ${esc(r.reply)}${r.repliedAtText ? `<div class="ar-meta">${esc(r.repliedAtText)}</div>` : ""}</div>` : ""}
      </div>`).join("") : `<div class="ar-note">まだありません。</div>`;
  }

  // 返事が来たらタブに赤い点を出す(パネルを開いたら消す)
  function latestReply(list) { return list.reduce((m, r) => (r.repliedAtText && r.repliedAtText > m ? r.repliedAtText : m), ""); }
  function markRepliesSeen() {
    const latest = latestReply(history);
    if (latest) setSeen(latest);
    document.querySelector("#arTab .ar-dot").hidden = true;
  }
  async function checkReplies() {
    try {
      const snap = await db.collection(COL).where("kind", "==", "appRequest").get();
      const latest = latestReply(snap.docs.map((d) => d.data()));
      document.querySelector("#arTab .ar-dot").hidden = !(latest && latest > seenAt());
    } catch (e) { /* 使えない人・通信なしのときは何もしない */ }
  }

  async function start() {
    if (typeof auth === "undefined" || typeof db === "undefined") return;
    const user = await (typeof waitForAuthUser === "function" ? waitForAuthUser() : Promise.resolve(auth.currentUser));
    if (!user) return;
    build();
    checkReplies();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
