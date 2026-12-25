/* ==========================================================
   未来栄株式会社 図面管理システム  受発注・請求書の管理
   ----------------------------------------------------------
   取引1件 = Firestore orders コレクションの1ドキュメント。

     orders/{id} … dueDate("2026-12-12" / 未定なら"")、branch、customer、
                   productName(品名)、amount(金額・税抜の数値 / 未入力ならnull)、
                   quoteNo(見積番号)、invoiceDate(請求日 "2026-12-20" / 未入力なら"")、
                   status、note、作成・更新の記録
   ========================================================== */

const ORDER_COLLECTION = "orders";

const ORDER_BRANCHES = ["福井", "東京"];

// ステータスの並び順。「次へ」ボタンはこの順に進める。
// 「受注せず」は流れの外にある終了状態なので、次へは進めない。
const ORDER_STATUSES = [
  { value: "商談中", cls: "st-talk" },
  { value: "見積もり中", cls: "st-quote" },
  { value: "製作中", cls: "st-make" },
  { value: "納品済み", cls: "st-delivered" },
  // 請求書をつくったら完了(過去の案件でも検索できるようになる)
  { value: "請求済み", cls: "st-billed", closed: true },
  { value: "入金済み", cls: "st-paid", closed: true },
  { value: "受注せず", cls: "st-lost", closed: true },
];

const ORDER_FLOW = ORDER_STATUSES.filter((s) => s.value !== "受注せず").map((s) => s.value);

function orderStatusInfo(value) {
  return ORDER_STATUSES.find((s) => s.value === value) || ORDER_STATUSES[0];
}

// 次のステータス(無ければnull)
function nextOrderStatus(value) {
  const i = ORDER_FLOW.indexOf(value);
  return i >= 0 && i < ORDER_FLOW.length - 1 ? ORDER_FLOW[i + 1] : null;
}

// 請求済み・入金済み・受注せずは「終わった取引」
function isOrderClosed(value) {
  return !!orderStatusInfo(value).closed;
}

// 納品前のステータス(納期遅れの警告を出す対象)
function isBeforeDelivery(value) {
  return ["商談中", "見積もり中", "製作中"].includes(value);
}

// 「出荷待ち」= 納品前(商談中・見積もり中・製作中)
// 「出荷済み」= 出荷完了を押した案件(納品済み)と、その後に請求書をつくった案件(請求済み・入金済み)。
// 出荷済みの案件は出荷した月のフォルダに残る。
function isShipPending(value) {
  return isBeforeDelivery(value);
}

function isShipped(value) {
  return value === "納品済み" || value === "請求済み" || value === "入金済み";
}

/* ---------- 部品ごとの出荷・請求(2026-11-27) ----------
   1つの案件の部品(表の行 caseItems)を、何回かに分けて出荷・請求できるようにする。
   行に shippedDate(出荷日)・dnNo(納品書の伝票№)・invoicedDate(請求日)・invoiceNo を入れる。
   行に日付が無いときは、案件の状態に従う(以前からの「案件まるごと」の出荷・請求と同じ扱い)：
     案件が出荷済み → 案件の出荷日に出荷した／案件が請求済み・入金済み → 請求した。
   一部だけ出荷した案件は「出荷待ち」に残り、出荷した部品は出荷した月のフォルダにも出る(請求書のため)。 */

// 案件の出荷日(無ければ最終の納期 → 受注日で代わりにする)
function orderShipDate(order) {
  return order.shippedDate || order.dueDate || orderReceivedDate(order) || "";
}

// 部品の出荷日(""なら未出荷)
function itemShipDate(row, order) {
  if (row.shippedDate) return row.shippedDate;
  return order && isShipped(order.status) ? orderShipDate(order) : "";
}

function isItemShipped(row, order) {
  return !!row.shippedDate || !!(order && isShipped(order.status));
}

// 部品の請求日(""なら未請求。請求済みでも日付が分からなければ"-")
function itemInvoiceDate(row, order) {
  if (row.invoicedDate) return row.invoicedDate;
  return order && (order.status === "請求済み" || order.status === "入金済み") ? (order.invoiceDate || "-") : "";
}

function isItemInvoiced(row, order) {
  return !!itemInvoiceDate(row, order);
}

// 日付 → "2026-10"(無ければ"none")
function monthOfDate(dateText) {
  return (dateText || "").slice(0, 7) || "none";
}

// その案件の部品(表の行)。allRows は fetchCaseItems() の結果
function orderItemRows(order, allRows) {
  const code = caseRefOf(order);
  if (!code || !allRows) return [];
  const group = customerGroupOf(order.customer);
  return allRows.filter((d) => String(d.productCode || "").trim() === code && customerGroupOf(d.customer) === group);
}

/* ---------- 外注次加工 ----------
   dueDate は客先に収める「納期」。外注先での次加工がある案件だけ outsourceNext を立て、
   その日程を nextDueDate に手で入れる(2026-10-27 社長のコメントで「二次依頼なし」から変更)。
   以前に日程だけ入れた案件も「次加工あり」とみなす。 */
function hasOutsourceNext(order) {
  return !!order.outsourceNext || !!order.nextDueDate;
}

/* ---------- 案件の区分(makeType) ----------
   どこで作るかで3つに分け、表では色で見分ける。 */
const ORDER_MAKE_TYPES = [
  { value: "工場", label: "工場のみ", note: "自社工場での製作のみ（次工程の外注を含む）", cls: "mk-factory" },
  { value: "工場＋外注", label: "工場＋仕入", note: "自社工場と外注先からの仕入れがある", cls: "mk-mixed" },
  { value: "外注", label: "仕入のみ", note: "外注先からの仕入れのみ", cls: "mk-out" },
];

function orderMakeType(value) {
  return ORDER_MAKE_TYPES.find((t) => t.value === value) || null;
}

// "2026-12-12" → "2026/12/12"、空なら「未定」
function formatDueDate(value) {
  return value ? value.replace(/-/g, "/") : "未定";
}

// 請求日など、空欄なら「—」と出す日付
function formatOrderDate(value) {
  return value ? value.replace(/-/g, "/") : "—";
}

// 1234000 → "¥1,234,000"、未入力なら「—」
function formatAmount(value) {
  return typeof value === "number" ? "¥" + value.toLocaleString("ja-JP") : "—";
}

// 入力欄の文字 → 金額(数値)。「1,234,000」「１２３４」「¥5000」も受け付ける。
// 空欄はnull、数字として読めなければNaNを返す。
function parseAmount(text) {
  const cleaned = String(text || "")
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[,，¥￥円\s]/g, "");
  if (!cleaned) return null;
  return /^\d+$/.test(cleaned) ? Number(cleaned) : NaN;
}

/* ---------- 受注日(月ごとのフォルダ分けに使う) ----------
   orderDate("2026-10-10")を持つ。以前に登録した取引で受注日が無いものは、
   登録した日(createdAt)を代わりに使う。どちらも無ければ""。 */
function orderReceivedDate(order) {
  if (order.orderDate) return order.orderDate;
  const ts = order.createdAt;
  if (ts && typeof ts.toDate === "function") {
    const d = ts.toDate();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return "";
}

// "2026-10-10" → { year: 2026, month: 10 }。日付が無ければnull
function orderYearMonth(order) {
  const m = /^(\d{4})-(\d{2})/.exec(orderReceivedDate(order));
  return m ? { year: Number(m[1]), month: Number(m[2]) } : null;
}

/* ---------- 受注№(注文書・納品書に印字する社内の番号) ----------
   「MDA＋受注日の年2桁＋月2桁＋その月の連番3桁」。例 MDA2607023 */
function nextOrderNo(orders, dateText) {
  const d = /^(\d{4})-(\d{2})/.exec(dateText || "") || /^(\d{4})-(\d{2})/.exec(new Date().toISOString());
  const prefix = `MDA${d[1].slice(2)}${d[2]}`;
  const used = orders
    .map((o) => String(o.orderNo || ""))
    .filter((no) => no.startsWith(prefix))
    .map((no) => Number(no.slice(prefix.length)) || 0);
  const next = (used.length ? Math.max(...used) : 0) + 1;
  return prefix + String(next).padStart(3, "0");
}

/* ---------- 読み書き ---------- */

async function fetchOrders() {
  const snapshot = await db.collection(ORDER_COLLECTION).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

function orderAuditFields() {
  const now = new Date();
  return {
    updatedOn: deviceId(),
    updatedBy: auth.currentUser ? auth.currentUser.email : "",
    updatedAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  };
}

// fields: { dueDate, branch, customer, productName, amount, quoteNo, invoiceDate, status, note }
async function addOrder(fields) {
  const data = Object.assign({}, fields, orderAuditFields(), {
    createdOn: deviceId(),
    createdBy: auth.currentUser ? auth.currentUser.email : "",
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  });
  const ref = await db.collection(ORDER_COLLECTION).add(data);
  return ref.id;
}

async function updateOrder(id, fields) {
  const data = Object.assign({}, fields, orderAuditFields());
  await db.collection(ORDER_COLLECTION).doc(id).update(data);
  return data;
}

// 取引を消すときは、その取引に保存した書類も一緒に消す
// (紐づけた図面は「図面をさがす」側のデータなので消さない)
async function deleteOrder(id) {
  await db.collection(ORDER_COLLECTION).doc(id).delete();
  const files = await db.collection(ORDER_FILE_COLLECTION).where("orderId", "==", id).get();
  for (const doc of files.docs) {
    await deleteOrderFile(doc.id);
  }
}

/* ==========================================================
   取引の書類(見積書・納品書・請求書・写真など)
   ----------------------------------------------------------
   図面と同じく、Firestoreへ分割保存する(pdf-store.js の writeFileChunks)。
     orderFiles/{id}               … orderId・書類の種類・ファイル名など
     orderFiles/{id}/chunks/{nnnn} … ファイル本体
   図面は保存済みの図面(pdfDrawings)を orders/{id}.drawingIds で紐づけるだけで、
   ここには保存しない。
   ========================================================== */

const ORDER_FILE_COLLECTION = "orderFiles";

// アップロードするときに選ぶ書類の種類
// 「外注先からの検査書」は「その他」にまとめた(2026-10-28 ユーザー要望)
// 2026-12-16：見積もりは「見積回答」(当社が送ったメール・見積書)を登録する形に。「見積依頼メール」は前に保存した書類の表示用に残す
const ORDER_UPLOAD_TYPES = ["客先からの注文書", "注文メール", "見積回答メール", "当社の見積書", "図面", "外注先からの見積もり", "その他"];
// 表示するときの種類(表示順)。以前の種類で保存した書類もまとめて出せるよう、昔の種類も残している。
const ORDER_DOC_TYPES = [
  ...ORDER_UPLOAD_TYPES.filter((t) => t !== "その他"), "見積依頼メール",
  "外注先への注文書", "納品書", "請求書", "写真", "その他",
];
// 以前の呼び方 → いまの呼び方
const ORDER_DOC_TYPE_ALIASES = { "客先の注文書": "客先からの注文書", "見積書": "外注先からの見積もり", "外注先からの検査書": "その他" };

function orderDocType(file) {
  const t = ORDER_DOC_TYPE_ALIASES[file.docType] || file.docType;
  return ORDER_DOC_TYPES.includes(t) ? t : "その他";
}

// 書類の並び順(2026-12-06 ユーザー要望)：PDFを分割した図面など、名前に「_p12」のようなページ番号があるものは
// ページ番号順(p2, p10, p115 …)。それ以外は登録した順。
function orderFilePageNo(f) {
  // 「_p12」のほか、2枚以上をまとめた図面の「_p12-13」「_p1+5」も(最初のページの番号で並べる)
  const m = String(f.fileName || "").match(/_p(\d+)(?:[-+]\d+)*\.[a-z0-9]+$/i);
  return m ? Number(m[1]) : null;
}
function compareOrderFiles(a, b) {
  const pa = orderFilePageNo(a), pb = orderFilePageNo(b);
  if (pa !== null && pb !== null) {
    const base = (f) => String(f.fileName || "").replace(/_p\d+(?:[-+]\d+)*\.[a-z0-9]+$/i, "");
    return base(a).localeCompare(base(b), "ja") || pa - pb ||
      (a.createdAtText || "").localeCompare(b.createdAtText || "");
  }
  return (a.createdAtText || "").localeCompare(b.createdAtText || "");
}

/* ---------- 案件との対応 ----------
   取引(orders)は caseCode(品番。DIDは注文番号)を持ち、客先グループ＋品番で
   「過去の図面をさがす」の案件ページ(case-detail.html)と対応する。
   案件ページで追加した書類は orderFiles.orderId に「案件キー」を入れて保存するので、
   取引を登録する前でも書類を貯めておける。

   2026-12-14 社長のリクエスト「品名/品番が同じでも別の案件にしたい(R/P品は同じ品番で何度も来る)」：
   取引に caseRef(案件の見えない番号)を持たせ、書類・注文書・図番の表(caseItems の productCode)は caseRef でひもづける。
   caseRef は登録したときに決めて変えない(品番を後から書き換えても書類が置き去りにならない)。
   同じ客先・同じ品番の案件がすでにあれば「品番#r＋記号」にして別の案件にする。画面には #r… を出さない。
   caseRef の無い前の取引は、これまでどおり caseCode(品番)がそのまま案件の番号。 */
const caseRefOf = (order) => String((order && (order.caseRef || order.caseCode)) || "").trim();
// CASE_REF_MARK・caseCodeShown(画面に出す品番)は case-store.js(図面の画面でも使うため)

function caseKeyOf(groupKey, code) {
  return `case__${groupKey}__${String(code || "").trim()}`;
}

function orderCaseKey(order) {
  return caseRefOf(order) ? caseKeyOf(customerGroupOf(order.customer), caseRefOf(order)) : null;
}

// 新しい案件の番号を決める。同じ客先で同じ番号の案件(取引・表の行)がすでにあれば「品番#r＋記号」
// exceptId：品番を書き換える取引自身は数えない
function newCaseRef(orders, rows, customer, caseCode, exceptId) {
  const code = String(caseCode || "").trim();
  if (!code) return "";
  const group = customerGroupOf(customer);
  const taken = (ref) =>
    orders.some((o) => o.id !== exceptId && customerGroupOf(o.customer) === group && caseRefOf(o) === ref) ||
    (rows || []).some((d) => customerGroupOf(d.customer) === group && String(d.productCode || "").trim() === ref);
  if (!taken(code)) return code;
  let ref;
  do { ref = code + CASE_REF_MARK + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 4); } while (taken(ref));
  return ref;
}

function caseDetailUrl(groupKey, code) {
  return `case-detail.html?customer=${encodeURIComponent(groupKey)}&code=${encodeURIComponent(code)}`;
}

// 案件(客先グループ＋品番)に対応する取引。無ければnull
function findCaseOrder(orders, groupKey, code) {
  return orders.find((o) => caseRefOf(o) && caseRefOf(o) === String(code).trim() &&
    customerGroupOf(o.customer) === groupKey) || null;
}

// 写真は長い辺をこの大きさまで縮め、JPEGにして容量を節約する
const IMAGE_MAX_EDGE = 2400;
const IMAGE_JPEG_QUALITY = 0.85;

// ブラウザの中で表示できる形式か(できないもの=Excelなどはダウンロードして開く)
function fileViewKind(mimeType, fileName) {
  if (isMailFile(fileName)) return "mail";
  if (mimeType === "application/pdf" || /\.pdf$/i.test(fileName)) return "pdf";
  if (/^image\//.test(mimeType || "") || /\.(png|jpe?g|gif|webp)$/i.test(fileName)) return "image";
  return "download";
}

/* ---------- メール(Outlookの .msg、新しいOutlookなどの .eml) ----------
   保存はファイルのまま。表示するときにブラウザの中で読み、件名・差出人・本文・添付を画面に出す。
   読み取りの部品は、メールを開いたときだけCDNから読み込む。 */
const MSGREADER_URL = "https://cdn.jsdelivr.net/npm/@kenjiuno/msgreader@1.28.0/+esm";
const POSTALMIME_URL = "https://cdn.jsdelivr.net/npm/postal-mime@2.7.6/+esm";

function isMailFile(fileName) {
  return /\.(msg|eml)$/i.test(fileName || "");
}

// メールを { subject, from, to, date, text, html, attachments:[{ name, blob }] } にする
async function parseMailFile(blob, fileName) {
  const buf = await blob.arrayBuffer();
  if (/\.msg$/i.test(fileName)) {
    const mod = await import(MSGREADER_URL);
    const MsgReader = (mod.default && mod.default.default) || mod.default || mod.MsgReader;
    const reader = new MsgReader(buf);
    const d = reader.getFileData();
    if (d.error) throw new Error(d.error);
    const person = (name, mail) => (name && mail && name !== mail ? `${name} <${mail}>` : name || mail || "");
    let html = "";
    if (d.html) html = typeof d.html === "string" ? d.html : new TextDecoder("utf-8").decode(d.html);
    else if (d.bodyHtml) html = d.bodyHtml;
    return {
      subject: d.subject || "",
      from: person(d.senderName, d.senderSmtpAddress || d.senderEmail),
      to: (d.recipients || []).map((r) => person(r.name, r.smtpAddress || r.email)).filter(Boolean).join("、"),
      date: d.messageDeliveryTime || d.clientSubmitTime || d.creationTime || "",
      text: d.body || "",
      html,
      attachments: (d.attachments || []).filter((a) => !a.attachmentHidden).map((a) => {
        const f = reader.getAttachment(a);
        return { name: f.fileName || a.fileName || a.name || "添付ファイル", blob: new Blob([f.content]) };
      }),
    };
  }
  const mod = await import(POSTALMIME_URL);
  const e = await mod.default.parse(buf);
  const person = (p) => (p ? (p.name && p.address ? `${p.name} <${p.address}>` : p.name || p.address || "") : "");
  return {
    subject: e.subject || "",
    from: person(e.from),
    to: (e.to || []).map(person).join("、"),
    date: e.date || "",
    text: e.text || "",
    html: e.html || "",
    attachments: (e.attachments || []).map((a) => ({
      name: a.filename || "添付ファイル", blob: new Blob([a.content], { type: a.mimeType || "" }),
    })),
  };
}

let mailAttachmentUrls = [];

// メールを画面に出す。本文は文字の本文を優先し、無ければHTMLの本文を、スクリプトを止めた枠の中に出す
async function renderMailInto(area, blob, fileName) {
  mailAttachmentUrls.forEach((u) => URL.revokeObjectURL(u));
  mailAttachmentUrls = [];
  const mail = await parseMailFile(blob, fileName);
  const when = mail.date && !isNaN(new Date(mail.date)) ? new Date(mail.date).toLocaleString("ja-JP") : mail.date;
  const attach = mail.attachments.map((a) => {
    const url = URL.createObjectURL(a.blob);
    mailAttachmentUrls.push(url);
    return `<a class="btn btn-secondary btn-sm" href="${url}" download="${escapeHtml(a.name)}">📎 ${escapeHtml(a.name)}</a>`;
  }).join("");
  area.innerHTML = `
    <div class="mail-view">
      <table class="mail-head">
        <tr><th>件名</th><td><b>${escapeHtml(mail.subject || "（件名なし）")}</b></td></tr>
        <tr><th>差出人</th><td>${escapeHtml(mail.from)}</td></tr>
        <tr><th>宛先</th><td>${escapeHtml(mail.to)}</td></tr>
        <tr><th>日時</th><td>${escapeHtml(when)}</td></tr>
        ${attach ? `<tr><th>添付</th><td class="mail-attach">${attach}</td></tr>` : ""}
      </table>
      ${mail.text.trim()
        ? `<div class="mail-body">${escapeHtml(mail.text)}</div>`
        : `<iframe class="mail-html" sandbox="" title="メール本文"></iframe>`}
    </div>`;
  const frame = area.querySelector(".mail-html");
  if (frame) frame.srcdoc = mail.html || "（本文はありません）";
}

function fileIcon(mimeType, fileName) {
  const kind = fileViewKind(mimeType, fileName);
  if (kind === "mail") return "✉️";
  if (kind === "pdf") return "📄";
  if (kind === "image") return "🖼️";
  if (/\.(xlsx?|xlsm|csv)$/i.test(fileName)) return "📊";
  if (/\.docx?$/i.test(fileName)) return "📝";
  return "📎";
}

// 写真(PNG/JPEGなど)を縮小・JPEG化する。小さくならなければ元のファイルを返す。
async function compressImageIfLarge(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
  const url = URL.createObjectURL(file);
  try {
    const bitmap = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("画像を読み込めませんでした"));
      img.src = url;
    });
    const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.naturalWidth, bitmap.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.naturalWidth * scale);
    canvas.height = Math.round(bitmap.naturalHeight * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // 透過PNGの透明部分が黒くならないよう白で塗っておく
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", IMAGE_JPEG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg" });
  } catch (err) {
    console.warn("画像を縮小できませんでした。元のまま保存します。", err);
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 書類の一覧(本体は含まないので軽い)。全取引分をまとめて取る。
async function fetchOrderFiles() {
  const snapshot = await db.collection(ORDER_FILE_COLLECTION).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

/**
 * 書類を1件保存する。本体チャンクを先に書き、最後に一覧用ドキュメントを書く
 * (途中で失敗した中途半端な書類が一覧に出ないように)。
 */
async function saveOrderFile(orderId, docType, file, onProgress) {
  if (file.size > PDF_MAX_FILE_SIZE) {
    throw new Error(
      `ファイルサイズが大きすぎます(${formatFileSize(file.size)})。1ファイル${formatFileSize(PDF_MAX_FILE_SIZE)}までです。`
    );
  }
  const stored = await compressImageIfLarge(file);
  const docRef = db.collection(ORDER_FILE_COLLECTION).doc();
  const chunkCount = await writeFileChunks(docRef, stored, onProgress);
  const now = new Date();
  const data = {
    orderId,
    docType,
    fileName: stored.name,
    fileSize: stored.size,
    originalSize: file.size,
    mimeType: stored.type || "application/octet-stream",
    chunkCount,
    createdOn: deviceId(),
    createdBy: auth.currentUser ? auth.currentUser.email : "",
    createdAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
  };
  await docRef.set(data);
  return { id: docRef.id, ...data };
}

// 書類を差し替える(Edgeで書き込みをしたPDFなど)。同じ案件・同じ種類で新しく保存してから、元の書類を消す
// 一覧の「最終更新」に「差し替え」と出せるよう、元の書類の名前を replacedFrom に残す(2026-11-27)
async function replaceOrderFile(old, file, onProgress) {
  const saved = await saveOrderFile(old.orderId, old.docType, file, onProgress);
  await db.collection(ORDER_FILE_COLLECTION).doc(saved.id).update({ replacedFrom: old.fileName || "" });
  saved.replacedFrom = old.fileName || "";
  await deleteOrderFile(old.id);
  return saved;
}

// 書類の名前を変える(中身はそのまま)。拡張子を消したときは元の拡張子を付ける(2026-11-27)
async function renameOrderFile(file, newName) {
  let name = String(newName || "").trim().replace(/[\/:*?"<>|]/g, "_");
  if (!name) throw new Error("名前が空です。");
  const ext = (/\.[^.]+$/.exec(file.fileName || "") || [""])[0];
  if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
  const now = new Date();
  const fields = {
    fileName: name,
    editedOn: deviceId(),
    renamedAt: firebase.firestore.FieldValue.serverTimestamp(),
    renamedBy: auth.currentUser ? auth.currentUser.email : "",
    renamedAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
  };
  await db.collection(ORDER_FILE_COLLECTION).doc(file.id).update(fields);
  return fields;
}

// 名前を変える：今の名前(拡張子なし)を入れた入力欄を出す。変えたら保存して fields を返す(やめたらnull)
async function promptRenameOrderFile(file) {
  const base = String(file.fileName || "").replace(/\.[^.]+$/, "");
  const input = prompt("新しい名前を入れてください（拡張子 .pdf などは自動で付きます）", base);
  if (input === null || input.trim() === "" || input.trim() === base) return null;
  const fields = await renameOrderFile(file, input);
  Object.assign(file, fields);
  return fields;
}

// 書類の種類を変える(2026-12-25 中田様要望：注文書と図面を取り違えて登録したとき、その場で入れ替える)。中身・名前はそのまま
async function changeOrderFileType(file, newType) {
  if (!ORDER_UPLOAD_TYPES.includes(newType)) throw new Error("書類の種類が正しくありません。");
  const now = new Date();
  const fields = {
    docType: newType,
    editedOn: deviceId(),
    retypedAt: firebase.firestore.FieldValue.serverTimestamp(),
    retypedBy: auth.currentUser ? auth.currentUser.email : "",
    retypedAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
  };
  await db.collection(ORDER_FILE_COLLECTION).doc(file.id).update(fields);
  Object.assign(file, fields);
  return fields;
}

// 書類の行に出す「種類」の選択欄。昔の種類(納品書など)の書類は、その種類も選択肢に残す
function docTypeSelectHtml(file) {
  const cur = orderDocType(file);
  const types = ORDER_UPLOAD_TYPES.includes(cur) ? ORDER_UPLOAD_TYPES : [cur, ...ORDER_UPLOAD_TYPES];
  return `<label class="doc-type-row">種類：<select class="doc-type-select" data-doctype="${file.id}" title="書類の種類を変えます（注文書と図面を取り違えたときなど）。中身と名前はそのままです">
    ${types.map((t) => `<option value="${escapeHtml(t)}" ${t === cur ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
  </select></label>`;
}

// 種類の選択欄を変えたとき(書類の小窓・案件のページ共通)。図面から別の種類にするときは、その図面に登録した部品を「図面なし」にする
async function onDocTypeSelectChange(sel, file, rows) {
  const newType = sel.value;
  const oldType = orderDocType(file);
  if (newType === oldType) return false;
  const linked = oldType === "図面" ? (rows || []).filter((r) => r.drawingFileId === file.id) : [];
  const msg = `「${file.fileName}」の種類を「${oldType}」から「${newType}」に変えますか？` +
    (linked.length ? `\n\nこの図面に登録した部品 ${linked.length}件 は「図面の無い部品」になります（部品の内容は残ります）。` : "");
  if (!confirm(msg)) { sel.value = oldType; return false; }
  sel.disabled = true;
  try {
    await changeOrderFileType(file, newType);
    if (linked.length) await unlinkDrawingFile(rows, file.id);
    return true;
  } catch (err) {
    sel.value = oldType;
    sel.disabled = false;
    throw err;
  }
}

// 書類の登録・差し替え・書き込み・名前の変更のうち、いちばん新しいもの { at:"2026/11/25 17:53", text }
function fileActivities(f) {
  const kind = f.docType === "図面" ? "図面" : "書類";
  const list = [{ at: f.createdAtText || "", text: f.replacedFrom ? `${kind}を差し替え` : `${kind}を追加` }];
  if (f.editedAtText) list.push({ at: f.editedAtText, text: `${kind}に書き込み` });
  if (f.renamedAtText) list.push({ at: f.renamedAtText, text: `${kind}の名前を変更` });
  if (f.retypedAtText) list.push({ at: f.retypedAtText, text: `書類の種類を変更（${orderDocType(f)}）` });
  return list.filter((a) => a.at);
}

/* 書類の中身だけを上書きする(図面への書き込みを保存するとき)。
   差し替え(replaceOrderFile)と違って書類のIDが変わらないので、突き合わせ表の行に紐づけた図面(drawingFileId)も切れない。
   古い版は残さない(社長以外に見せたくないため。原本は社長のメールに残っている)。
   本体の書き込みに失敗したら、元の中身を書き戻す。 */
async function overwriteOrderFile(old, file, onProgress) {
  const docRef = db.collection(ORDER_FILE_COLLECTION).doc(old.id);
  const original = await readFileChunks(docRef, old.mimeType);
  await deleteFileChunks(docRef);
  let chunkCount;
  try {
    chunkCount = await writeFileChunks(docRef, file, onProgress);
  } catch (err) {
    await deleteFileChunks(docRef).catch(() => {});
    await writeFileChunks(docRef, original).catch(() => {});
    throw err;
  }
  const now = new Date();
  const fields = {
    fileSize: file.size,
    mimeType: file.type || old.mimeType,
    chunkCount,
    editedOn: deviceId(),
    editedBy: auth.currentUser ? auth.currentUser.email : "",
    editedAtText: `${now.getFullYear()}/${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    editedAt: firebase.firestore.FieldValue.serverTimestamp(),
  };
  await docRef.update(fields);
  return { ...old, ...fields };
}

async function loadOrderFileBlob(id, mimeType) {
  return readFileChunks(db.collection(ORDER_FILE_COLLECTION).doc(id), mimeType);
}

async function deleteOrderFile(id) {
  const docRef = db.collection(ORDER_FILE_COLLECTION).doc(id);
  await docRef.delete();
  await deleteFileChunks(docRef);
}

// 保存済み図面の紐づけ・解除(orders/{id}.drawingIds に図面のIDを持たせる)
async function linkOrderDrawings(orderId, drawingIds) {
  await db.collection(ORDER_COLLECTION).doc(orderId).update({
    drawingIds: firebase.firestore.FieldValue.arrayUnion(...drawingIds),
  });
}

async function unlinkOrderDrawing(orderId, drawingId) {
  await db.collection(ORDER_COLLECTION).doc(orderId).update({
    drawingIds: firebase.firestore.FieldValue.arrayRemove(drawingId),
  });
}

/* ---------- 売上表の区分(製造1・製造2・卸売)(2026-12-02 ユーザー決定) ----------
   卸売 = 自社で加工せず外注だけするもの(部品の「工場／外注」が外注。部品に指定が無ければ案件の区分が「外注のみ」)
   製造2 = ローラーの売上(福井鉄工㈱・茅原ベルト㈱の注文で、品名に「ローラー」「ローラ」「ROLLER」を含むもの)
   製造1 = それ以外の自社加工
   部品(caseItems)・行の無い案件(orders)の salesCategory に手で入れた区分があれば、そちらを使う。
   SHAFTMACHINE売上 = 計 − 卸売(= 製造1 + 製造2)。集計する月は請求書を発行した月。 */
const SALES_CATEGORIES = ["製造1", "製造2", "卸売"];
const ROLLER_CUSTOMERS = ["福井鉄工㈱", "茅原ベルト㈱"];

function isRollerName(name) {
  return /ローラー|ローラ|ROLLER/i.test(String(name || ""));
}

function isRollerCustomer(customerName) {
  const n = normalizeCustomerName(customerDisplayName(customerName));
  return ROLLER_CUSTOMERS.some((c) => normalizeCustomerName(c) === n);
}

// 自動で決まる区分。row は部品(行の無い案件なら null)
function autoSalesCategory(row, order) {
  const makeBy = row && (row.makeBy === "工場" || row.makeBy === "外注") ? row.makeBy : "";
  const outsource = makeBy ? makeBy === "外注" : !!(order && order.makeType === "外注");
  if (outsource) return "卸売";
  const customer = (row && row.customer) || (order && order.customer) || "";
  const name = row ? row.productName : order && order.productName;
  if (isRollerCustomer(customer) && isRollerName(name)) return "製造2";
  return "製造1";
}

function salesCategoryOf(row, order) {
  const manual = row ? row.salesCategory : order && order.salesCategory;
  return SALES_CATEGORIES.includes(manual) ? manual : autoSalesCategory(row, order);
}

/* 売上表のもとになる明細。請求した部品1つ(行の無い案件は案件1つ)が1件。
   金額は請求書に載せた金額(invoicedAmount。以前の請求は 受注単価×数量、行の無い案件は案件の金額)。
   請求日が分からないもの(以前に請求済みにした案件で請求日が空)は入れない。 */
function salesEntries(orders, allRows) {
  const out = [];
  (orders || []).forEach((o) => {
    const group = customerGroupOf(o.customer);
    const rows = orderItemRows(o, allRows);
    if (rows.length) {
      rows.forEach((r) => {
        const d = itemInvoiceDate(r, o);
        if (!d || d === "-") return;
        const qty = typeof r.invoicedQty === "number" ? r.invoicedQty : Number(r.qty) || 0;
        const amount = typeof r.invoicedAmount === "number" ? r.invoicedAmount : qty * (Number(r.orderUnitPrice) || 0);
        out.push({ month: d.slice(0, 7), date: d, group, order: o, row: r, qty, amount,
          category: salesCategoryOf(r, o), auto: autoSalesCategory(r, o),
          name: `${r.drawingNo || ""}　${r.productName || ""}`.trim() });
      });
    } else if ((o.status === "請求済み" || o.status === "入金済み") && o.invoiceDate) {
      const amount = typeof o.invoicedAmount === "number" ? o.invoicedAmount : Number(o.amount) || 0;
      out.push({ month: o.invoiceDate.slice(0, 7), date: o.invoiceDate, group, order: o, row: null, qty: 0, amount,
        category: salesCategoryOf(null, o), auto: autoSalesCategory(null, o),
        name: o.productName || o.caseCode || "（品名なし）" });
    }
  });
  return out;
}

/* ---------- 請求・入金・繰越(客先ごと・月ごと。税込)(2026-12-04。社長に見てもらうための案) ----------
   請求書の上の表(前回ご請求額・ご入金額・繰越金額・今回お買上金額・今回ご請求額)を、売上表で月ごとに管理する。
     前回ご請求額 = 前の月の今回ご請求額(最初の月は 0。アプリを使う前の残りは手で入れる＝prev)
     ご入金額     = 売上表で入れる(paid)
     繰越金額     = 前回ご請求額 − ご入金額
     今回お買上   = その月に請求した売上(税込。消費税は請求書と同じく拠点ごとに計算)
     今回ご請求額 = 繰越金額 + 今回お買上
   入れた値は settings/receivables に { data: { 客先: { "2026-11": { paid, prev } } } } で保存する
   (新しいコレクションを作るとFirestoreのルールを公開し直す必要があるので、settings に置く)。
   客先は請求書と同じまとめ方(客先グループ。「その他」は客先名ごと) */
const RECEIVABLES_DOC = "receivables";

function receivableKeyOf(order) {
  const g = customerGroupOf(order && order.customer);
  return g === CASE_OTHER_GROUP ? ((order && order.customer) || "（客先なし）") : g;
}

async function fetchReceivables() {
  const doc = await db.collection(SETTINGS_COLLECTION).doc(RECEIVABLES_DOC).get();
  return (doc.exists && doc.data().data) || {};
}

// fields: { paid } や { prev }。null を入れるとその値を消す(自動にもどす)
async function saveReceivable(key, month, fields) {
  const value = {};
  Object.entries(fields).forEach(([k, v]) => {
    value[k] = v === null || v === "" || v === undefined ? firebase.firestore.FieldValue.delete() : Number(v);
  });
  await db.collection(SETTINGS_COLLECTION).doc(RECEIVABLES_DOC).set({
    data: { [key]: { [month]: value } },
    updatedBy: auth.currentUser ? auth.currentUser.email : "",
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
}

const nextMonthKey = (m) => {
  const [y, mm] = m.split("-").map(Number);
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, "0")}`;
};
const prevMonthKey = (m) => {
  const [y, mm] = m.split("-").map(Number);
  return mm === 1 ? `${y - 1}-12` : `${y}-${String(mm - 1).padStart(2, "0")}`;
};

// 売上(税抜)の明細から、税込の今回お買上金額。消費税は拠点ごとに切り捨て(請求書のページごとの計算と同じ)
function purchaseWithTax(entries) {
  const bySite = new Map();
  entries.forEach((e) => {
    const s = orderSiteOf(e.order);
    bySite.set(s, (bySite.get(s) || 0) + (Number(e.amount) || 0));
  });
  let t = 0;
  bySite.forEach((v) => { t += v + Math.floor(v * 0.1); });
  return t;
}

/* 1つの客先の月ごとの表。entries は salesEntries() の結果、recv はその客先の { 月: { paid, prev } }。
   最初の月(売上か入力のある最も古い月)から until の月まで順に計算する。 → { 月: { prev, paid, carry, purchase, billed, prevManual, paidSet } } */
function receivableLedger(key, entries, recv, until) {
  const mine = entries.filter((e) => receivableKeyOf(e.order) === key);
  const months = [...mine.map((e) => e.month), ...Object.keys(recv || {})].filter(Boolean).sort();
  const out = {};
  if (!months.length || !until) return out;
  let m = months[0];
  let lastBilled = 0;
  for (let guard = 0; m <= until && guard < 600; guard++, m = nextMonthKey(m)) {
    const r = (recv || {})[m] || {};
    const prevManual = typeof r.prev === "number";
    const prev = prevManual ? r.prev : lastBilled;
    const paidSet = typeof r.paid === "number";
    const paid = paidSet ? r.paid : 0;
    const carry = prev - paid;
    const purchase = purchaseWithTax(mine.filter((e) => e.month === m));
    const billed = carry + purchase;
    out[m] = { prev, paid, carry, purchase, billed, prevManual, paidSet };
    lastBilled = billed;
  }
  return out;
}

/* ---------- 見積もり依頼(2026-12-04 ユーザー要望) ----------
   見積もりの依頼は、たいていOutlookのメールで来る。メール(.msg/.eml)を登録すると、
   依頼主(会社名・担当者・メールアドレス)と、添付の図面(PDF・画像)を読み取って登録画面に入れる。
   既存の客先A社が、初めての客先B社からの依頼を転送してくることがある(紹介に近い)。
   転送メールなら、元のメールの差出人を依頼主、転送した人の会社を紹介元にする。
   見積もりの案件は status「見積もり中」。一覧の「受注」で製作中(ふつうの案件)、「見送り」で「受注せず」になり、
   「過去に見送った案件」で見られる(lostDate・lostReason)。 */
const QUOTE_STATUS = "見積もり中";
const LOST_STATUS = "受注せず";
const OWN_COMPANY_RE = /未来栄|ミライエイ|mirai-ei/i;

const isQuoteOrder = (o) => !!o && o.status === QUOTE_STATUS;
const isLostOrder = (o) => !!o && o.status === LOST_STATUS;

// 「山田 太郎 <taro@example.co.jp>」→ { name, email }
function splitPerson(text) {
  const t = String(text || "").trim();
  const m = /^(.*?)\s*[<＜]\s*([^>＞\s]+@[^>＞\s]+)\s*[>＞]\s*$/.exec(t);
  if (m) return { name: m[1].replace(/^["'“]|["'”]$/g, "").trim(), email: m[2].trim() };
  const e = /[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(t);
  return { name: e ? t.replace(e[0], "").replace(/[<>＜＞()（）\[\]]/g, "").trim() : t, email: e ? e[0] : "" };
}

// 本文の行から会社名を探す(未来栄は除く)。後ろ(署名)にあるものを優先する
const COMPANY_RE = /(?:株式会社|有限会社|合同会社)\s*[^\s　、。,，:：「」()（）<>]{1,20}|[^\s　、。,，:：「」()（）<>]{1,20}\s*(?:株式会社|有限会社|合同会社)|(?:㈱|㈲|\(株\)|（株）|\(有\)|（有）)\s*[^\s　、。,，:：「」()（）<>]{1,20}|[^\s　、。,，:：「」()（）<>]{1,20}\s*(?:㈱|㈲|\(株\)|（株）|\(有\)|（有）)/g;

function findCompany(text, { last = true } = {}) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hits = [];
  lines.forEach((line) => {
    if (OWN_COMPANY_RE.test(line) || /御中|様/.test(line)) return; // 宛名(未来栄 ○○様)は除く
    const m = line.match(COMPANY_RE);
    if (m) hits.push(m[0].replace(/\s+/g, " ").trim());
  });
  return hits.length ? (last ? hits[hits.length - 1] : hits[0]) : "";
}

// 転送・返信で引用された元のメールの見出し(差出人・From)を探す
const FORWARD_MARK_RE = /^(?:-{2,}\s*(?:Original Message|Forwarded message|転送されたメッセージ|元のメッセージ)\s*-{2,}|_{5,})\s*$/im;
const HEADER_FROM_RE = /^(?:From|差出人|送信者)\s*[:：]\s*(.+)$/im;

function splitForwarded(text) {
  const t = String(text || "");
  const mark = FORWARD_MARK_RE.exec(t);
  let idx = mark ? mark.index : -1;
  const from = HEADER_FROM_RE.exec(mark ? t.slice(mark.index) : t);
  if (!mark && from) idx = from.index;
  if (idx < 0 || !from) return null;
  return { top: t.slice(0, idx), quoted: t.slice(idx), from: from[1].trim() };
}

// 件名から「RE:」「FW:」「転送:」などを外す
function cleanSubject(s) {
  return String(s || "").replace(/^\s*((re|fw|fwd)\s*[:：]|転送\s*[:：]|返信\s*[:：]|\[[^\]]*\]\s*)+/i, "").trim();
}

// メールアドレスのドメインから、これまでの案件の客先を探す(紹介元・依頼主の手がかり)
function customerByDomain(email, orders) {
  const d = String(email || "").split("@")[1];
  if (!d || /gmail|yahoo|outlook|hotmail|icloud|docomo|ezweb|softbank/i.test(d)) return "";
  const hit = (orders || []).find((o) => [o.requesterEmail, o.introducerEmail, o.quoteMailToEmail].some((e) => String(e || "").toLowerCase().endsWith("@" + d.toLowerCase())));
  if (!hit) return "";
  return [hit.requesterEmail, hit.quoteMailToEmail].some((e) => String(e || "").toLowerCase().endsWith("@" + d.toLowerCase())) ? hit.customer : hit.introducer || "";
}

/* メール(parseMailFile の結果)から、見積もり依頼の内容を読み取る。
   → { company, person, email, introducer, introducerPerson, introducerEmail, forwarded, subject, drawings:[{name,blob}], others:[...] } */
function readQuoteRequestMail(mail, orders) {
  const text = mail.text || String(mail.html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ");
  const sender = splitPerson(mail.from);
  const fwd = /^\s*(fw|fwd)\s*[:：]|^\s*転送/i.test(mail.subject || "") ? splitForwarded(text) : null;
  const out = { subject: cleanSubject(mail.subject), forwarded: !!fwd, introducer: "", introducerPerson: "", introducerEmail: "" };
  if (fwd && !OWN_COMPANY_RE.test(fwd.from)) {
    // 転送：元のメールの差出人が依頼主、転送した人の会社が紹介元
    const orig = splitPerson(fwd.from);
    out.person = orig.name;
    out.email = orig.email;
    out.company = findCompany(fwd.quoted) || customerByDomain(orig.email, orders) || companyFromName(orig.name);
    out.introducerPerson = sender.name;
    out.introducerEmail = sender.email;
    out.introducer = findCompany(fwd.top) || customerByDomain(sender.email, orders) || companyFromName(sender.name);
  } else {
    const body = (splitForwarded(text) || { top: text }).top; // 返信で引用された古いメールは見ない
    out.person = sender.name;
    out.email = sender.email;
    out.company = findCompany(body) || customerByDomain(sender.email, orders) || companyFromName(sender.name);
  }
  out.person = personOnly(out.person, out.company);
  out.introducerPerson = personOnly(out.introducerPerson, out.introducer);
  // 本文に埋め込まれた署名のロゴなど(image001.png)は図面にしない
  const inline = (a) => /^image\d+\.(png|jpe?g|gif)$/i.test(a.name);
  const isDrawing = (a) => /\.(pdf|png|jpe?g|tiff?|gif|bmp|webp|dxf|dwg)$/i.test(a.name) && !inline(a);
  out.drawings = (mail.attachments || []).filter(isDrawing);
  out.others = (mail.attachments || []).filter((a) => !isDrawing(a) && !inline(a));
  return out;
}

// 差出人の表示名に会社名が入っていれば取り出す(「山田太郎(○○工業株式会社)」など)
function companyFromName(name) {
  const m = String(name || "").match(COMPANY_RE);
  return m ? m[0].trim() : "";
}

// 表示名から会社名を外して、担当者の名前だけにする
function personOnly(name, company) {
  let n = String(name || "");
  if (company) n = n.replace(company, "");
  return n.replace(COMPANY_RE, "").replace(/[()（）\[\]【】/／|｜]/g, " ").replace(/\s+/g, " ").trim();
}


/* ---------- 見積回答(2026-12-16 社長のリクエスト) ----------
   見積もりは、当社が客先に送った「見積回答」のメール(Outlookの送信済みアイテム)から登録する。
   宛先と本文の宛名から客先を、送った日から見積回答日を読み取り、本文はあとで検索できるように取っておく。
   添付は「当社の見積書」(名前に「見積」があるもの・Excel)、「図面」、「その他」に分ける。 */
function mailPlainText(mail) {
  return mail.text || String(mail.html || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ");
}

function readQuoteAnswerMail(mail, orders) {
  const text = mailPlainText(mail);
  const sender = splitPerson(mail.from);
  const sent = OWN_COMPANY_RE.test(mail.from) || !mail.from;
  const top = (splitForwarded(text) || { top: text }).top; // 当社が書いた部分(下に引用された客先のメールは別に見る)
  const quoted = text.slice(top.length);
  const toList = String(mail.to || "").split(/[、,;]/).map((t) => splitPerson(t)).filter((p) => p.email || p.name);
  const to = toList.find((p) => !OWN_COMPANY_RE.test(p.email + p.name)) || toList[0] || { name: "", email: "" };
  // 宛名の行(「○○株式会社 ○○様」「○○㈱ 御中」)の会社名
  const addressee = (() => {
    const lines = String(top).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 8);
    // 「株式会社○○ ○○様」の1行のほか、会社名の行の下に「○○ 様」の行が続く書き方も
    const companyIn = (line) => {
      if (!line || OWN_COMPANY_RE.test(line)) return "";
      const m = line.match(COMPANY_RE);
      return m ? m[0].replace(/\s*(様|御中|殿).*$/, "").replace(/\s+/g, " ").trim() : "";
    };
    for (let i = 0; i < lines.length; i++) {
      if (!/様|御中|殿/.test(lines[i])) continue;
      const hit = companyIn(lines[i]) || companyIn(lines[i - 1]);
      if (hit) return hit;
    }
    return "";
  })();
  const company = sent
    ? addressee || customerByDomain(to.email, orders) || companyFromName(to.name) || findCompany(quoted)
    : findCompany(top) || customerByDomain(sender.email, orders) || companyFromName(sender.name);
  const inline = (a) => /^image\d+\.(png|jpe?g|gif)$/i.test(a.name);
  const isEstimate = (a) => /見積|御見積|quotation|estimate/i.test(a.name) || /\.(xlsx?|xlsm)$/i.test(a.name);
  const isDrawing = (a) => /\.(pdf|png|jpe?g|tiff?|gif|bmp|webp|dxf|dwg)$/i.test(a.name);
  const atts = (mail.attachments || []).filter((a) => !inline(a));
  return {
    sent,
    subject: cleanSubject(mail.subject),
    company,
    person: personOnly(sent ? to.name : sender.name, company),
    email: sent ? to.email : sender.email,
    to: mail.to || "",
    text: String(text).slice(0, 20000),
    estimates: atts.filter(isEstimate),
    drawings: atts.filter((a) => !isEstimate(a) && isDrawing(a)),
    others: atts.filter((a) => !isEstimate(a) && !isDrawing(a)),
  };
}

/* ---------- このパソコンで見た案件(2026-12-23 社長のリクエスト) ----------
   ほかのパソコンで追加・更新された案件に「NEW」「更新」の印を出す。
   見たかどうかは、このパソコン(ブラウザ)に覚える(同じアカウントを何台かで使っているため)。
   自分のパソコンでの更新は、書き込むときの deviceId(updatedOn など)で見分けて印を出さない。
   初めて開いたときより前の追加・更新には印を出さない。 */
const SEEN_KEY = "miraiei.seenCases.v1";
let seenCache = null;
function tsMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v.toDate === "function") return v.toDate().getTime();
  if (typeof v === "number") return v;
  if (typeof v.seconds === "number") return v.seconds * 1000;
  return 0;
}
function seenData() {
  if (seenCache) return seenCache;
  try {
    const s = JSON.parse(localStorage.getItem(SEEN_KEY) || "null");
    if (s && s.init && s.m) return (seenCache = s);
  } catch (e) { /* 読めなければ作り直す */ }
  seenCache = { init: Date.now(), m: {} };
  saveSeenData();
  return seenCache;
}
function saveSeenData() {
  const s = seenCache;
  if (!s) return;
  const keys = Object.keys(s.m);
  if (keys.length > 1500) keys.sort((a, b) => s.m[a] - s.m[b]).slice(0, keys.length - 1500).forEach((k) => delete s.m[k]);
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(s)); } catch (e) { /* 覚えられなくても一覧は出す */ }
}
function reloadSeenData() { seenCache = null; }
function markCasesSeen(ids) {
  const s = seenData();
  const now = Date.now();
  (Array.isArray(ids) ? ids : [ids]).filter(Boolean).forEach((id) => { s.m[id] = now; });
  saveSeenData();
}
// ほかのパソコンでの、いちばん新しい追加・更新の時刻(案件・書類・部品の行)
function otherActivityMs(order, files, rows) {
  const me = deviceId();
  let t = 0;
  const bump = (on, ...ts) => { if (on && on === me) return; ts.forEach((v) => { t = Math.max(t, tsMillis(v)); }); };
  bump(order.updatedOn || order.createdOn, order.updatedAt, order.createdAt);
  (files || []).forEach((f) => bump(f.editedOn || f.createdOn, f.createdAt, f.editedAt, f.renamedAt, f.retypedAt));
  (rows || []).forEach((r) => bump(r.updatedOn || r.createdOn, r.updatedAt, r.createdAt));
  return t;
}
// "new"：ほかのパソコンで登録されて、このパソコンでまだ開いていない / "updated"：開いたあとに、ほかのパソコンで更新された
function caseSeenState(order, activityMs) {
  const s = seenData();
  const seen = s.m[order.id];
  if (!seen && order.createdOn !== deviceId() && tsMillis(order.createdAt) > s.init) return "new";
  return activityMs > (seen || s.init) + 5000 ? "updated" : "";
}

/* ---------- 受注残(2026-12-23 社長の相談。ユーザー決定：まだ出荷していないもので数える) ----------
   asOf(“2026-12-31”)の時点で、受注していて(受注日 ≦ asOf)、まだ出荷していない部品の「数量×受注単価」。
   見積もり中・受注せずの案件は数えない。部品の行の受注日があればそれを使う(追加の部品など)。
   一部だけ出荷した案件は、残りの部品だけ。部品の行が無い案件は、案件の金額(出荷済みになるまで)。 */
function backlogEntries(orders, allRows, asOf) {
  const out = [];
  (orders || []).forEach((o) => {
    if (isQuoteOrder(o) || isLostOrder(o)) return;
    const received = orderReceivedDate(o);
    if (!received || received > asOf) return;
    const group = customerGroupOf(o.customer);
    const rows = orderItemRows(o, allRows);
    if (rows.length) {
      rows.forEach((r) => {
        const rDate = r.orderDate && r.orderDate > received ? r.orderDate : received;
        if (rDate > asOf) return;
        const ship = itemShipDate(r, o);
        if (ship && ship <= asOf) return;
        const qty = Number(r.qty) || 0;
        const price = r.orderUnitPrice === "" || r.orderUnitPrice === null || r.orderUnitPrice === undefined ? null : Number(r.orderUnitPrice);
        out.push({ group, order: o, row: r, received: rDate, due: r.dueDate || o.dueDate || "", qty, noPrice: price === null || Number.isNaN(price),
          amount: qty * (Number(price) || 0), name: `${r.drawingNo || ""}　${r.productName || ""}`.trim() });
      });
    } else {
      if (isShipped(o.status) && orderShipDate(o) && orderShipDate(o) <= asOf) return;
      const amount = typeof o.amount === "number" ? o.amount : Number(o.amount) || 0;
      out.push({ group, order: o, row: null, received, due: o.dueDate || "", qty: 0, noPrice: !amount, amount,
        name: o.productName || o.caseCode || "（品名なし）" });
    }
  });
  return out;
}
