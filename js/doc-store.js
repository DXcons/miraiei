/* ==========================================================
   未来栄株式会社 図面管理システム  注文書・材料注文書・納品書
   ----------------------------------------------------------
   これまでExcel(「出荷済 MDA-○○○○○○○ 客先.xlsx」)で作っていた書類を、
   案件ページから作って印刷・PDF保存する。

     purchaseOrders/{id} … 下請け・材料屋への注文書1枚。
                            案件キー・受注№・宛先・納入先・明細行など
   注文書の明細行のうち、表の行(caseItems)と結びつけたものは、その行の
   外注の内訳(costs)に自動で入る(poId付き)。注文書を直す・消すと内訳も直る。

   受注№(例 MDA2607023)は取引(orders.orderNo)に持つ。
   「MDA＋受注日の年2桁＋月2桁＋その月の連番3桁」で自動採番し、手で直せる。
   ========================================================== */

const PO_COLLECTION = "purchaseOrders";

// 書類に印字する未来栄の情報
const COMPANY = {
  name: "未来栄株式会社",
  head: { label: "本社", zip: "〒910-0369", address: "福井県坂井市丸岡町新九頭竜2-150-1", tel: "0776-97-9677", fax: "0776-97-9678" },
  factory: { label: "工場", zip: "〒919-0461", address: "福井県坂井市春江町江留上緑29", tel: "0776-50-7505", fax: "0776-50-7506" },
};

// 納入先の選択肢(弊社工場が既定)
const OWN_DESTINATIONS = [
  { key: "factory", name: "弊社工場", tel: COMPANY.factory.tel, address: `${COMPANY.factory.zip}　${COMPANY.factory.address}` },
  { key: "head", name: "弊社", tel: COMPANY.head.tel, address: `${COMPANY.head.zip}　${COMPANY.head.address}` },
];

// 注文書の宛先と、直送するときの納入先の候補になる外注先・材料屋は、
// case-store.js の PARTNER_VENDORS(Firestore の settings/partners から読む)。
// short はExcelの「メーカー」「手配先」欄に入れていた略称。
// 納品書の宛名(CUSTOMER_FORMAL_NAMES)も同じ場所から読む。

const PO_KINDS = { order: "注文書", material: "材料注文書" };

// 材料注文書の宛先の候補(材料屋。2026-11-16 社長のリクエスト)
const MATERIAL_VENDORS = ["カラヤ㈱", "㈱金太", "㈱伸榮商会", "北鋼シャーリング㈱"];

/* ---------- 外注先 ---------- */

// 外注先の名前の比べ方：「栄／榮」「会／會」、㈱と(株)、空白の違いは同じ会社とみなす
// (「㈱伸栄商会」と正式名称「㈱伸榮商会」が宛先の候補に2つ出ていた。2026-12-13 社長の指摘)
function vendorKey(name) {
  return String(name || "").normalize("NFKC").replace(/榮/g, "栄").replace(/會/g, "会")
    .replace(/株式会社|\(株\)/g, "㈱").replace(/有限会社|\(有\)/g, "㈲").replace(/[\s　]/g, "");
}

// 名前の一覧から、同じ会社(vendorKey が同じ)を1つにする。先に出た名前(登録した正式名称)を残す
function uniqueVendorNames(names) {
  const seen = new Map();
  names.forEach((n) => { if (n && !seen.has(vendorKey(n))) seen.set(vendorKey(n), n); });
  return Array.from(seen.values());
}

// 登録済みの外注先＋これまでの注文書に出てきた外注先(新しい情報を優先)。
// 表記ちがいの同じ会社は1つにまとめ、名前は登録した正式名称を使う
function knownVendors(pos) {
  const map = new Map(PARTNER_VENDORS.map((v) => [vendorKey(v.name), { ...v }]));
  const entry = (name) => map.get(vendorKey(name)) || { name, short: "", tel: "", address: "" };
  (pos || []).forEach((po) => {
    if (!po.vendor) return;
    const v = entry(po.vendor);
    if (po.vendorShort) v.short = po.vendorShort;
    map.set(vendorKey(po.vendor), v);
    // 直送先として使った住所・電話も覚えておく
    const dest = po.deliverTo;
    if (dest && dest.name && !OWN_DESTINATIONS.some((o) => o.name === dest.name)) {
      const dv = entry(dest.name);
      if (dest.tel) dv.tel = dest.tel;
      if (dest.address) dv.address = dest.address;
      map.set(vendorKey(dest.name), dv);
    }
  });
  return Array.from(map.values());
}

/* ---------- 読み書き ---------- */

async function fetchAllPurchaseOrders() {
  const snapshot = await db.collection(PO_COLLECTION).get();
  return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function fetchCasePurchaseOrders(caseKey) {
  return (await fetchAllPurchaseOrders()).filter((po) => po.caseKey === caseKey);
}

function poTotal(po) {
  return (po.lines || []).reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.unitPrice) || 0), 0);
}

/**
 * 案件の受注金額・仕入原価・粗利(Excelの受発注書の右上と同じ考え方)。
 *   受注金額 = 表の行の 受注単価×数量 の合計(行が無いときは案件の金額(税抜))
 *   仕入原価 = 外注費(注文書の合計) + 工場仕入(材料注文書の合計) + 手入力の外注単価(注文書から入ったもの以外)
 * 注文書から表の行に入った外注単価(poId のある内訳)は、注文書の合計で数えるので二重に足さない。
 * rows: 案件の表の行、pos: 案件の注文書、fallbackAmount: 案件の金額(税抜)、makeType: 案件の区分(工場／工場＋外注／外注)
 *
 * 工場分(Excelの「工場」タブの右上)も出す。
 *   工場の受注金額 = 工場で作る行の 受注単価×数量
 *   工場の原価     = 工場分の注文書・材料注文書 + 工場で作る行の手入力の外注単価
 *   行の工場／外注は rowMakeBy()、注文書の工場分／外注分は poSection() で決める。
 */
// 行(品物)を工場で作るか。行に指定が無ければ案件の区分に従う(工場＋外注で未指定なら "")
function rowMakeBy(row, makeType) {
  if (row.makeBy === "工場" || row.makeBy === "外注") return row.makeBy;
  if (makeType === "工場") return "工場";
  if (makeType === "外注") return "外注";
  return "";
}

// 注文書が工場分か外注分か。指定が無ければ、材料注文書と「工場のみ」の案件は工場分、
// 結びつけた行がすべて工場で作る行なら工場分、それ以外は外注分
function poSection(po, rows, makeType) {
  if (po.section === "工場" || po.section === "外注") return po.section;
  if (po.kind === "material" || makeType === "工場") return "工場";
  const linked = (po.lines || []).map((l) => rows.find((r) => r.id === l.itemId)).filter(Boolean);
  return linked.length && linked.every((r) => rowMakeBy(r, makeType) === "工場") ? "工場" : "外注";
}

function caseProfit(rows, pos, fallbackAmount, makeType) {
  const qtyOf = (r) => Number(r.qty) || 0;
  const orderOf = (r) => (Number(r.orderUnitPrice) || 0) * qtyOf(r);
  const manualOf = (r) => {
    const costs = caseCostLines(r);
    if (!costs.length) return (Number(r.outsourceUnitPrice) || 0) * qtyOf(r);
    const perPiece = costs.filter((c) => !isReferenceCost(c) && !c.poId).reduce((s, c) => s + (Number(c.unitPrice) || 0), 0);
    return perPiece * qtyOf(r);
  };
  const sum = (list, fn) => list.reduce((t, x) => t + fn(x), 0);
  const rate = (order, profit) => (order ? (profit / order) * 100 : null);
  const amount = typeof fallbackAmount === "number" ? fallbackAmount : 0;

  const fromRows = sum(rows, orderOf);
  const orderTotal = fromRows || amount;
  const outsourcePo = sum(pos.filter((p) => p.kind !== "material"), poTotal);
  const materialPo = sum(pos.filter((p) => p.kind === "material"), poTotal);
  const manual = sum(rows, manualOf);
  const cost = outsourcePo + materialPo + manual;
  const profit = orderTotal - cost;

  // 工場分
  const factoryRows = rows.filter((r) => rowMakeBy(r, makeType) === "工場");
  const factoryPos = pos.filter((p) => poSection(p, rows, makeType) === "工場");
  const fOrder = rows.length ? sum(factoryRows, orderOf) : (makeType === "工場" ? amount : 0);
  const fCost = sum(factoryPos, poTotal) + sum(factoryRows, manualOf);
  const factory = {
    orderTotal: fOrder, cost: fCost, profit: fOrder - fCost, rate: rate(fOrder, fOrder - fCost),
    rowCount: factoryRows.length,
    unsetCount: rows.filter((r) => rowMakeBy(r, makeType) === "").length, // 工場か外注か決まっていない行
    has: makeType === "工場" || makeType === "工場＋外注" || factoryRows.length > 0 || factoryPos.length > 0,
  };
  return { orderTotal, outsourcePo, materialPo, manual, cost, profit, rate: rate(orderTotal, profit), factory };
}

/**
 * 注文書を保存し、表の行の外注の内訳に反映する。
 * po: { id?, caseKey, kind, vendor, vendorShort, issueDate, orderNo, deliverTo, remarks, shipNote, lines[] }
 * rows: この案件の表の行(caseItems)。反映した結果で書き換えて返す。
 */
async function savePurchaseOrder(po, rows) {
  const ref = po.id ? db.collection(PO_COLLECTION).doc(po.id) : db.collection(PO_COLLECTION).doc();
  const data = { ...po };
  delete data.id;
  data.updatedBy = auth.currentUser ? auth.currentUser.email : "";
  data.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
  await ref.set(data);
  const saved = { id: ref.id, ...data };
  await syncPurchaseOrderCosts(saved, rows);
  return saved;
}

async function deletePurchaseOrder(po, rows) {
  await db.collection(PO_COLLECTION).doc(po.id).delete();
  await syncPurchaseOrderCosts({ ...po, lines: [] }, rows);
}

/**
 * 注文書の明細のうち、表の行と結びついたものを、その行の外注の内訳(costs)に入れる。
 * 同じ注文書から入れた内訳(poIdが同じもの)は、いったん外してから入れ直す。
 * 単価は「注文書の金額 ÷ 部品の数量」で1個あたりにする(材料を4本まとめて注文した場合など)。
 */
async function syncPurchaseOrderCosts(po, rows) {
  const touched = new Set();
  rows.forEach((r) => {
    if (caseCostLines(r).some((c) => c.poId === po.id)) touched.add(r.id);
  });
  (po.lines || []).forEach((l) => { if (l.itemId) touched.add(l.itemId); });

  for (const id of touched) {
    const r = rows.find((x) => x.id === id);
    if (!r) continue;
    let costs = caseCostLines(r).filter((c) => c.poId !== po.id);
    // 内訳を作る前に手入力されていた外注単価は、消さずに内訳の1行として残す
    if (!caseCostLines(r).length && r.outsourceUnitPrice !== null && r.outsourceUnitPrice !== undefined && r.outsourceUnitPrice !== "") {
      costs = [{ vendor: r.outsourcer || "", process: "（手入力していた外注単価）", unitPrice: Number(r.outsourceUnitPrice), qty: r.qty || 0, quoteNo: "", ref: "", kind: "" }];
    }
    (po.lines || []).forEach((l, i) => {
      if (l.itemId !== id) return;
      const amount = (Number(l.qty) || 0) * (Number(l.unitPrice) || 0);
      const perPiece = r.qty ? Math.round(amount / r.qty) : Number(l.unitPrice) || 0;
      const process = po.kind === "material"
        ? `材料（${[l.name, l.size, l.material].filter(Boolean).join(" ")}）`
        : (l.spec || "外注加工");
      costs.push({
        vendor: po.vendorShort || po.vendor, process, unitPrice: perPiece, qty: r.qty || Number(l.qty) || 0,
        quoteNo: "", ref: `${PO_KINDS[po.kind] || "注文書"} ${po.orderNo || ""}（${formatOrderDate(po.issueDate)}）`,
        kind: "", poId: po.id, poLine: i,
      });
    });
    const fields = {
      costs,
      outsourceUnitPrice: costs.length ? sumCostLines(costs) : null,
      outsourcer: costVendors(costs).join("、"),
      outsourceQty: r.qty || 0,
    };
    await updateCaseItem(id, fields);
    Object.assign(r, fields);
  }
}

/* ---------- 印影(担当者印) ----------
   公開しているアプリのファイルには入れず、ログインした人だけが読める
   Firestore の settings/seal に画像(dataURL)で保存する。
   2026-11-16 から複数登録できる：seals = [{ name: "中嶋", image: "data:..." }, …]。
   注文書を作るときに「押印」で名前を選び、注文書に sealName として保存する。
   前の形(image が1つだけ)で登録した印は「登録済みの印」という名前で扱う。 */
const LEGACY_SEAL_NAME = "登録済みの印";
const SEAL_PICK_KEY = "miraiei.sealName";

async function loadSeals() {
  try {
    const doc = await db.collection(SETTINGS_COLLECTION).doc("seal").get();
    if (!doc.exists) return [];
    const d = doc.data();
    const list = Array.isArray(d.seals) ? d.seals.filter((s) => s && s.name && s.image) : [];
    if (!list.length && d.image) list.push({ name: LEGACY_SEAL_NAME, image: d.image });
    return list;
  } catch (err) {
    console.warn("印影を読み込めませんでした", err);
    return [];
  }
}

async function saveSeals(list) {
  await db.collection(SETTINGS_COLLECTION).doc("seal").set({
    seals: list.map((s) => ({ name: s.name, image: s.image })),
    image: firebase.firestore.FieldValue.delete(),
    updatedBy: auth.currentUser ? auth.currentUser.email : "",
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
}

// 注文書に押す印の画像。sealName が "" なら押さない。
// sealName の無い前の注文書は、登録した印が1つだけならそれを押す(これまでと同じ)
function sealImageFor(po, seals) {
  if (po.sealName === undefined || po.sealName === null) return seals.length === 1 ? seals[0].image : "";
  const s = seals.find((x) => x.name === po.sealName);
  return s ? s.image : "";
}

function lastSealName() {
  try { return localStorage.getItem(SEAL_PICK_KEY) || ""; } catch (e) { return ""; }
}

function rememberSealName(name) {
  try { localStorage.setItem(SEAL_PICK_KEY, name || ""); } catch (e) { /* 覚えられなくても注文書は作れる */ }
}

// 画像ファイルを小さめのPNGのdataURLにする(印影は小さいので最大300px)
function imageFileToDataUrl(file, maxEdge = 300) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("画像を読み込めませんでした"));
    };
    img.src = url;
  });
}

/* ==========================================================
   印刷用の書類(HTML)。Excelの書式に合わせている。
   ========================================================== */

const yen = (n) => (n === null || n === undefined || n === "" || isNaN(n) ? "" : Number(n).toLocaleString("ja-JP"));

// "2026-08-24" → 「2026年8月24日」
function jpDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : "";
}

// "2026-09-08" → 「2026/9/8」
function slashDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
  return m ? `${m[1]}/${Number(m[2])}/${Number(m[3])}` : "";
}

/* 本社・工場の住所の前の□。選んだほうを■(黒く塗りつぶす)にする(2026-11-16 社長のリクエスト。作る書類すべて)。
   mark: "head"(本社)・"factory"(工場)・""(塗らない) */
const ADDR_MARKS = [
  { value: "", label: "塗らない（□のまま）" },
  { value: "head", label: "本社を■にする" },
  { value: "factory", label: "工場を■にする" },
];
const ADDR_MARK_KEY = "miraiei.addrMark";

// 前に選んだものを既定にする(この端末だけ。使えないときは「塗らない」)
function lastAddrMark() {
  try { return localStorage.getItem(ADDR_MARK_KEY) || ""; } catch (e) { return ""; }
}

function rememberAddrMark(mark) {
  try { localStorage.setItem(ADDR_MARK_KEY, mark || ""); } catch (e) { /* 保存できなくても印刷はできる */ }
}

// 選択欄(<select>)に選択肢を入れる。value を省くと前に選んだもの
function fillAddrMarkSelect(sel, value) {
  sel.innerHTML = ADDR_MARKS.map((m) => `<option value="${m.value}">${m.label}</option>`).join("");
  sel.value = value === undefined || value === null ? lastAddrMark() : value;
}

/* ---------- Excelのシートをそのまま再現する(2026-11-18) ----------
   Excel(「出荷済 MDA-2607-023　DID●.xlsx」の受発注書・工場・納品書シート)の
   列の幅・行の高さ・文字の大きさ・罫線・結合セルを、セル番地のまま書き写して表にする。
   寸法はExcelの値(pt)で書き、印刷したExcel(PDF)と同じ大きさになるように
   横 sx・縦 sy・文字 sf を掛ける(Excelは印刷すると、横・縦・文字で縮み方が少し違うため)。 */

// "B26" → { r: 行(0から), c: 列(0から) }。base は表の1行目にあたるExcelの行番号
function xlAddr(a, base) {
  const m = /^([A-Z]+)(\d+)$/.exec(a);
  return { c: m[1].split("").reduce((t, ch) => t * 26 + ch.charCodeAt(0) - 64, 0) - 1, r: Number(m[2]) - base };
}

/* sheet: { cols:[幅pt], rows:[高さpt], base:1行目のExcel行番号, sx, sy, sf, cells:[[番地, 中身html, 書式]], overlays:[{x,y,w,h,html}] }
   書式: fs 文字pt(既定10)・al "l"|"c"|"r"・va "t"|"m"|"b"・bd 罫線 "lrtb" の組合せ・fill 灰色・u 下線・color・wrap 折り返し */
function xlSheetHtml(sheet) {
  const { cols, rows, base, sx, sy, sf, cells, overlays = [], cls = "" } = sheet;
  const pt = (v) => `${Math.round(v * 100) / 100}pt`;
  const grid = rows.map(() => cols.map(() => null));
  cells.forEach(([ref, html, f = {}]) => {
    const [a, b = a] = ref.split(":");
    const p = xlAddr(a, base), q = xlAddr(b, base);
    const cell = { html, f, rs: q.r - p.r + 1, cs: q.c - p.c + 1 };
    for (let r = p.r; r <= q.r; r++) for (let c = p.c; c <= q.c; c++) grid[r][c] = "x";
    grid[p.r][p.c] = cell;
  });
  const AL = { l: "left", c: "center", r: "right" };
  const VA = { t: "top", m: "middle", b: "bottom" };
  const LINE = "0.75pt solid #000";
  const td = (cell) => {
    if (cell === "x") return "";
    if (!cell) return "<td></td>";
    const f = cell.f;
    const st = [`font-size:${pt((f.fs || 10) * sf)}`];
    if (f.al) st.push(`text-align:${AL[f.al]}`);
    if (f.va && f.va !== "m") st.push(`vertical-align:${VA[f.va]}`);
    const bd = f.bd || "";
    if (bd.includes("l")) st.push(`border-left:${LINE}`);
    if (bd.includes("r")) st.push(`border-right:${LINE}`);
    if (bd.includes("t")) st.push(`border-top:${LINE}`);
    if (bd.includes("b")) st.push(`border-bottom:${LINE}`);
    if (f.color) st.push(`color:${f.color}`);
    const klass = [f.fill ? "xl-fill" : "", f.u ? "xl-u" : "", f.wrap ? "xl-wrap" : ""].filter(Boolean).join(" ");
    return `<td${cell.rs > 1 ? ` rowspan="${cell.rs}"` : ""}${cell.cs > 1 ? ` colspan="${cell.cs}"` : ""}${klass ? ` class="${klass}"` : ""} style="${st.join(";")}">${cell.html ?? ""}</td>`;
  };
  const width = cols.reduce((t, w) => t + w, 0) * sx;
  return `
    <div class="xl-sheet ${cls}" style="width:${pt(width)}">
      <table class="xl-grid" style="width:${pt(width)}">
        <colgroup>${cols.map((w) => `<col style="width:${pt(w * sx)}">`).join("")}</colgroup>
        <tbody>${rows.map((h, r) => `<tr style="height:${pt(h * sy)}">${grid[r].map(td).join("")}</tr>`).join("")}</tbody>
      </table>
      ${overlays.map((o) => `<div class="xl-over" style="left:${pt(o.x * sx)};top:${pt(o.y * sy)};width:${pt(o.w * sx)};height:${pt(o.h * sy)}">${o.html}</div>`).join("")}
    </div>`;
}

// 本社・工場の住所の行(□は、選んだほうを■にする)。注文書は□だけ少し大きい(Excelと同じ)
const addrLine = (mark, key, bigBox) =>
  ` ${bigBox ? `<span style="font-size:1.1em">${mark === key ? "■" : "□"}</span>` : mark === key ? "■" : "□"} ${COMPANY[key].label}　${COMPANY[key].zip} ${COMPANY[key].address}`;
const telLine = (key) => `TEL ${COMPANY[key].tel}　 FAX ： ${COMPANY[key].fax}`;
const LOGO_HTML = `<img class="xl-logo" src="img/logo.jpg" alt="未来栄株式会社">`;

// 明細の納期。カレンダーで選んだ「2026-11-20」は「11/20」と印刷する。前に手入力した文字はそのまま
function poDueText(due) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(due || ""));
  return m ? `${Number(m[1])}/${Number(m[2])}` : String(due || "");
}

// Excelの「#,##0_ 」(数字のあとに半角1つ分あける)
const xlNum = (n) => (n === "" || n === null || n === undefined || isNaN(n) ? "" : `${yen(n)}&nbsp;`);

// 注文書・材料注文書(A4横)。注文書はExcelの「受発注書」シート24〜46行、材料注文書は「工場」シート24〜47行と同じ。
// 列：№・図面№/部品名称(名称)・表示型式(SIZE)・材質・数量(数・単位)・ﾒｰｶｰ・手配先・単価・金額・納期
function purchaseOrderHtml(po, sealImage) {
  const material = po.kind === "material";
  const mark = po.addrMark || "";
  const ROWS = 11;
  const lines = (po.lines || []).slice();
  while (lines.length < ROWS) lines.push(null);
  // 1枚目の行の位置。材料注文書は表題の行が1行多い(「工場」シートと同じ)
  const T = 24;                      // 表題の行
  const o = material ? 1 : 0;        // 材料注文書は宛名から下が1行ずつ下がる
  const H = 30 + o;                  // 明細の見出しの行
  const L = H + 1;                   // 明細の1行目
  const E = L + lines.length;        // total の行
  const B = E + 1;                   // 納入先・備考欄の1行目
  const D = material ? 12 : 10;      // 明細の名称・型式・材質・数量の文字(材料注文書は見間違えないように大きく。Excelと同じ)
  const cells = [];
  const c = (ref, html, f) => cells.push([ref, html, f]);

  // 表題・日付
  if (material) c(`G${T}:L${T}`, " 材 料 注 文 書 ", { fs: 20, al: "c" });
  else c(`C${T}:F${T}`, "　注　文　書", { fs: 16 });
  c(`R${T + o}:S${T + o + 1}`, escapeHtml(jpDate(po.issueDate)), { al: "r", u: true });
  // 宛名
  c(`B${25 + o}:E${25 + o}`, escapeHtml(po.vendor || ""), { fs: 12, al: "c", bd: "b" });
  c(`F${25 + o}:G${25 + o}`, " 御中");
  c(`B${26 + o}:E${26 + o}`, escapeHtml(po.vendorPerson || ""), { fs: 12, al: "c", bd: "b" });
  c(`F${26 + o}:G${26 + o}`, " 様");
  c(`A${27 + o}:L${27 + o}`, "　　下記の通り御注文申し上げますので、御用命賜りますようお願い申し上げます。", { fs: 9 });
  c(`B${28 + o}`, "№", { al: "r", bd: "b", color: "#0070c0" });
  c(`C${28 + o}:D${28 + o}`, escapeHtml(po.orderNo || ""), { al: "c", bd: "b" });
  c(`B${29 + o}:L${29 + o}`, "※納品書・請求書に上記№を記載してください。", { fs: 9 });
  // 本社・工場の住所
  c(`M${26 + o}:S${26 + o}`, addrLine(mark, "head", true));
  c(`N${27 + o}:S${27 + o}`, telLine("head"), { va: "t" });
  c(`M${28 + o}:R${28 + o}`, addrLine(mark, "factory", true));
  c(`N${29 + o}:R${29 + o}`, telLine("factory"), { va: "t" });

  // 明細の見出し
  const th = { al: "c", bd: "lrtb", fill: true };
  c(`A${H}`, "№", th);
  // 材料注文書は「メーカー」「手配先」の列を無くし、その幅を名称・SIZEに回す(2026-12-13 社長のリクエスト)。
  // 列の幅は変えずにセルの結合で組み替える：名称 B:E、SIZE F:K、材質 L:N、数量 O、単位 P(数量の見出しは O:P)
  if (material) {
    c(`B${H}:E${H}`, "名称", th); c(`F${H}:K${H}`, "SIZE", th); c(`L${H}:N${H}`, "材質", th); c(`O${H}:P${H}`, "数量", th);
  } else {
    c(`B${H}:F${H}`, "図面№/部品名称", th); c(`G${H}:J${H}`, "表示型式", th); c(`K${H}`, "材質", th);
    c(`L${H}:M${H}`, "数量", th); c(`N${H}`, "ﾒｰｶｰ", th); c(`O${H}:P${H}`, "手配先", th);
  }
  c(`Q${H}`, "単価", th); c(`R${H}`, "金額", th); c(`S${H}`, "納期", th);

  // 明細
  let no = 0;
  lines.forEach((l, i) => {
    const r = L + i;
    const isNote = l && !l.qty && !l.unitPrice; // 「※ブランク材支給日…」のような注記だけの行
    if (l && !isNote) no++;
    const v = (k) => (l ? escapeHtml(l[k] ?? "") : "");
    const b = { bd: "lrtb" };
    c(`A${r}`, l && !isNote ? no : "", { fs: 8, al: "r", bd: "lrtb" });
    if (material) {
      c(`B${r}:E${r}`, v("name"), { ...b, fs: D });
      c(`F${r}:K${r}`, v("size"), { ...b, fs: D });
      c(`L${r}:N${r}`, v("material"), { ...b, fs: D, al: "c" });
      c(`O${r}`, l && !isNote ? v("qty") : "", { ...b, fs: D, al: "r" });
      c(`P${r}`, l && !isNote ? escapeHtml(l.unit || "個") : "", { ...b, al: "c" });
    } else {
      c(`B${r}:F${r}`, v("name"), { ...b, fs: D });
      c(`G${r}:J${r}`, v("spec"), { ...b, fs: D });
      c(`K${r}`, v("material"), { ...b, fs: D, al: "c" });
      c(`L${r}`, l && !isNote ? v("qty") : "", { ...b, fs: D, al: "r" });
      c(`M${r}`, l && !isNote ? escapeHtml(l.unit || "個") : "", { ...b, al: "c" });
      c(`N${r}`, v("maker"), { ...b, al: "c" });
      c(`O${r}:P${r}`, v("arranger"), { ...b, al: "c" });
    }
    c(`Q${r}`, l && !isNote ? xlNum(l.unitPrice) : "", { ...b, al: "r" });
    // 単価が空なら金額も空(0と出さない)
    c(`R${r}`, l && !isNote && l.unitPrice !== "" && l.unitPrice != null ? xlNum((Number(l.qty) || 0) * (Number(l.unitPrice) || 0)) : "", { ...b, al: "r" });
    c(`S${r}`, l ? escapeHtml(poDueText(l.due)) : "", { ...b, al: "r" });
  });
  c(`Q${E}`, "total", { al: "r", u: true });
  c(`R${E}`, poTotal(po) ? `¥${yen(poTotal(po))}` : "", { al: "r", u: true });
  c(`S${E}`, "（税抜）", { al: "l", u: true });

  // 納入先・備考欄
  const dest = po.deliverTo || OWN_DESTINATIONS[0];
  c(`A${B}:B${B}`, "納入先", { al: "c", fill: true, bd: "lt" });
  c(`C${B}:J${B}`, "", { bd: "t" });
  c(`A${B + 1}:A${B + 3}`, "", { bd: "lb" });
  if (dest.key === "free") {
    // 自由に記述した納入先(2026-12-13)：書いたとおりに出す。材料注文書は送状記載事項の行まで使う
    c(`B${B + 1}:J${B + (material ? 3 : 2)}`, escapeHtml(dest.free || "").replace(/\n/g, "<br>"),
      { va: "t", wrap: true, ...(material ? { bd: "b" } : {}) });
  } else {
    c(`B${B + 1}`, "[宛先]", { al: "c" });
    c(`C${B + 1}:G${B + 1}`, escapeHtml(dest.name || ""));
    c(`H${B + 1}`, "[TEL]", { al: "c" });
    c(`I${B + 1}:J${B + 1}`, escapeHtml(dest.tel || ""));
    c(`B${B + 2}`, "[住所]", { al: "c" });
    c(`C${B + 2}:J${B + 2}`, escapeHtml(dest.address || ""));
  }
  // 送状記載事項は注文書だけ(材料注文書では使わない。2026-11-10)
  if (!(material && dest.key === "free")) {
    c(`B${B + 3}:J${B + 3}`, material ? "" : `※送状記載事項：${escapeHtml(po.shipNote || "無")}`, { bd: "b" });
  }
  c(`K${B}`, "備考欄", { al: "c", fill: true, bd: "lt" });
  c(`L${B}:S${B}`, "", { bd: "tr" });
  c(`K${B + 1}:S${B + 3}`, escapeHtml(po.remarks || "").replace(/\n/g, "<br>"), { va: "t", bd: "lrb", wrap: true });

  // ロゴと印欄は、Excelの図の位置(セルの上に置いてある)
  const top = (row, d) => [31.2, ...(material ? [31.2] : []), 24.6, 24.6, 24.6, 24.6, 24.6].slice(0, row - T).reduce((t, h) => t + h, 0) + d;
  const sealRow = 28 + o;
  const overlays = [
    material
      ? { x: 545.5, y: top(25, 14.5), w: 185.2, h: 37.4, html: LOGO_HTML }
      : { x: 542.8, y: 8.9, w: 184.3, h: 37.7, html: LOGO_HTML },
    { x: material ? 791.5 : 788.1, y: top(sealRow, material ? 9 : 3), w: 45.75, h: 40.6,
      html: `<div class="xl-seal">${sealImage ? `<img src="${sealImage}" alt="印">` : ""}</div>` },
  ];
  const rows = [];
  for (let r = T; r <= B + 3; r++) {
    rows.push(r === T || (material && r === T + 1) ? 31.2 : r < H ? 24.6 : r === H ? 28.2 : r <= E ? 27 : 16.2);
  }
  return `<div class="xl-page" data-page-margin="${material ? "54pt 10mm 8mm 50.4pt" : "72pt 10mm 8mm 54pt"}">${xlSheetHtml({
    cls: material ? "xl-material" : "xl-po",
    cols: [19.8, 34.2, 48.6, 48.6, 48.6, 48.6, 48.6, 48.6, 48.6, 48.6, 48.6, 33, 18.6, 48.6, 33, 18.6, 65.4, 65.4, 65.4],
    rows, base: T, sx: 0.8695, sy: 0.795, sf: 0.852, cells, overlays,
  })}</div>`;
}

/* 納品書・請求書(A4縦)。Excelの「納品書」シートと同じ。品物1つにExcelの2行を使う。
   行はExcel(16)より7行多い23行にして、A4の下の余白を小さくする(2026-11-18)。請求書は下に備考を入れるので18行。
   opt: { title, metaLabels:[2つ], meta:[2つ], customerName, greeting:[2行], dateHead, lines, sumLabels:[3つ], rowsCount, extraTop(html), remarks } */
function xlSlipHtml(opt) {
  const mark = opt.addrMark || "";
  const N = opt.rowsCount;
  const lines = opt.lines.slice();
  while (lines.length < N) lines.push(null);
  const subtotal = opt.lines.reduce((t, l) => t + (Number(l.qty) || 0) * (Number(l.unitPrice) || 0), 0);
  const tax = Math.floor(subtotal * 0.1);
  const cells = [];
  const c = (ref, html, f) => cells.push([ref, html, f]);
  c("A1:E2", opt.title, { fs: 16, al: "c", u: true });
  c("L1", opt.metaLabels[0], { fs: 8, al: "r", u: true });
  c("M1", escapeHtml(opt.meta[0]), { fs: 8, al: "r", u: true });
  c("L2", opt.metaLabels[1], { fs: 8, al: "r", u: true });
  c("M2", escapeHtml(opt.meta[1]), { fs: 8, al: "r", u: true });
  c("A3:D3", escapeHtml(opt.customerName || ""), { fs: 12, al: "c", bd: "b" });
  c("E3", " 御中", { al: "c", bd: "b" });
  c("A5:I5", opt.greeting[0], { fs: 8 });
  c("A6:I6", opt.greeting[1] || "", { fs: 8 });
  if (opt.extraTop) c("A8:G10", opt.extraTop, { va: "b" });
  c("J7:M7", addrLine(mark, "head"), { fs: 8 });
  c("J8:M8", `　　${telLine("head")}`, { fs: 8, va: "t" });
  c("J9:M9", addrLine(mark, "factory"), { fs: 8 });
  c("J10:M10", `　　${telLine("factory")}`, { fs: 8, va: "t" });

  const th = { al: "c", bd: "lrtb", fill: true };
  c("A12", "№", th); c("B12", opt.dateHead, th); c("C12:G12", "名称", th); c("H12:I12", "数量", th);
  c("J12", "単価", th); c("K12", "金額", th); c("L12:M12", "備考欄", th);
  const b = { bd: "lrtb" };
  lines.forEach((l, i) => {
    const r = 13 + i * 2, r2 = r + 1;
    const v = (k) => (l ? escapeHtml(l[k] ?? "") : "");
    c(`A${r}:A${r2}`, l ? i + 1 : "", { ...b, fs: 8, al: "r" });
    c(`B${r}:B${r2}`, l ? escapeHtml(slashDate(l.date)) : "", { ...b, fs: 8, al: "c" });
    c(`C${r}:G${r2}`, v("name"), { ...b, al: "l" });
    c(`H${r}:H${r2}`, v("qty"), { ...b, al: "r" });
    c(`I${r}:I${r2}`, l ? escapeHtml(l.unit || "個") : "", { ...b, al: "c" });
    c(`J${r}:J${r2}`, l ? xlNum(l.unitPrice) : "", { ...b, fs: 9, al: "r" });
    c(`K${r}:K${r2}`, l ? xlNum((Number(l.qty) || 0) * (Number(l.unitPrice) || 0)) : "", { ...b, fs: 9, al: "r" });
    c(`L${r}:M${r2}`, v("note"), { ...b, al: "l", va: "t", wrap: true });
  });
  const S = 13 + N * 2; // 合計の行
  const sumTh = { fs: 11, al: "c", bd: "lrtb", fill: true };
  const sumTd = { fs: 11, al: "r", bd: "lrtb" };
  c(`K${S}`, opt.sumLabels[0], sumTh); c(`L${S}:M${S}`, `¥${yen(subtotal)}`, sumTd);
  c(`K${S + 1}`, `${opt.sumLabels[1]} <span style="font-size:${Math.round(9 * 0.81 * 100) / 100}pt">(10％)</span>`, sumTh);
  c(`L${S + 1}:M${S + 1}`, `¥${yen(tax)}`, sumTd);
  c(`K${S + 2}`, opt.sumLabels[2], sumTh); c(`L${S + 2}:M${S + 2}`, `¥${yen(subtotal + tax)}`, sumTd);
  const rows = [16.2, 16.2, 24.6, 16.2, 16.2, 16.2, 16.2, 16.2, 16.2, 16.2, 16.2, 28.2];
  for (let i = 0; i < N * 2; i++) rows.push(13.2);
  rows.push(27, 27, 27);
  let L = S + 2; // 使った最後の行
  if (opt.remarks) {
    rows.push(16.2, 16.2, 32, 32);
    c(`A${L + 2}:C${L + 2}`, "備考", { al: "c", fill: true, bd: "lt" });
    c(`D${L + 2}:M${L + 2}`, "", { bd: "tr" });
    c(`A${L + 3}:M${L + 4}`, escapeHtml(opt.remarks).replace(/\n/g, "<br>"), { va: "t", bd: "lrb", wrap: true });
    L += 4;
  }
  // お振込先(中田様の請求書サンプル SM-26155 と同じ表：銀行名・支店名・科目・口座番号・口座名義。2026-12-03)
  if (opt.banks && opt.banks.length) {
    rows.push(12, 16.2, 14.4);
    c(`A${L + 2}:D${L + 2}`, "■　お振込先", { fs: 9, va: "b" });
    const bh = { fs: 8, al: "c", bd: "lrtb", fill: true };
    const bd = { fs: 8, al: "c", bd: "lrtb" };
    const H = L + 3;
    c(`A${H}:C${H}`, "銀行名", bh); c(`D${H}:E${H}`, "支店名", bh); c(`F${H}`, "科目", bh);
    c(`G${H}:I${H}`, "口座番号", bh); c(`J${H}:K${H}`, "口座名義", bh);
    opt.banks.forEach((b, i) => {
      const r = H + 1 + i;
      rows.push(14.4);
      c(`A${r}:C${r}`, escapeHtml(b.bank), bd); c(`D${r}:E${r}`, escapeHtml(b.branch), bd); c(`F${r}`, escapeHtml(b.kind), bd);
      c(`G${r}:I${r}`, escapeHtml(b.number), bd); c(`J${r}:K${r}`, escapeHtml(b.holder), bd);
    });
  }
  return `<div class="xl-page" data-page-margin="54pt 10mm 8mm 50.4pt">${xlSheetHtml({
    cls: "xl-slip",
    cols: [17.4, 52.8, 48, 48, 48, 48, 48, 29.4, 16.8, 56.4, 73.8, 48, 60],
    rows, base: 1, sx: 0.828, sy: 0.764, sf: 0.81, cells,
    overlays: [{ x: 369.9, y: 66.75, w: 155.7, h: 31.3, html: LOGO_HTML }],
  })}</div>`;
}

// 納品書。dn: { customerName, issueDate, slipNo, addrMark, lines:[{date,name,qty,unit,unitPrice,note}] }
function deliveryNoteHtml(dn) {
  return xlSlipHtml({
    title: "納　品　書", metaLabels: ["発行日", "伝票№"], meta: [slashDate(dn.issueDate), dn.slipNo || ""],
    customerName: dn.customerName, addrMark: dn.addrMark,
    greeting: ["この度はお買い上げ頂き誠にありがとうございます。下記の通り納品致しました。", "これからもよろしくお願い申し上げます。"],
    dateHead: "日付", lines: dn.lines, sumLabels: ["合計", "消費税", "総合計"], rowsCount: 23,
  });
}

/* ---------- 請求書(A4縦)(2026-12-04 中田様の請求書サンプル SM-26155 茅原ベルト に合わせて作り直し) ----------
   1枚目：PAGE・No.・和暦の日付／請求書／登録番号／宛名／ロゴ・角印・住所(本社)／あいさつ
          薄い青の表(前回ご請求額・ご入金額・繰越金額・今回お買上金額・今回ご請求額)
          明細(月日・商品名・数量・位・単価・金額。品番を見出しの行にして、その下に品物)・小計・消費税・合計
          お振込先・担当者印
   2枚目から：拠点ごとに【横浜支店】のページ。拠点の順は客先の設定の順(1つのPDFにまとめる)。
   金額の位置などはサンプルのPDFから mm で写した。
   inv: { customerName, issueDate, invoiceNo, companySeal, staffSeal, prevBilled, paid, remarks, banks,
          pages:[{ site, lines:[{ date, name, qty, unit, unitPrice, note(品番) }] }] } */
const INVOICE_REG_NO = "T9210001015050"; // 適格請求書発行事業者の登録番号(サンプルの請求書より。公表されている番号)

// "2026-10-31" → 「令和8年10月31日」
function warekiDate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
  if (!m) return "";
  const y = Number(m[1]) - 2018;
  return `令和${y === 1 ? "元" : y}年${Number(m[2])}月${Number(m[3])}日`;
}

// "2026-10-09" → 「10月9日」
function monthDayText(text) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(text || "");
  return m ? `${Number(m[1])}月${Number(m[2])}日` : "";
}

const INV_FIRST_ROWS = 19;  // 1枚目の明細の行数(サンプルと同じ)
const INV_NEXT_ROWS = 36;   // 2枚目からの行数
const invAmount = (l) => (Number(l.qty) || 0) * (Number(l.unitPrice) || 0);
const invTax = (n) => Math.floor(n * 0.1);

// 拠点1つの明細を、品番の見出し行＋品物の行にする
function invoiceRowsOf(lines) {
  const rows = [];
  let code = null;
  lines.forEach((l) => {
    const c = String(l.note || "").trim();
    if (c && c !== code) rows.push({ head: c });
    code = c;
    rows.push({ line: l });
  });
  return rows;
}

// 拠点ごとに行をページに分ける。1枚目は行数が少ない。見出し行がページの最後に来ないようにする
function invoicePages(pages) {
  const out = [];
  pages.forEach((pg) => {
    const rows = invoiceRowsOf(pg.lines);
    const subtotal = pg.lines.reduce((t, l) => t + invAmount(l), 0);
    let i = 0;
    do {
      const cap = out.length === 0 ? INV_FIRST_ROWS : INV_NEXT_ROWS;
      let n = Math.min(cap, rows.length - i);
      if (i + n < rows.length && n > 1 && rows[i + n - 1].head) n--;
      out.push({ site: pg.site, rows: rows.slice(i, i + n), cap, last: false, subtotal });
      i += n;
    } while (i < rows.length);
    out[out.length - 1].last = true;
  });
  return out;
}

function invoiceHtml(inv) {
  const groups = (inv.pages || []).filter((p) => p.lines && p.lines.length);
  const pages = invoicePages(groups.length ? groups : [{ site: "", lines: [] }]);
  const siteTotals = groups.map((g) => { const s = g.lines.reduce((t, l) => t + invAmount(l), 0); return s + invTax(s); });
  const purchase = siteTotals.reduce((t, n) => t + n, 0);           // 今回お買上金額(税込)
  const prev = Number(inv.prevBilled) || 0;
  const paid = Number(inv.paid) || 0;
  const carry = prev - paid;                                         // 繰越金額
  const billed = carry + purchase;                                   // 今回ご請求額
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const no = (i) => [inv.invoiceNo || "", pages.length > 1 && inv.invoiceNo ? letters[i] || String(i + 1) : ""].filter(Boolean).join(" ");
  const date = warekiDate(inv.issueDate);
  const num = (n) => (n === "" || n === null || n === undefined || isNaN(n) ? "" : Number(n).toLocaleString("ja-JP"));
  const siteLabel = (site) => (siteLabelForDoc(site) ? `【${escapeHtml(site)}】` : "");

  const tableHtml = (pg, top) => {
    const rows = pg.rows.slice();
    while (rows.length < pg.cap) rows.push(null);
    const body = rows.map((r) => {
      if (!r) return `<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>`;
      if (r.head) return `<tr><td></td><td class="inv-head-code">${escapeHtml(r.head)}</td><td></td><td></td><td></td><td></td></tr>`;
      const l = r.line;
      const priced = l.unitPrice !== "" && l.unitPrice !== null && l.unitPrice !== undefined;
      return `<tr><td class="c">${escapeHtml(monthDayText(l.date))}</td><td>${escapeHtml(l.name || "")}</td>
        <td class="c">${escapeHtml(l.qty ?? "")}</td><td class="c">${escapeHtml(l.unit || "")}</td>
        <td class="r">${priced ? num(l.unitPrice) : ""}</td><td class="r">${priced ? num(invAmount(l)) : ""}</td></tr>`;
    }).join("");
    const sums = pg.last ? `
      <table class="inv-sum"><tbody>
        <tr><td>小　　　計</td><td class="r">${num(pg.subtotal)}</td></tr>
        <tr><td>消 費 税 <small>(10%)</small></td><td class="r">${num(invTax(pg.subtotal))}</td></tr>
        <tr><td>合　　　計</td><td class="r">${num(pg.subtotal + invTax(pg.subtotal))}</td></tr>
      </tbody></table>` : `<div class="inv-cont">次頁へつづく</div>`;
    return `<div class="inv-detail" style="top:${top}mm">
      <table class="inv-lines">
        <colgroup><col style="width:18.5mm"><col style="width:83.1mm"><col style="width:13.8mm"><col style="width:9.2mm"><col style="width:27.7mm"><col style="width:32.3mm"></colgroup>
        <thead><tr><th>月日</th><th>商品名</th><th>数量</th><th>位</th><th>単価</th><th>金額</th></tr></thead>
        <tbody>${body}</tbody>
      </table>${sums}</div>`;
  };

  const pageNo = (i) => `<div class="inv-pageno">
      <div><span class="inv-page-label">PAGE</span><span class="inv-no">No.　${escapeHtml(no(i))}</span></div>
      <div><span class="inv-page-label">(${i + 1}/${pages.length})</span><span class="inv-date">${escapeHtml(date)}</span></div>
    </div>`;

  return pages.map((pg, i) => {
    if (i > 0) {
      return `<div class="inv-page" data-page-margin="0">
        ${pageNo(i)}
        <div class="inv-site">${siteLabel(pg.site)}</div>
        ${tableHtml(pg, 42.2)}
      </div>`;
    }
    const banks = (inv.banks || []).length ? `
      <div class="inv-banks-title">■　お振込先</div>
      <table class="inv-bank-table"><colgroup><col style="width:27.7mm"><col style="width:27.7mm"><col style="width:11.5mm"><col style="width:30mm"><col style="width:36.9mm"></colgroup>
        <thead><tr><th>銀行名</th><th>支店名</th><th>科目</th><th>口座番号</th><th>口座名義</th></tr></thead>
        <tbody>${inv.banks.map((b) => `<tr><td>${escapeHtml(b.bank)}</td><td>${escapeHtml(b.branch)}</td><td>${escapeHtml(b.kind)}</td><td>${escapeHtml(b.number)}</td><td>${escapeHtml(b.holder)}</td></tr>`).join("")}</tbody>
      </table>` : "";
    return `<div class="inv-page" data-page-margin="0">
      ${pageNo(0)}
      <div class="inv-title">請　求　書</div>
      <div class="inv-reg">▪ 登録番号　${INVOICE_REG_NO}</div>
      <div class="inv-to"><span>${escapeHtml(inv.customerName || "")}</span><span>御中</span></div>
      <div class="inv-site inv-site-first">${siteLabel(pg.site)}</div>
      <div class="inv-logo">${LOGO_HTML}</div>
      ${inv.companySeal ? `<img class="inv-company-seal" src="${inv.companySeal}" alt="角印">` : ""}
      <div class="inv-addr">${COMPANY.head.zip}<br>${COMPANY.head.address}<br>TEL ${COMPANY.head.tel}<br>FAX ${COMPANY.head.fax}</div>
      <div class="inv-greet">毎度ありがとうございます。<br>下記のとおりご請求申し上げます。</div>
      <table class="inv-summary"><colgroup><col style="width:32.3mm"><col style="width:32.3mm"><col style="width:36.9mm"><col style="width:41.5mm"><col style="width:41.5mm"></colgroup>
        <thead><tr><th>前回ご請求額</th><th>ご入金額</th><th>繰越金額</th><th>今回お買上金額</th><th>今回ご請求額</th></tr></thead>
        <tbody><tr><td>${num(prev)}</td><td>${num(paid)}</td><td>${num(carry)}</td><td>${num(purchase)}</td><td>${num(billed)}</td></tr></tbody>
      </table>
      ${tableHtml(pg, 108)}
      <div class="inv-bottom">${banks}</div>
      <div class="inv-staff-seal">${inv.staffSeal ? `<img src="${inv.staffSeal}" alt="担当者印">` : ""}</div>
      ${inv.remarks ? `<div class="inv-remarks">${escapeHtml(inv.remarks).replace(/\n/g, "<br>")}</div>` : ""}
    </div>`;
  }).join("");
}

/* ---------- 印刷 ----------
   画面に「印刷用の書類」を重ねて表示し、ブラウザの印刷を呼ぶ。
   印刷の画面で「送信先：PDFに保存」を選べばPDFになる。 */
const NO_BROWSER_HEADER = ["top-left", "top-center", "top-right", "bottom-left", "bottom-center", "bottom-right"].map((b) => `@${b} { content: ""; }`).join(" ");

function printDocument(html, orientation) {
  let area = document.getElementById("printArea");
  if (!area) {
    area = document.createElement("div");
    area.id = "printArea";
    document.body.appendChild(area);
  }
  let pageStyle = document.getElementById("printPageStyle");
  if (!pageStyle) {
    pageStyle = document.createElement("style");
    pageStyle.id = "printPageStyle";
    document.head.appendChild(pageStyle);
  }
  area.innerHTML = html;
  // 余白はExcelの印刷の余白に合わせる(書類の data-page-margin)
  const page = area.querySelector("[data-page-margin]");
  const margin = page ? page.dataset.pageMargin : "8mm";
  // 余白の枠(@top-left など)を空で指定すると、ブラウザが付ける印刷日時・ページ名・URL・ページ番号が出なくなる(2026-12-10 中田様要望)
  pageStyle.textContent = `@page { size: A4 ${orientation === "portrait" ? "portrait" : "landscape"}; margin: ${margin}; ${NO_BROWSER_HEADER} }`;
  document.body.classList.add("printing");
  const done = () => {
    document.body.classList.remove("printing");
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  // ロゴ画像の読み込みを待ってから印刷する
  const imgs = Array.from(area.querySelectorAll("img"));
  Promise.all(imgs.map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; })))
    .then(() => window.print());
}
