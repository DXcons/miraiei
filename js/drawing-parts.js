/* =========================================================
   未来栄株式会社 図面管理システム  図面の図番・品名・数量
   ---------------------------------------------------------
   書類の一覧の「図面」1枚ごとに、図面に書かれた正式な図番・品名・数量を入れる欄を出す。
   入れた内容は突き合わせ表の行(caseItems)になり、drawingFileId でその図面と結びつく。
   注文書・納品書・請求書の品物は表の行から作るので、そのまま使われる。

   使い方(案件ページ・進行中の「書類」画面)：
     const editor = createDrawingPartsEditor({
       rows: () => 案件の表の行の配列,
       customer: () => 客先名, productCode: () => 品番,
       rerender: () => 書類の一覧を描き直す,
       onSaved: (row) => 行が増えた・変わったあと(任意),
       drawingFiles: () => この案件の「図面」の書類(orderFiles)の配列,
       refFiles: () => 数量などの手がかりになる書類(客先からの注文書・注文メールなど)の配列,
       request: () => AI読み取りの依頼に入れる案件の情報 { caseKey, orderId, customer, caseCode, title },
     });
     書類の一覧の図面の下に editor.html(ファイルID)、図面の見出しの下に editor.aiBarHtml() を入れ、
     一覧の入れ物で editor.bind(入れ物) を1回呼ぶ。開いたときに await editor.refresh() で依頼の状態とAIの下書きを読む。

   AI読み取り(2026-11-03〜)：
     「🤖 AIで読み取りを依頼」を押すと aiRequests に依頼が入る。管理者のPCの見回り(03_未来栄/AI読み取り/ai_worker.py)が
     依頼を見つけると、図面と注文書をClaude Codeで読み、結果を orderFiles/{ID}.aiDraft に書く。
     画面ではAIの結果を「下書き」として欄に入れ、人が図面と見くらべて「登録」する(自動では登録しない)。
   ========================================================= */

const AI_REQUEST_COLLECTION = "aiRequests";
// 図面の無い部品(2026-12-20 社長のリクエスト「図面が無い製品もあるので、部品登録できるように」)。
// 書類の一覧の最後に、図面に結びつかない部品の欄を出す(editor.html(NO_DRAWING))
const NO_DRAWING = "__nodrawing__";

// この案件のAI読み取りの依頼(新しい順)
async function fetchAiRequests(key) {
  const snap = await db.collection(AI_REQUEST_COLLECTION).where("key", "==", key).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => String(b.requestedAtText || "").localeCompare(String(a.requestedAtText || "")));
}

async function addAiRequest(data) {
  const now = new Date();
  const ref = await db.collection(AI_REQUEST_COLLECTION).add({
    ...data,
    status: "pending",
    requestedBy: auth.currentUser ? auth.currentUser.email : "",
    requestedAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    requestedAt: firebase.firestore.FieldValue.serverTimestamp(),
  });
  return ref.id;
}

/* AIの下書きの部品のうち、人の確認が要るもの(2026-12-04)。
   見回り(ai_worker.py)が check を付けるようになった。それより前の下書きは、メモの言葉と空欄から判断する。
   「単価欄が無いので金額÷数量で出した」のような、ただの説明のメモは要確認にしない。 */
const AI_CHECK_WORDS = /不鮮明|読みにく|読みづら|読めな|読み取れ|判読|かすれ|可能性|見当たら|不明|推定|要確認|自信|判別|あいまい|曖昧|食い違|一致しな|異なる/;
function aiPartNeedsCheck(p) {
  if (!p) return false;
  if (!String(p.drawingNo || "").trim() || p.qty === null || p.qty === undefined || p.qty === "") return true;
  if (typeof p.check === "boolean") return p.check;
  return AI_CHECK_WORDS.test(String(p.note || ""));
}

function createDrawingPartsEditor(ctx) {
  // まだ保存していない入力(図番を入れて「登録」を押す前)。ファイルID → [{ drawingNo, productName, qty }]
  const drafts = new Map();
  const aiDrafts = new Map(); // ファイルID → AIの読み取り結果 { parts: [...], readAtText }
  let aiRequests = [];        // この案件の依頼(新しい順)

  function linkedRows(fileId) {
    // 図面の無い部品：アップロードした図面にも、取り込んだ図面にも結びついていない行
    if (fileId === NO_DRAWING) return ctx.rows().filter((r) => !r.drawingFileId && !r.drawingId);
    return ctx.rows().filter((r) => r.drawingFileId === fileId);
  }

  // 結びついた行が無い図面には、AIの下書き(あれば)か空の入力欄を出しておく
  function draftsOf(fileId) {
    if (!drafts.has(fileId)) {
      const ai = aiDrafts.get(fileId);
      let list = [];
      // 図面の無い部品の欄は、「＋ 図面の無い部品を追加」を押したときだけ入力欄を出す
      if (fileId !== NO_DRAWING && !linkedRows(fileId).length) {
        list = ai && (ai.parts || []).length
          ? ai.parts.map((p) => ({ drawingNo: p.drawingNo || "", productName: p.productName || "", qty: p.qty ?? 1,
              orderUnitPrice: p.orderUnitPrice ?? "", makeBy: "", ai: true, note: p.note || "", check: aiPartNeedsCheck(p) }))
          : [{ drawingNo: "", productName: "", qty: 1, orderUnitPrice: "", makeBy: "" }];
      }
      drafts.set(fileId, list);
    }
    return drafts.get(fileId);
  }

  const isBlankDraft = (d) => !d.ai && !String(d.drawingNo || "").trim() && !String(d.productName || "").trim();

  // 依頼の状態と、各図面のAIの下書きを読み直す(書類の画面を開いたとき)
  async function refresh() {
    const req = ctx.request ? ctx.request() : null;
    if (!req || !ctx.productCode()) return;
    try {
      aiRequests = await fetchAiRequests(req.key);
    } catch (err) {
      console.warn("AI読み取りの依頼を読めませんでした(Firestoreのルールに aiRequests が必要です)", err);
      aiRequests = [];
    }
    for (const f of ctx.drawingFiles()) {
      try {
        const snap = await db.collection(ORDER_FILE_COLLECTION).doc(f.id).get();
        const ai = snap.exists ? snap.data().aiDraft : null;
        if (ai) aiDrafts.set(f.id, ai);
        else aiDrafts.delete(f.id);
      } catch (err) {
        console.warn("AIの下書きを読めませんでした", err);
      }
      // まだ何も入れていない欄は、AIの下書きで入れ直す
      const ds = drafts.get(f.id);
      if (ds && ds.every(isBlankDraft)) drafts.delete(f.id);
    }
  }

  // 図番がまだ入っていない(行が無く、AIの下書きも無い)図面
  function unreadDrawings() {
    return ctx.drawingFiles().filter((f) => !linkedRows(f.id).length && !aiDrafts.has(f.id));
  }

  // 図面の見出しの下に出す「AIで読み取りを依頼」と依頼の状態
  function aiBarHtml() {
    if (!ctx.request || !ctx.productCode() || !ctx.drawingFiles().length) return "";
    const last = aiRequests[0];
    const waiting = last && (last.status === "pending" || last.status === "working");
    const n = unreadDrawings().length;
    let status = "";
    // 枚数が多い依頼は10枚ずつ読む。途中経過や、使用量の上限で一時停止したときは見回りが message に書く(2026-12-03)
    if (last && last.status === "pending" && last.message) status = `⏳ ${escapeHtml(last.requestedAtText || "")} に依頼済み。${escapeHtml(last.message)}（読み終えた図面から下書きが入ります）`;
    else if (last && last.status === "pending") status = `⏳ ${escapeHtml(last.requestedAtText || "")} に依頼済み。管理者のPCが読み取ると、図番・品名・数量・単価の欄に下書きが入ります（読み取りは平日9:00〜22:00。時間外の依頼は次の平日の朝に読み取ります）。`;
    else if (last && last.status === "working") status = `🤖 いま読み取っています${last.doneCount ? `（${Number(last.doneCount)}枚まで済み。読み終えた図面から下書きが入ります）` : ""}。少し待ってから画面を開き直してください。`;
    else if (last && last.status === "done") {
      // 見回りの「気になる点 N件」は説明だけのメモも数えていたので、画面では下の表の件数を出す
      const msg = String(last.message || "").replace(/（(気になる点|確認が必要なもの) \d+件）/, "");
      const nCheck = checkItems().length;
      status = `✅ ${escapeHtml(last.doneAtText || "")} に読み取りました。${escapeHtml(msg)}${nCheck ? `（確認が必要なもの ${nCheck}件：下の表）` : ""}`;
    }
    else if (last && last.status === "error") status = `⚠ 読み取りできませんでした：${escapeHtml(last.message || "")}`;
    return `
      <div class="dp-ai-bar">
        <button type="button" class="btn btn-secondary btn-sm" data-dp-ai-request ${waiting || !n ? "disabled" : ""}
          title="図面と注文書をAIが読んで、図番・品名・数量・単価（注文書に書かれていれば）の下書きを入れます。結果は人が確認して「登録」します">
          🤖 AIで読み取りを依頼（管理者に通知）${n ? `　${n}枚` : ""}</button>
        <span class="dp-ai-status">${status || (n ? "" : "図番がまだの図面はありません。")}</span>
      </div>
      ${checkTableHtml()}`;
  }

  // AIの下書きのうち、まだ登録していない図面で確認が要るもの { file, part }
  function checkItems() {
    const out = [];
    ctx.drawingFiles().forEach((f) => {
      if (linkedRows(f.id).length) return; // 登録済みの図面は済み
      const ai = aiDrafts.get(f.id);
      (ai && ai.parts || []).forEach((part) => { if (aiPartNeedsCheck(part)) out.push({ file: f, part }); });
    });
    // 分割した図面はページ順(p2, p10, p115 …)、それ以外は名前順
    const pageOf = (f) => { const m = String(f.fileName || "").match(/_p(\d+)(?:[-+]\d+)*\.[a-z]+$/i); return m ? Number(m[1]) : Infinity; };
    return out.sort((a, b) => pageOf(a.file) - pageOf(b.file) ||
      String(a.file.fileName || "").localeCompare(String(b.file.fileName || ""), "ja"));
  }

  // 図面の名前を短く(分割した図面は「p115」のように)
  function shortFileName(f) {
    const name = String(f.fileName || f.name || "");
    const m = name.match(/_(p\d+(?:[-+]\d+)*)\.[a-z]+$/i); // まとめた図面は「p5-6」「p1+5」
    return m ? m[1] : name.replace(/\.[a-z]+$/i, "");
  }

  // AIのメモの中の作業用の名前「drawings_08(ファイルID)」を、画面の図面の名前(p61 など)にする
  function noteText(note) {
    return String(note || "").replace(/drawings_\d+\s*[（(]([\w-]+)[)）]/g, (all, id) => {
      const f = ctx.drawingFiles().find((x) => x.id === id);
      return f ? `図面${shortFileName(f)}` : all;
    });
  }

  /* 数量・単価を読んだ書類とページ(AIの下書きの source: { fileId, page, label })。押すとそのページを開く(2026-12-04) */
  function sourceFileOf(part) {
    const src = part && part.source;
    if (!src || !src.fileId) return null;
    const files = ctx.allFiles ? ctx.allFiles() : [...ctx.drawingFiles(), ...(ctx.refFiles ? ctx.refFiles() : [])];
    return files.find((f) => f.id === src.fileId) || null;
  }
  function sourceHtml(part) {
    const src = part && part.source;
    if (!src || (!src.fileId && !src.label)) return `<span class="text-muted">—</span>`;
    const f = sourceFileOf(part);
    const label = `${src.label || (f ? f.fileName : "書類")}${src.page ? ` p${Number(src.page)}` : ""}`;
    return f && ctx.viewFile
      ? `<button type="button" class="dp-src-link" data-dp-src="${escapeHtml(f.id)}" data-dp-page="${Number(src.page) || ""}" title="${escapeHtml(f.fileName || "")} を開きます">📄 ${escapeHtml(label)}</button>`
      : escapeHtml(label);
  }

  // 「AIで読み取りを依頼」の下に出す、確認が要る部品の表(図面が何十枚・百枚を超えるときの確認用)
  function checkTableHtml() {
    const items = checkItems();
    if (!items.length) return "";
    const yen = (v) => (v === null || v === undefined || v === "" ? "—" : formatYen(Number(v) || 0));
    return `
      <div class="dp-check">
        <div class="dp-check-head">⚠ 確認が必要な部品 ${items.length}件 <small>AIが読みにくかった・見つからなかったものです。「図面へ」で図面の欄に移動し、図面と見くらべて直してから「登録」してください。登録すると、この表から消えます。</small></div>
        <div class="table-wrap"><table class="dp-check-table">
          <thead><tr><th>図面</th><th>図番</th><th>品名</th><th>数量</th><th>単価</th><th>根拠の書類</th><th>AIのメモ</th><th></th></tr></thead>
          <tbody>${items.map(({ file, part }) => `
            <tr>
              <td title="${escapeHtml(file.fileName || "")}">${escapeHtml(shortFileName(file))}</td>
              <td>${escapeHtml(part.drawingNo || "（空欄）")}</td>
              <td>${escapeHtml(part.productName || "")}</td>
              <td class="num">${part.qty === null || part.qty === undefined || part.qty === "" ? "（空欄）" : escapeHtml(part.qty)}</td>
              <td class="num">${yen(part.orderUnitPrice)}</td>
              <td class="dp-check-src">${sourceHtml(part)}</td>
              <td class="dp-check-note">${escapeHtml(noteText(part.note))}</td>
              <td><button type="button" class="btn btn-ghost btn-sm" data-dp-goto="${escapeHtml(file.id)}">図面へ</button></td>
            </tr>`).join("")}</tbody>
        </table></div>
      </div>`;
  }

  async function requestAi() {
    const files = unreadDrawings();
    if (!files.length) return toast("図番がまだの図面はありません。");
    if (!confirm("図番・品名・数量がまだの図面の読み取りを、アプリ管理者に依頼します。よろしいですか？")) return;
    try {
      await addAiRequest({
        ...ctx.request(),
        fileIds: files.map((f) => f.id),
        refFileIds: (ctx.refFiles ? ctx.refFiles() : []).map((f) => f.id),
      });
      await refresh();
      ctx.rerender();
      toast("管理者に通知しました。平日9:00〜22:00に読み取り、終わると欄に下書きが入ります。");
    } catch (err) {
      console.error("AI読み取りの依頼に失敗しました", err);
      toast("依頼できませんでした：" + (err && err.code === "permission-denied"
        ? "Firestoreのルールに aiRequests を追加してください。" : (err.message || err)));
    }
  }

  // 金額 = 受注単価 × 数量(単価が空なら出さない)
  function amountText(v) {
    const p = v.orderUnitPrice;
    if (p === "" || p === null || p === undefined) return "";
    return `= ${formatYen((Number(p) || 0) * (Number(v.qty) || 0))}`;
  }

  function inputs(attr, v) {
    return `
      <input type="text" class="dp-no" ${attr} data-k="drawingNo" value="${escapeHtml(v.drawingNo || "")}" placeholder="図番" autocomplete="off">
      <input type="text" class="dp-name" ${attr} data-k="productName" value="${escapeHtml(v.productName || "")}" placeholder="品名" autocomplete="off">
      <input type="number" min="0" class="dp-qty" ${attr} data-k="qty" value="${escapeHtml(v.qty ?? "")}" placeholder="数量" title="数量">
      <input type="number" min="0" class="dp-price" ${attr} data-k="orderUnitPrice" value="${escapeHtml(v.orderUnitPrice ?? "")}" placeholder="単価(円)" title="受注単価(円・税抜)。請求書・納品書の単価になります">
      <span class="dp-amount" title="金額(単価×数量)">${amountText(v)}</span>
      <select class="dp-make" ${attr} data-k="makeBy" title="工場で作るか、外注か(粗利の「うち工場分」に使います)。空なら案件の区分に従います">
        <option value="" ${!v.makeBy ? "selected" : ""}>工場/外注</option>
        <option value="工場" ${v.makeBy === "工場" ? "selected" : ""}>工場</option>
        <option value="外注" ${v.makeBy === "外注" ? "selected" : ""}>外注</option>
      </select>`;
  }

  // 入力に合わせて、その行の金額の表示を直す
  function updateAmount(el) {
    const row = el.closest(".dp-row");
    if (!row) return;
    const val = (k) => { const x = row.querySelector(`[data-k="${k}"]`); return x ? x.value : ""; };
    const span = row.querySelector(".dp-amount");
    if (span) span.textContent = amountText({ orderUnitPrice: val("orderUnitPrice"), qty: val("qty") });
  }

  function html(fileId) {
    if (!ctx.productCode()) {
      return `<div class="dp-editor dp-editor-off">🔩 図番・品名・数量は、品番のある案件で入れられます。</div>`;
    }
    const rows = linkedRows(fileId);
    const ds = draftsOf(fileId);
    if (fileId === NO_DRAWING) {
      return `
      <div class="doc-group dp-nodrawing-group">
        <div class="doc-group-title">🔩 図面の無い部品 <span>${rows.length}</span></div>
        <div class="dp-editor dp-nodrawing" data-dp-file="${NO_DRAWING}">
          <div class="dp-head">図面が無い製品・部品も、ここで登録できます <small>注文書・納品書・請求書の品物になります。図番が無いときは、図番の欄に品名を入れてください（品名の欄は空でかまいません）</small></div>
          ${rows.map((r) => `
            <div class="dp-row">${inputs(`data-dp-row="${escapeHtml(r.id)}"`, r)}<span class="dp-ok" title="保存済み">✓</span></div>`).join("")}
          ${ds.map((d, i) => `
            <div class="dp-row dp-draft">
              ${inputs(`data-dp-draft="${i}"`, d)}
              <button type="button" class="btn btn-primary btn-sm" data-dp-save="${i}">登録</button>
              <button type="button" class="btn btn-ghost btn-sm" data-dp-cancel="${i}" title="この入力欄を消す">×</button>
            </div>`).join("")}
          <button type="button" class="btn btn-ghost btn-sm dp-more dp-more-nodrawing" data-dp-more title="図面の無い部品を追加します">＋ 図面の無い部品を追加</button>
        </div>
      </div>`;
    }
    return `
      <div class="dp-editor" data-dp-file="${escapeHtml(fileId)}">
        <div class="dp-head">🔩 図番・品名・数量・単価・工場/外注 <small>注文書・納品書・請求書の品物になります（単価は受注単価・税抜。工場/外注は粗利の「うち工場分」に使います。あとからでも入れられます）</small></div>
        ${rows.map((r) => `
          <div class="dp-row">${inputs(`data-dp-row="${escapeHtml(r.id)}"`, r)}<span class="dp-ok" title="保存済み">✓</span></div>`).join("")}
        ${ds.some((d) => d.ai) ? `<div class="dp-ai-note">🤖 AIの読み取り結果です。図面と見くらべて、正しければ「登録」を押してください。</div>` : ""}
        ${ds.map((d, i) => `
          ${d.ai && d.note ? `<div class="dp-ai-note dp-ai-memo${d.check ? " dp-ai-check" : ""}">${d.check ? "⚠ 要確認：" : "メモ："}${escapeHtml(noteText(d.note))}</div>` : ""}
          <div class="dp-row dp-draft${d.ai ? " dp-ai" : ""}">
            ${inputs(`data-dp-draft="${i}"`, d)}
            <button type="button" class="btn btn-primary btn-sm" data-dp-save="${i}">登録</button>
            ${rows.length || ds.length > 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-dp-cancel="${i}" title="この入力欄を消す">×</button>` : ""}
          </div>`).join("")}
        ${rows.length && !ds.length ? `<button type="button" class="btn btn-ghost btn-sm dp-more" data-dp-more title="この図面に載っている別の部品を追加します">＋ 部品</button>` : ""}
      </div>`;
  }

  const readValue = (el) => {
    if (el.dataset.k === "qty") return el.value === "" ? 0 : Number(el.value) || 0;
    if (el.dataset.k === "orderUnitPrice") return el.value === "" ? null : Number(el.value) || 0;
    return el.value.trim();
  };

  // 同じ案件で、ほかの行と図番が重ならないか
  function clashes(drawingNo, exceptId) {
    return ctx.rows().some((r) => r.id !== exceptId && r.drawingNo === drawingNo);
  }

  // 保存済みの行を直す(欄を離れたとき)
  async function saveRowField(el) {
    const r = ctx.rows().find((x) => x.id === el.dataset.dpRow);
    if (!r) return;
    const key = el.dataset.k;
    const value = readValue(el);
    if (key === "drawingNo" && !value) {
      el.value = r.drawingNo || "";
      return toast("図番は空にできません。");
    }
    if (key === "drawingNo" && clashes(value, r.id)) {
      el.value = r.drawingNo || "";
      return toast(`図番「${value}」の部品はすでにあります。`);
    }
    if ((r[key] ?? "") === (value ?? "")) return;
    try {
      await updateCaseItem(r.id, { [key]: value });
      r[key] = value;
      toast("保存しました");
      if (ctx.onSaved) ctx.onSaved(r);
    } catch (err) {
      console.error("図番・品名・数量の保存に失敗しました", err);
      toast("保存できませんでした。");
    }
  }

  let saving = false;

  // まだ保存していない入力を行にする。同じ図番の行がすでにあれば、その行に図面を結びつける
  async function saveDraft(container, fileId, i) {
    const d = draftsOf(fileId)[i];
    const drawingNo = String(d.drawingNo || "").trim();
    if (!drawingNo) return toast("図番を入れてください。");
    const same = ctx.rows().find((r) => r.drawingNo === drawingNo);
    // 図面の無い部品：同じ図番の行があれば、図面との結びつきを外さないよう、登録しない
    if (fileId === NO_DRAWING && same) return toast(`図番「${drawingNo}」の部品はすでにあります。表の行を直してください。`);
    if (same && same.drawingFileId && same.drawingFileId !== fileId &&
        !confirm(`図番「${drawingNo}」の部品は、別の図面に結びついています。この図面に付け替えますか？`)) return;
    if (saving) return;
    saving = true;
    try {
      const row = await saveDrawingPart({
        customer: ctx.customer(), productCode: ctx.productCode(), drawingNo,
        productName: String(d.productName || "").trim(),
        qty: d.qty === "" || d.qty === null ? 0 : Number(d.qty) || 0,
        orderUnitPrice: d.orderUnitPrice ?? "",
        makeBy: d.makeBy || "",
        drawingFileId: fileId === NO_DRAWING ? "" : fileId,
      });
      const rows = ctx.rows();
      const at = rows.findIndex((r) => r.id === row.id);
      if (at >= 0) rows[at] = row;
      else rows.push(row);
      draftsOf(fileId).splice(i, 1);
      toast(`図番「${drawingNo}」を登録しました`);
      if (ctx.onSaved) ctx.onSaved(row);
      ctx.rerender();
      // 続けて入れられるよう、まだ入れていない次の図面の図番の欄へ
      const next = container.querySelector('.dp-draft input[data-k="drawingNo"]');
      if (next) next.focus();
    } catch (err) {
      console.error("図番・品名・数量の保存に失敗しました", err);
      toast("保存できませんでした：" + (err.message || err));
    } finally {
      saving = false;
    }
  }

  function bind(container) {
    const fileOf = (el) => el.closest("[data-dp-file]").dataset.dpFile;
    container.addEventListener("input", (ev) => {
      if (ev.target.closest(".dp-row")) updateAmount(ev.target);
      const el = ev.target.closest("[data-dp-draft]");
      if (el && el.closest("[data-dp-file]")) draftsOf(fileOf(el))[Number(el.dataset.dpDraft)][el.dataset.k] = el.value;
    });
    container.addEventListener("change", (ev) => {
      const el = ev.target.closest("[data-dp-row]");
      if (el) saveRowField(el);
    });
    container.addEventListener("keydown", (ev) => {
      const el = ev.target.closest("[data-dp-draft]");
      if (el && ev.key === "Enter") {
        ev.preventDefault();
        saveDraft(container, fileOf(el), Number(el.dataset.dpDraft));
      }
    });
    container.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-dp-ai-request]")) return requestAi();
      const src = ev.target.closest("[data-dp-src]");
      if (src) return ctx.viewFile(src.dataset.dpSrc, Number(src.dataset.dpPage) || 0);
      const go = ev.target.closest("[data-dp-goto]");
      if (go) {
        const box = container.querySelector(`[data-dp-file="${CSS.escape(go.dataset.dpGoto)}"]`);
        const item = box && (box.closest("li, .doc-item, tr, .doc-row") || box);
        if (!item) return toast("その図面が見つかりませんでした。");
        item.scrollIntoView({ behavior: "smooth", block: "center" });
        box.classList.remove("dp-flash"); void box.offsetWidth; box.classList.add("dp-flash");
        const input = box.querySelector(".dp-draft input[data-k=\"drawingNo\"]");
        if (input) setTimeout(() => input.focus({ preventScroll: true }), 400);
        return;
      }
      const save = ev.target.closest("[data-dp-save]");
      if (save) return saveDraft(container, fileOf(save), Number(save.dataset.dpSave));
      const cancel = ev.target.closest("[data-dp-cancel]");
      if (cancel) {
        draftsOf(fileOf(cancel)).splice(Number(cancel.dataset.dpCancel), 1);
        return ctx.rerender();
      }
      const more = ev.target.closest("[data-dp-more]");
      if (more) {
        const fileId = fileOf(more);
        draftsOf(fileId).push({ drawingNo: "", productName: "", qty: 1, orderUnitPrice: "", makeBy: "" });
        ctx.rerender();
        const input = container.querySelector(`[data-dp-file="${CSS.escape(fileId)}"] .dp-draft input[data-k="drawingNo"]`);
        if (input) input.focus();
      }
    });
  }

  return {
    html,
    aiBarHtml,
    refresh,
    bind,
    // 案件が変わったとき(進行中の「書類」画面を開き直したとき)に、保存前の入力を捨てる
    reset: () => drafts.clear(),
  };
}

// 図面を削除したとき、その図面を指していた行を「図面なし」にする(行そのものは残す)
async function unlinkDrawingFile(rows, fileId) {
  for (const r of rows.filter((x) => x.drawingFileId === fileId)) {
    await updateCaseItem(r.id, { drawingFileId: "" });
    r.drawingFileId = "";
  }
}
