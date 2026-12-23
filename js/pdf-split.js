/* ==========================================================
   未来栄株式会社 図面管理システム  1つのPDFを書類ごとに分ける
   ----------------------------------------------------------
   客先から「注文書＋図面」が1つのPDFで届いたときに、アップロードの前に分ける。
   ページの小さい画像を並べ、ページごとに書類の種類を選んでもらう。
     ・「図面」のページは1ページずつ別のファイルにする(図面は図番ごとに見たいので)。
       ただし「まとめる」で前の図面のページを選んだページは、その図面と1つのファイルにする
       (1つの製品の図面が2枚以上あるとき。2026-12-13 社長のリクエスト。
        2026-12-15 から離れたページ(例：1ページと5ページ)ともまとめられる。
        ファイル名は続いたページなら「…_図面_p5-6.pdf」、離れたページなら「…_図面_p1+5.pdf」)
     ・それ以外は、同じ種類が続くページを1つのファイルにまとめる
     ・「保存しない」を選んだページは捨てる
   使う部品(CDN、分けるときだけ読み込む)：pdf.js(小さい画像)、pdf-lib(切り出し)
   ========================================================== */

const SPLIT_PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/";
const SPLIT_PDFLIB = "https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/pdf-lib.min.js";
const SPLIT_SKIP = "__skip__";

function loadScriptOnce(src) {
  if (document.querySelector(`script[data-src="${src}"]`)) {
    return document.querySelector(`script[data-src="${src}"]`)._ready;
  }
  const s = document.createElement("script");
  s.src = src;
  s.dataset.src = src;
  s._ready = new Promise((resolve, reject) => {
    s.onload = resolve;
    s.onerror = () => reject(new Error("PDFの部品を読み込めませんでした。インターネット接続を確認してください。"));
  });
  document.head.appendChild(s);
  return s._ready;
}

async function splitPartsReady() {
  if (!window.pdfjsLib) await loadScriptOnce(SPLIT_PDFJS + "pdf.min.js");
  if (!window.PDFLib) await loadScriptOnce(SPLIT_PDFLIB);
  pdfjsLib.GlobalWorkerOptions.workerSrc = SPLIT_PDFJS + "pdf.worker.min.js";
}

function isPdfFile(file) {
  return file && (file.type === "application/pdf" || /\.pdf$/i.test(file.name));
}

function ensureSplitModal() {
  if (document.getElementById("splitModal")) return;
  const el = document.createElement("div");
  el.className = "modal-overlay";
  el.id = "splitModal";
  el.innerHTML = `
    <div class="modal-box modal-box-split">
      <div class="modal-head">
        <h3 id="splitTitle">PDFを書類ごとに分ける</h3>
        <button type="button" class="modal-close" id="splitClose" title="閉じる">&times;</button>
      </div>
      <div class="modal-body">
        <div class="field-note" style="margin-bottom:10px;">ページごとに書類の種類を選んでください。
          「図面」は1ページずつ別の書類に、それ以外は同じ種類が続くページを1つにまとめます。要らないページは「保存しない」を選びます。<br>
          <b>1つの製品の図面が2枚以上あるとき</b>は、2枚目以降のページの「まとめる」で、まとめたいページを選ぶと1つの図面になります（離れたページ同士でもまとめられます）。</div>
        <div id="splitPages" class="split-pages"></div>
      </div>
      <div class="modal-foot">
        <span id="splitSummary" class="field-note"></span>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" id="splitCancel">キャンセル</button>
          <button type="button" class="btn btn-primary" id="splitOk">この内容で分ける</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(el);
}

/**
 * PDFを分ける画面を開く。分け終わったら [{ file, docType }] を返す(キャンセルなら null)。
 * types: 選べる書類の種類
 */
async function openPdfSplitter(file, types) {
  ensureSplitModal();
  const modal = document.getElementById("splitModal");
  const area = document.getElementById("splitPages");
  document.getElementById("splitTitle").textContent = `PDFを書類ごとに分ける — ${file.name}`;
  area.innerHTML = `<div class="empty-state">ページを読み込んでいます…</div>`;
  modal.classList.add("open");

  await splitPartsReady();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const n = pdf.numPages;
  const firstType = types.includes("客先からの注文書") ? "客先からの注文書" : types[0];
  const restType = types.includes("図面") ? "図面" : types[0];
  area.innerHTML = Array.from({ length: n }, (_, i) => `
    <div class="split-page">
      <div class="split-thumb"><canvas data-page="${i}"></canvas></div>
      <div class="split-label">${i + 1}ページ</div>
      <select data-split="${i}">
        ${types.map((t) => `<option value="${t}" ${t === (i === 0 ? firstType : restType) ? "selected" : ""}>${t}</option>`).join("")}
        <option value="${SPLIT_SKIP}">保存しない</option>
      </select>
      ${i > 0 ? `<label class="split-join" data-join-label="${i}">まとめる <select data-join="${i}"><option value="">しない</option></select></label>` : ""}
      <div class="split-group" data-group-label="${i}"></div>
    </div>`).join("");

  const types_ = () => Array.from(area.querySelectorAll("[data-split]")).map((s) => s.value);
  // 「まとめる」は、このページが「図面」で、前に「図面」のページがあるときだけ選べる。
  // 選べる相手は、前にある「図面」のページ(離れていてもよい)
  const joinTargets = (sel, i) => sel.slice(0, i).map((t, j) => (t === "図面" ? j : -1)).filter((j) => j >= 0);
  const joinOf = (i) => {
    const b = area.querySelector(`[data-join="${i}"]`);
    return b && b.value !== "" ? Number(b.value) : -1;
  };
  const groupsOf = () => {
    const sel = types_();
    const groups = [];
    const groupOfPage = {};
    sel.forEach((type, i) => {
      if (type === SPLIT_SKIP) return;
      const j = type === "図面" ? joinOf(i) : -1;
      if (j >= 0 && j < i && sel[j] === "図面" && groupOfPage[j]) {
        groupOfPage[j].pages.push(i);
        groupOfPage[i] = groupOfPage[j];
        return;
      }
      const last = groups[groups.length - 1];
      const contiguous = last && last.type === type && last.pages[last.pages.length - 1] === i - 1;
      if (contiguous && type !== "図面") { last.pages.push(i); groupOfPage[i] = last; return; }
      const g = { type, pages: [i] };
      groups.push(g);
      groupOfPage[i] = g;
    });
    return groups;
  };
  const showSummary = () => {
    const sel = types_();
    // 「まとめる」の欄は、まとめられるページだけに出す。相手の候補は、前にある図面のページ
    area.querySelectorAll("[data-join-label]").forEach((label) => {
      const i = Number(label.dataset.joinLabel);
      const box = label.querySelector("select");
      const targets = sel[i] === "図面" ? joinTargets(sel, i) : [];
      const keep = targets.includes(Number(box.value)) && box.value !== "" ? box.value : "";
      box.innerHTML = `<option value="">しない</option>` +
        targets.slice().reverse().map((j) => `<option value="${j}">${j + 1}ページと</option>`).join("");
      box.value = keep;
      label.style.display = targets.length ? "" : "none";
    });
    const g = groupsOf();
    // まとめた図面のページには「図面①(1・5ページ)」のように、どのページと1つになるかを出す
    area.querySelectorAll(".split-page").forEach((el) => el.classList.remove("is-joined"));
    area.querySelectorAll("[data-group-label]").forEach((el) => { el.textContent = ""; });
    let no = 0;
    g.filter((x) => x.type === "図面" && x.pages.length > 1).forEach((x) => {
      no++;
      const text = `まとめた図面${no}（${x.pages.map((p) => p + 1).join("・")}ページ）`;
      x.pages.forEach((p) => {
        area.querySelector(`[data-group-label="${p}"]`).textContent = text;
        area.querySelector(`[data-split="${p}"]`).closest(".split-page").classList.add("is-joined");
      });
    });
    const multi = g.filter((x) => x.type === "図面" && x.pages.length > 1).length;
    document.getElementById("splitSummary").textContent = `${g.length}つの書類に分けます` +
      (multi ? `（2枚以上をまとめた図面 ${multi}つ）` : "");
  };
  area.onchange = showSummary;
  showSummary();

  // 小さい画像(1ページずつ描く)
  for (let i = 0; i < n; i++) {
    const page = await pdf.getPage(i + 1);
    const vp = page.getViewport({ scale: 1 });
    const scale = 180 / Math.max(vp.width, vp.height);
    const view = page.getViewport({ scale });
    const canvas = area.querySelector(`canvas[data-page="${i}"]`);
    canvas.width = view.width;
    canvas.height = view.height;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: view }).promise;
  }


  return new Promise((resolve) => {
    const close = (result) => {
      modal.classList.remove("open");
      area.innerHTML = "";
      resolve(result);
    };
    document.getElementById("splitCancel").onclick = () => close(null);
    document.getElementById("splitClose").onclick = () => close(null);
    document.getElementById("splitOk").onclick = async () => {
      const groups = groupsOf();
      if (!groups.length) return toast("保存するページを1つ以上選んでください。");
      const src = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
      const base = file.name.replace(/\.pdf$/i, "");
      const counter = {};
      const parts = [];
      for (const g of groups) {
        const out = await PDFLib.PDFDocument.create();
        (await out.copyPages(src, g.pages)).forEach((p) => out.addPage(p));
        const data = await out.save();
        counter[g.type] = (counter[g.type] || 0) + 1;
        // 続いたページは「p5-6」、離れたページは「p1+5」
        const nums = g.pages.map((p) => p + 1);
        const contiguous = nums.every((v, k) => k === 0 || v === nums[k - 1] + 1);
        const pagesText = nums.length === 1 ? `p${nums[0]}` : contiguous ? `p${nums[0]}-${nums[nums.length - 1]}` : `p${nums.join("+")}`;
        parts.push({
          docType: g.type,
          file: new File([data], `${base}_${g.type}_${pagesText}.pdf`, { type: "application/pdf" }),
        });
      }
      close(parts);
    };
  });
}

/* ---------- 既にある図面にページを足す(2026-12-15 社長のリクエスト) ----------
   図面(PDF)に、別のPDFや画像のページを「何ページ目に入れるか」を選んで入れる。
   書類の中身だけを書き換える(overwriteOrderFile)ので、表の行との紐づけは切れない。 */

// 足すファイル(PDF・JPG・PNG)をPDFにする
async function fileToPdfDoc(file) {
  if (isPdfFile(file)) return PDFLib.PDFDocument.load(new Uint8Array(await file.arrayBuffer()), { ignoreEncryption: true });
  const isPng = file.type === "image/png" || /\.png$/i.test(file.name);
  const isJpg = file.type === "image/jpeg" || /\.jpe?g$/i.test(file.name);
  if (!isPng && !isJpg) throw new Error(`「${file.name}」はPDF・JPG・PNGではないので、図面に足せません。`);
  const doc = await PDFLib.PDFDocument.create();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const img = isPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  // 長い辺をA3(420mm = 1191pt)にそろえる
  const k = 1191 / Math.max(img.width, img.height);
  const page = doc.addPage([img.width * k, img.height * k]);
  page.drawImage(img, { x: 0, y: 0, width: img.width * k, height: img.height * k });
  return doc;
}

function ensureInsertModal() {
  if (document.getElementById("insertPageModal")) return;
  const el = document.createElement("div");
  el.className = "modal-overlay";
  el.id = "insertPageModal";
  el.innerHTML = `
    <div class="modal-box">
      <div class="modal-head">
        <h3>図面にページを足す</h3>
        <button type="button" class="modal-close" id="insertClose" title="閉じる">&times;</button>
      </div>
      <div class="modal-body">
        <div id="insertInfo" class="field-note" style="margin-bottom:10px;"></div>
        <label class="field-label" for="insertPos">足すページを何ページ目に入れますか</label>
        <select id="insertPos" class="insert-pos"></select>
        <div id="insertNote" class="field-note" style="margin-top:8px;"></div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" id="insertCancel">キャンセル</button>
          <button type="button" class="btn btn-primary" id="insertOk">この位置に入れる</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(el);
}

/**
 * 図面(baseBlob)に files のページを足した新しいPDF(File)を返す。キャンセルなら null。
 * 入れる位置は画面で選んでもらう(初めは「最後」)。
 */
async function insertPagesIntoDrawing(baseBlob, baseName, files) {
  await splitPartsReady();
  const base = await PDFLib.PDFDocument.load(new Uint8Array(await baseBlob.arrayBuffer()), { ignoreEncryption: true });
  const adds = [];
  for (const f of files) adds.push(await fileToPdfDoc(f));
  const n = base.getPageCount();
  const addCount = adds.reduce((s, d) => s + d.getPageCount(), 0);

  ensureInsertModal();
  const modal = document.getElementById("insertPageModal");
  const pos = document.getElementById("insertPos");
  document.getElementById("insertInfo").innerHTML =
    `「${escapeHtml(baseName)}」（今 ${n}ページ）に、「${files.map((f) => escapeHtml(f.name)).join("」「")}」の ${addCount}ページを足します。`;
  pos.innerHTML = Array.from({ length: n + 1 }, (_, i) =>
    `<option value="${i}" ${i === n ? "selected" : ""}>${i + 1}ページ目${i === n ? "（最後）" : i === 0 ? "（先頭）" : ""}</option>`).join("");
  const note = () => {
    const i = Number(pos.value);
    document.getElementById("insertNote").textContent = i === n
      ? `今の${n}ページの後ろに付きます。`
      : `今の${i + 1}ページ目から後ろは、${addCount}ページずつ後ろにずれます。`;
  };
  pos.onchange = note;
  note();
  modal.classList.add("open");

  const at = await new Promise((resolve) => {
    const close = (v) => { modal.classList.remove("open"); resolve(v); };
    document.getElementById("insertCancel").onclick = () => close(null);
    document.getElementById("insertClose").onclick = () => close(null);
    document.getElementById("insertOk").onclick = () => close(Number(pos.value));
  });
  if (at === null) return null;

  let k = at;
  for (const d of adds) {
    const pages = await base.copyPages(d, d.getPageIndices());
    pages.forEach((p) => base.insertPage(k++, p));
  }
  const data = await base.save();
  return new File([data], baseName, { type: "application/pdf" });
}

/* ---------- 図面のページを消す(2026-12-23 社長のリクエスト：まちがって足したページを消したい) ---------- */
function ensureRemovePageModal() {
  if (document.getElementById("removePageModal")) return;
  const el = document.createElement("div");
  el.className = "modal-overlay";
  el.id = "removePageModal";
  el.innerHTML = `
    <div class="modal-box modal-box-split">
      <div class="modal-head">
        <h3>図面のページを消す</h3>
        <button type="button" class="modal-close" id="removePageClose" title="閉じる">&times;</button>
      </div>
      <div class="modal-body">
        <div id="removePageInfo" class="field-note" style="margin-bottom:10px;"></div>
        <div id="removePageList" class="split-pages"></div>
        <div id="removePageNote" class="field-note" style="margin-top:10px;"></div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="form-actions">
          <button type="button" class="btn btn-ghost" id="removePageCancel">キャンセル</button>
          <button type="button" class="btn btn-danger" id="removePageOk" disabled>チェックしたページを消す</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(el);
}

/**
 * 図面(baseBlob)から、画面でチェックしたページを消した新しいPDF(File)を返す。キャンセルなら null。
 * 全部のページは消せない(図面ごと消すときは「削除」)。
 */
async function removePagesFromDrawing(baseBlob, baseName) {
  await splitPartsReady();
  const bytes = new Uint8Array(await baseBlob.arrayBuffer());
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const n = pdf.numPages;
  ensureRemovePageModal();
  const modal = document.getElementById("removePageModal");
  const list = document.getElementById("removePageList");
  const ok = document.getElementById("removePageOk");
  document.getElementById("removePageInfo").innerHTML =
    `「${escapeHtml(baseName)}」（${n}ページ）のうち、消すページにチェックを入れてください。`;
  list.innerHTML = Array.from({ length: n }, (_, i) => `
    <label class="split-page remove-page">
      <div class="split-thumb"><canvas data-rm-page="${i}" width="1" height="1"></canvas></div>
      <div class="split-label">${i + 1}ページ</div>
      <span class="check-label"><input type="checkbox" data-rm="${i}"> 消す</span>
    </label>`).join("");
  const picked = () => Array.from(list.querySelectorAll("[data-rm]:checked")).map((c) => Number(c.dataset.rm));
  const note = () => {
    const p = picked();
    list.querySelectorAll(".remove-page").forEach((el, i) => el.classList.toggle("is-removed", p.includes(i)));
    const all = p.length >= n;
    ok.disabled = !p.length || all;
    document.getElementById("removePageNote").textContent = all
      ? "全部のページは消せません（図面ごと消すときは、図面の行の「削除」を使ってください）。"
      : p.length ? `${p.map((i) => i + 1).join("・")}ページ目を消して、${n - p.length}ページの図面にします。` : "";
  };
  list.onchange = note;
  note();
  modal.classList.add("open");
  // 小さい画像(1ページずつ描く)
  (async () => {
    for (let i = 0; i < n; i++) {
      const page = await pdf.getPage(i + 1);
      const vp = page.getViewport({ scale: 1 });
      const view = page.getViewport({ scale: 180 / Math.max(vp.width, vp.height) });
      const canvas = list.querySelector(`canvas[data-rm-page="${i}"]`);
      if (!canvas) return;
      canvas.width = view.width;
      canvas.height = view.height;
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: view }).promise;
    }
  })().catch((err) => console.warn("ページの小さい画像を描けませんでした", err));

  const removeIdx = await new Promise((resolve) => {
    const close = (v) => { modal.classList.remove("open"); resolve(v); };
    document.getElementById("removePageCancel").onclick = () => close(null);
    document.getElementById("removePageClose").onclick = () => close(null);
    ok.onclick = () => {
      const p = picked();
      if (!p.length || p.length >= n) return;
      if (!confirm(`${p.map((i) => i + 1).join("・")}ページ目を消しますか？（元には戻せません）`)) return;
      close(p);
    };
  });
  if (!removeIdx) return null;
  const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
  removeIdx.sort((a, b) => b - a).forEach((i) => doc.removePage(i));
  const data = await doc.save();
  return new File([data], baseName, { type: "application/pdf" });
}

/* ---------- 図面をまとめて印刷(2026-12-23 作業者の方の要望：1つずつ開いて印刷するのが手間) ----------
   items: [{ name, mimeType, load: () => Promise<Blob> }] を順に1つのPDFにまとめ、新しいタブで開く。
   開いた画面(Edgeなどのブラウザ)の印刷ボタンで、まとめて印刷できる。PDF・JPG・PNG以外は入れない。 */
async function mergeDrawingsToPdf(items, onProgress) {
  await splitPartsReady();
  const out = await PDFLib.PDFDocument.create();
  const skipped = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (onProgress) onProgress(i + 1, items.length, it.name);
    try {
      const blob = await it.load();
      const doc = await fileToPdfDoc(new File([blob], it.name, { type: blob.type || it.mimeType || "" }));
      const pages = await out.copyPages(doc, doc.getPageIndices());
      pages.forEach((p) => out.addPage(p));
    } catch (err) {
      console.warn("図面をまとめられませんでした", it.name, err);
      skipped.push(it.name);
    }
  }
  return { bytes: out.getPageCount() ? await out.save() : null, pages: out.getPageCount(), skipped };
}

async function printDrawingsTogether(items, title, statusEl) {
  if (!items.length) return toast("印刷できる図面がありません。");
  // ポップアップとして止められないよう、押したときにタブを開いておく
  const win = window.open("", "_blank");
  if (win) win.document.write(`<p style="font-family:sans-serif;padding:24px;">図面をまとめています…（${items.length}件）</p>`);
  const say = (t) => { if (statusEl) statusEl.textContent = t; };
  try {
    const r = await mergeDrawingsToPdf(items, (i, n) => say(`図面をまとめています… ${i} / ${n}`));
    if (!r.bytes) {
      if (win) win.close();
      say("");
      return toast("印刷できる図面がありません（PDF・JPG・PNGの図面だけをまとめられます）。");
    }
    const url = URL.createObjectURL(new Blob([r.bytes], { type: "application/pdf" }));
    if (win) win.location.href = url;
    else window.open(url, "_blank");
    setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
    say(`✅ ${title ? title + "の" : ""}図面${items.length - r.skipped.length}件（${r.pages}ページ）を1つにまとめて、新しいタブで開きました。そのタブの🖨（印刷）から印刷してください。` +
      (r.skipped.length ? `（PDF・JPG・PNGでない図面${r.skipped.length}件は入れていません：${r.skipped.join("、")}）` : ""));
  } catch (err) {
    if (win) win.close();
    console.error("図面をまとめられませんでした", err);
    say(`図面をまとめられませんでした。${err.message || ""}`);
  }
}
