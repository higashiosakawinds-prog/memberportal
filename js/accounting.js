/**
 * accounting.js — 会計（v2.00）の共通モジュール
 *
 *   出納画面（ledger.html）と、他のページ（活動登録・楽譜・備品など）からの申請で共通に使う。
 *   読み込み順: supabase.js → config.js → common.js → accounting.js
 *   スタイル:   css/accounting.css
 *
 *   ■ 他のページから申請する（活動登録・楽譜管理。設計書 §19）
 *     画面ごとの違いだけを「申請元アダプター」に渡す（処理はページにコピーしない）:
 *     const acct = Accounting.bindSource({
 *       sourceType: 'activity', allIds: () => list.map(a => a.id),
 *       describe: (a) => ({ sourceLabel: '11/12 練習 ○○会館', title: '会計申請',
 *         defaults: { type: 'expense', category: '会場費', vendor: '○○会館' },   // 日付は今日（申請日）
 *         autoEventId: Accounting.eventForActivity(a.id), autoEventReason: '…' }),
 *       isEditing: (id) => editingId === id, onChanged: () => renderTable(),
 *     });
 *     await acct.load();                 // 申請状況を読む（ids を渡すとその行だけ）
 *     一覧:     acct.markHtml(id)        // 申請がある行だけ小さな印。acct.bindMarks(tbody, id => openEdit(id, true))
 *     編集画面: acct.renderSection(item, open)   // item=null で欄を隠す（新規）
 *     新規保存: acct.afterCreate(item, { heading, title, detail, note })   // 続けて会計申請を行う／終了する
 *     削除確認: acct.count(id)           // 承認待ち・承認済みの件数
 *
 *   ■ 権限について
 *     画面の出し分けは canDo('acct_manage') で行うが、実際の権限は DB（RLS・RPC）で判定している。
 *     エラー文は DB 側で日本語にしてあるので、そのまま表示する。
 */
const Accounting = (() => {
  'use strict';

  // ── 表示用の定義 ──
  const STATUS = {
    pending:   { label: '承認待ち', cls: 'badge-warning' },
    approved:  { label: '承認済み', cls: 'badge-success' },
    rejected:  { label: '却下',     cls: 'badge-danger'  },
    withdrawn: { label: '取り下げ', cls: 'badge-navy'    },
    void:      { label: '取消',     cls: 'badge-danger'  },
  };
  const REIMB = {
    unsettled: { label: '未精算',   cls: 'badge-warning' },
    settled:   { label: '精算済み', cls: 'badge-success' },
  };
  const TYPE_LABEL = { income: '収入', expense: '支出', transfer: '振替' };
  const SOURCE_LABEL = {
    manual: '出納画面', activity: '活動', score: '楽譜', instrument: '備品',
    dues: '団費', correction: '訂正', import: '移行',
  };
  // 団費: 団員×月の状態（DB の dues_status と同じ値）
  const DUES_STATUS = {
    paid:       { label: '支払済',   cls: 'dues-st--paid' },
    partial:    { label: '差額あり', cls: 'dues-st--partial' },   // 後から団費が上がった月など（一部払いは 2026-11-24 に廃止）
    reported:   { label: '確認待ち', cls: 'dues-st--reported' },
    unpaid:     { label: '未払い',   cls: 'dues-st--unpaid' },
    due:        { label: '今月分',   cls: 'dues-st--due' },
    upcoming:   { label: 'これから', cls: 'dues-st--upcoming' },
    rest:       { label: '休団',     cls: 'dues-st--rest' },
    exempt:     { label: '免除',     cls: 'dues-st--rest' },
    free:       { label: '0円',      cls: 'dues-st--rest' },
    not_member: { label: '在籍外',   cls: 'dues-st--none' },
  };
  const DUES_PAY_STATUS = {
    reported:  { label: '確認待ち', cls: 'badge-warning' },
    confirmed: { label: '確定',     cls: 'badge-success' },
    rejected:  { label: '差し戻し', cls: 'badge-danger'  },
    cancelled: { label: '取り消し', cls: 'badge-navy'    },
  };
  const PAY_METHOD = { cash: '現金', credit: 'クレジット', transfer: '振込' };
  // 団費の理由（DB の dues_status.fee_basis）
  const FEE_BASIS = {
    normal: '', rest: '休団中（区分の1/3）', special_half: '特例措置（半額）', special_payback: '特例の後払い（1.5倍）',
    override: '個別設定', exempt: '免除', none: '在籍外',
  };
  // 返金・キャッシュバック（DB の dues_refunds）
  const REFUND_KIND = { overpaid: '払いすぎの返金', carrier: '運搬係のキャッシュバック' };
  const REFUND_STATUS = {
    pending:   { label: '渡す前',   cls: 'badge-warning' },
    paid:      { label: '渡した',   cls: 'badge-success' },
    cancelled: { label: '取り消し', cls: 'badge-navy'    },
  };
  const MEMBER_CAT = (typeof CAT_LABELS !== 'undefined') ? CAT_LABELS : {};   // config.js の区分名を正とする
  const fmtMonthJa = (ym) => { const [y, m] = String(ym).split('-'); return `${y}年${Number(m)}月`; };
  const addMonth = (ym, n) => {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m - 1 + n, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  const CORRECTION_LABEL = {
    amount: '金額の訂正', cancel: '取り消し', reverse: '入れ直し（打ち消し）', replace: '入れ直し（新しい内容）',
  };
  const MAX_FILES_PER_ROW = 10;
  const MAX_PDF_BYTES = 5 * 1024 * 1024;
  const IMAGE_LONG_SIDE = 1600;

  let masters = null;
  let members = null;

  // ── 小さなヘルパー ──
  const esc = (v) => escHtml(v);
  // common.js の showToast は HTML として差し込むので、必ずエスケープしてから渡す
  // （DB のエラー文には利用者が入力した摘要が入ることがある）
  const toast = (message, type) => showToast(escHtml(message), type);
  const yen = (n) => {
    const v = Number(n || 0);
    return (v < 0 ? '−¥' : '¥') + Math.abs(v).toLocaleString('ja-JP');
  };
  const todayStr = () => {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 10);
  };
  const monthOf = (dateStr) => String(dateStr || '').slice(0, 7);
  const fiscalYearOf = (dateStr) => {
    const [y, m] = String(dateStr).split('-').map(Number);
    return m >= 4 ? y : y - 1;
  };
  const isManager = () => canDo('acct_manage');
  // 「会計管理者（GM・団長・副団長・会計委員）」の文言。役職は common.js の ROLE_PERMISSIONS から作る（直書きしない）
  const managerRolesText = () => {
    const roles = (typeof ROLE_PERMISSIONS !== 'undefined' && ROLE_PERMISSIONS.acct_manage) || [];
    const names = roles.map((r) => (typeof ROLE_DEFINITIONS !== 'undefined' && ROLE_DEFINITIONS.find((d) => d.value === r)?.label) || r);
    return names.length ? `会計管理者（${names.join('・')}）` : '会計管理者';
  };
  const me = () => getSessionUser()?.id ?? null;
  const errMsg = (e) => (e && (e.message || e.error_description)) || '通信に失敗しました。もう一度お試しください';
  const fmtDateTime = (ts) => {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const statusBadge = (status) => {
    const s = STATUS[status] ?? { label: status, cls: 'badge-navy' };
    return `<span class="badge ${s.cls}">${esc(s.label)}</span>`;
  };
  const reimbBadge = (reimb) => {
    const r = REIMB[reimb];
    return r ? `<span class="badge ${r.cls}">${esc(r.label)}</span>` : '';
  };

  function requireClient() {
    if (!_sb) throw new Error('サーバーに接続できません。再読み込みしてください');
    return _sb;
  }

  // ════════════════════════════════════════
  //  マスタ
  // ════════════════════════════════════════
  async function loadMasters(force = false) {
    if (masters && !force) return masters;
    const sb = requireClient();
    const [c, a, e, m] = await Promise.all([
      sb.from('acct_categories').select('id,name,type,receipt_required,sort_order,is_active').order('sort_order'),
      sb.from('acct_accounts').select('id,name,kind,sort_order,is_active').order('sort_order'),
      // 予算列は会計管理者以外に権限が無いので、列名を明示する（select=* は不可）
      sb.from('acct_events').select('id,name,start_date,end_date,activity_id,is_active')
        .order('start_date', { ascending: false, nullsFirst: false }),
      sb.rpc('acct_closed_months'),
    ]);
    const err = c.error || a.error || e.error || m.error;
    if (err) throw err;
    masters = {
      categories: c.data ?? [],
      accounts:   a.data ?? [],
      events:     e.data ?? [],
      closedMonths: new Set((m.data ?? []).map((x) => (typeof x === 'string' ? x : Object.values(x)[0]))),
    };
    return masters;
  }

  // 立替者の選択肢（会計管理者が代理で申請するとき）
  async function loadMembers() {
    if (members) return members;
    const { data, error } = await requireClient().from('profiles')
      .select('id,last_name,first_name,last_kana,first_kana').order('last_kana').order('first_kana');
    if (error) throw error;
    members = (data ?? []).map((p) => ({ id: p.id, name: `${p.last_name} ${p.first_name}` }));
    return members;
  }

  const categoryById = (id) => masters?.categories.find((c) => c.id === id);
  const usableAccounts = () => (masters?.accounts ?? []).filter((a) => a.is_active && a.kind !== 'legacy');
  const isClosedMonth = (dateStr) => masters?.closedMonths.has(monthOf(dateStr));

  // ════════════════════════════════════════
  //  写真（端末側で縮小 → 非公開バケットへ → 記録）
  // ════════════════════════════════════════
  async function prepareFile(file) {
    if (file.type === 'application/pdf') {
      if (file.size > MAX_PDF_BYTES) throw new Error(`${file.name}: PDF は 5MB までです`);
      return { blob: file, ext: 'pdf', type: 'application/pdf' };
    }
    if (!file.type.startsWith('image/')) throw new Error(`${file.name}: 画像か PDF を選んでください`);
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error(`${file.name}: この画像は読み込めません（iPhone の HEIC 形式の場合は「設定 → カメラ → フォーマット → 互換性優先」にしてください）`));
        i.src = url;
      });
      const scale = Math.min(1, IMAGE_LONG_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';                 // 透過 PNG の背景を白に
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      // canvas で書き出し直すので、位置情報などの EXIF は残らない
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      if (!blob) throw new Error(`${file.name}: 画像を変換できませんでした`);
      return { blob, ext: 'jpg', type: 'image/jpeg', width: w, height: h };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function uploadReceipt(entryId, file) {
    const sb = requireClient();
    const p = await prepareFile(file);
    const path = `${entryId}/${crypto.randomUUID()}.${p.ext}`;
    // UPDATE のポリシーが無いので upsert は使わない
    const up = await sb.storage.from('receipts').upload(path, p.blob, { contentType: p.type, upsert: false });
    if (up.error) throw up.error;
    const reg = await sb.rpc('acct_register_attachment', {
      p_entry_id: entryId, p_path: path, p_width: p.width ?? null, p_height: p.height ?? null,
    });
    if (reg.error) throw reg.error;
    return path;
  }

  async function listAttachments(entryIds) {
    if (!entryIds.length) return [];
    const { data, error } = await requireClient().from('acct_attachments')
      .select('id,entry_id,storage_path,mime_type,uploaded_by,uploaded_at')
      .in('entry_id', entryIds).is('removed_at', null).order('uploaded_at');
    if (error) throw error;
    return data ?? [];
  }

  async function signedUrl(path) {
    const { data, error } = await requireClient().storage.from('receipts').createSignedUrl(path, 60);
    if (error) throw error;
    return data.signedUrl;
  }

  // 写真を見るモーダル（なければ作る）
  async function openPhotos(entry, { onChanged } = {}) {
    let overlay = document.getElementById('acct-photo-modal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.id = 'acct-photo-modal';
      overlay.innerHTML = `
        <div class="modal acct-photo-modal">
          <div class="modal__header">
            <h2 class="modal__title">レシート・領収書</h2>
            <button class="modal__close" type="button" data-close>&times;</button>
          </div>
          <div class="modal__body"><div class="acct-photo-list"></div></div>
        </div>`;
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target.closest('[data-close]')) overlay.classList.remove('open');
      });
      document.body.appendChild(overlay);
    }
    const list = overlay.querySelector('.acct-photo-list');
    overlay.querySelector('.modal__title').textContent = `レシート・領収書 — ${entry.description ?? ''}`;
    list.innerHTML = '<div class="loading-spinner" style="margin:24px auto;"></div>';
    overlay.classList.add('open');
    try {
      const atts = await listAttachments([entry.id]);
      if (!atts.length) {
        list.innerHTML = `<p class="text-muted">写真はありません。${entry.receipt_missing_reason
          ? `<br>領収書が無い理由: ${esc(entry.receipt_missing_reason)}` : ''}</p>`;
        return;
      }
      const urls = await Promise.all(atts.map((a) => signedUrl(a.storage_path)));
      const canRemove = (a) => entry.status === 'pending' && (a.uploaded_by === me() || isManager());
      list.innerHTML = atts.map((a, i) => `
        <figure class="acct-photo">
          ${a.mime_type === 'application/pdf'
            ? `<a class="btn btn-outline" href="${esc(urls[i])}" target="_blank" rel="noopener">PDF を開く</a>`
            : `<a href="${esc(urls[i])}" target="_blank" rel="noopener"><img src="${esc(urls[i])}" alt="レシート ${i + 1}"></a>`}
          <figcaption>${esc(fmtDateTime(a.uploaded_at))}
            ${canRemove(a) ? `<button type="button" class="btn btn-sm btn-outline" data-remove="${esc(a.id)}">取り除く</button>` : ''}
          </figcaption>
        </figure>`).join('');
      list.querySelectorAll('[data-remove]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!confirm('この写真を取り除きますか？（記録は残ります）')) return;
        const { error } = await requireClient().rpc('acct_remove_attachment', { p_id: btn.dataset.remove });
        if (error) { toast(errMsg(error), 'error'); return; }
        toast('写真を取り除きました', 'success');
        onChanged?.();
        openPhotos(entry, { onChanged });
      }));
    } catch (e) {
      list.innerHTML = `<p class="form-error">${esc(errMsg(e))}</p>`;
    }
  }

  // ════════════════════════════════════════
  //  申請1行分の入力欄
  //    opts: { defaults, allowTransfer, allowPayer, members, removable, onChange, onRemove, index }
  //    戻り値: { el, getData(), getFiles(), setData(d), validate(), clearFiles() }
  // ════════════════════════════════════════
  function createRowEditor(opts = {}) {
    const m = masters;
    if (!m) throw new Error('loadMasters() を先に呼んでください');
    const d = { entry_date: todayStr(), type: 'expense', funding: 'account', ...opts.defaults };
    let files = [];

    const el = document.createElement('div');
    el.className = 'acct-row';
    const uid = `r${Math.random().toString(36).slice(2, 9)}`;
    const eventOptions = m.events.filter((e) => e.is_active)
      .map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('');
    const accountOptions = usableAccounts().map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
    const memberOptions = (opts.members ?? []).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');

    el.innerHTML = `
      <div class="acct-row__head">
        <span class="acct-row__no"></span>
        ${opts.removable ? '<button type="button" class="acct-row__remove" data-act="remove" title="この行を削除">&times;</button>' : ''}
      </div>
      <div class="acct-row__grid">
        <label class="acct-f acct-f--date"><span>日付 <b class="required">*</b></span>
          <input type="date" class="form-control" data-f="entry_date"></label>
        <label class="acct-f acct-f--type"><span>収支 <b class="required">*</b></span>
          <select class="form-control" data-f="type">
            <option value="expense">支出</option><option value="income">収入</option>
            ${opts.allowTransfer ? '<option value="transfer">振替（口座間の移動）</option>' : ''}
          </select></label>
        <label class="acct-f acct-f--cat" data-show="cat"><span>カテゴリ <b class="required">*</b></span>
          <select class="form-control" data-f="category_id"></select></label>
        <label class="acct-f acct-f--amount"><span>金額（円） <b class="required">*</b></span>
          <input type="number" inputmode="numeric" min="1" step="1" class="form-control" data-f="amount" placeholder="0"></label>
        <label class="acct-f acct-f--desc"><span>摘要 <b class="required">*</b></span>
          <input type="text" maxlength="200" class="form-control" data-f="description" placeholder="例：定期演奏会の楽譜購入"></label>
        <label class="acct-f acct-f--vendor" data-show="vendor"><span>購入先・支払先</span>
          <input type="text" maxlength="100" class="form-control" data-f="vendor" placeholder="例：ヤマハミュージック"></label>
        <label class="acct-f acct-f--funding" data-show="funding"><span>お金の出どころ <b class="required">*</b></span>
          <select class="form-control" data-f="funding">
            <option value="account">団のお金（現金・口座）</option>
            <option value="advance">${opts.allowPayer ? '団員が立て替えた' : '自分が立て替えた'}</option>
          </select></label>
        <label class="acct-f" data-show="account"><span data-label="account">口座</span>
          <select class="form-control" data-f="account_id">
            <option value="">${opts.allowTransfer ? '選んでください' : 'わからない（会計が選びます）'}</option>${accountOptions}
          </select></label>
        <label class="acct-f" data-show="to_account"><span>入金先 <b class="required">*</b></span>
          <select class="form-control" data-f="to_account_id"><option value="">選んでください</option>${accountOptions}</select></label>
        <label class="acct-f" data-show="payer"><span>立て替えた人 <b class="required">*</b></span>
          <select class="form-control" data-f="payer_id"><option value="">自分</option>${memberOptions}</select></label>
        <label class="acct-f" data-show="event"><span>イベント</span>
          <select class="form-control" data-f="event_id"><option value="">なし</option>${eventOptions}</select></label>
      </div>
      <div class="acct-row__photos" data-show="photos">
        <div class="acct-row__photo-btns">
          <label class="btn btn-sm btn-outline">📷 撮影
            <input type="file" accept="image/*" capture="environment" hidden data-act="camera"></label>
          <label class="btn btn-sm btn-outline">🖼 写真・PDF を選ぶ
            <input type="file" accept="image/*,application/pdf" multiple hidden data-act="pick"></label>
          <span class="acct-row__photo-count"></span>
        </div>
        <div class="acct-row__thumbs"></div>
        <label class="acct-f acct-f--reason" data-show="reason"><span>領収書が無い理由 <b class="required">*</b></span>
          <input type="text" maxlength="200" class="form-control" data-f="receipt_missing_reason"
            placeholder="例：自動販売機で領収書が出なかった／後日提出"></label>
      </div>
      <p class="acct-row__warn form-error" hidden></p>`;

    const $ = (sel) => el.querySelector(sel);
    const f = (name) => el.querySelector(`[data-f="${name}"]`);
    const show = (key, on) => el.querySelectorAll(`[data-show="${key}"]`).forEach((x) => { x.hidden = !on; });

    function fillCategories() {
      const type = f('type').value;
      const cur = f('category_id').value;
      const list = m.categories.filter((c) => c.is_active && (c.type === 'both' || c.type === type));
      f('category_id').innerHTML = '<option value="">選んでください</option>'
        + list.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      if (list.some((c) => c.id === cur)) f('category_id').value = cur;
    }

    function needsReason() {
      if (f('type').value !== 'expense') return false;
      const c = categoryById(f('category_id').value);
      return !!c?.receipt_required && files.length === 0;
    }

    function refresh() {
      const type = f('type').value;
      const transfer = type === 'transfer';
      if (transfer) f('funding').value = 'account';
      if (type !== 'expense' && f('funding').value === 'advance') f('funding').value = 'account';
      const advance = f('funding').value === 'advance';
      show('cat', !transfer);
      show('vendor', !transfer);
      show('funding', type === 'expense');
      show('account', !advance);
      show('to_account', transfer);
      show('payer', advance && !!opts.allowPayer);
      show('event', !transfer);
      show('photos', !transfer);
      show('reason', needsReason());
      el.querySelector('[data-label="account"]').innerHTML = transfer ? '出金元 <b class="required">*</b>' : '口座';
      const warn = $('.acct-row__warn');
      const closed = f('entry_date').value && isClosedMonth(f('entry_date').value);
      warn.hidden = !closed;
      warn.textContent = closed ? `${monthOf(f('entry_date').value)} は締め済みのため、この日付では申請できません` : '';
      $('.acct-row__photo-count').textContent = files.length ? `${files.length}枚` : '';
      opts.onChange?.();
    }

    function renderThumbs() {
      const box = $('.acct-row__thumbs');
      box.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
      box.innerHTML = '';
      files.forEach((file, i) => {
        const item = document.createElement('div');
        item.className = 'acct-thumb';
        if (file.type === 'application/pdf') {
          item.innerHTML = '<span class="acct-thumb__pdf">PDF</span>';
        } else {
          const img = document.createElement('img');
          img.src = URL.createObjectURL(file);
          img.alt = file.name;
          item.appendChild(img);
        }
        const rm = document.createElement('button');
        rm.type = 'button'; rm.className = 'acct-thumb__rm'; rm.innerHTML = '&times;'; rm.title = '外す';
        rm.addEventListener('click', () => { files.splice(i, 1); renderThumbs(); refresh(); });
        item.appendChild(rm);
        box.appendChild(item);
      });
    }

    function addFiles(list) {
      for (const file of list) {
        if (files.length >= MAX_FILES_PER_ROW) { toast(`写真は1件につき${MAX_FILES_PER_ROW}枚までです`, 'error'); break; }
        if (!(file.type.startsWith('image/') || file.type === 'application/pdf')) {
          toast(`${file.name}: 画像か PDF を選んでください`, 'error'); continue;
        }
        files.push(file);
      }
      renderThumbs(); refresh();
    }

    function setData(v) {
      f('entry_date').value = v.entry_date ?? todayStr();
      f('type').value = v.type ?? 'expense';
      fillCategories();
      let catId = v.category_id ?? '';
      if (!catId && v.category) catId = m.categories.find((c) => c.name === v.category)?.id ?? '';
      f('category_id').value = catId;
      f('amount').value = v.amount ?? '';
      f('description').value = v.description ?? '';
      f('vendor').value = v.vendor ?? '';
      f('funding').value = v.funding ?? 'account';
      f('account_id').value = v.account_id ?? '';
      f('to_account_id').value = v.to_account_id ?? '';
      f('payer_id').value = (v.payer_id && v.payer_id !== me()) ? v.payer_id : '';
      f('event_id').value = v.event_id ?? '';
      f('receipt_missing_reason').value = v.receipt_missing_reason ?? '';
      refresh();
    }

    function getData() {
      const type = f('type').value;
      const out = {
        entry_date: f('entry_date').value,
        type,
        amount: Number(f('amount').value),
        description: f('description').value.trim(),
      };
      if (type !== 'transfer') {
        out.category_id = f('category_id').value || null;
        out.vendor = f('vendor').value.trim() || null;
        out.event_id = f('event_id').value || null;
      }
      out.funding = type === 'expense' ? f('funding').value : 'account';
      if (out.funding === 'advance') {
        if (opts.allowPayer && f('payer_id').value) out.payer_id = f('payer_id').value;
      } else {
        out.account_id = f('account_id').value || null;
      }
      if (type === 'transfer') out.to_account_id = f('to_account_id').value || null;
      if (needsReason()) out.receipt_missing_reason = f('receipt_missing_reason').value.trim() || null;
      return out;
    }

    // 画面側の検査（DB 側でも同じ検査をしている）
    function validate() {
      const v = getData();
      if (!v.entry_date) return '日付を入力してください';
      if (isClosedMonth(v.entry_date)) return `${monthOf(v.entry_date)} は締め済みです`;
      if (!Number.isInteger(v.amount) || v.amount <= 0) return '金額を1円以上の整数で入力してください';
      if (v.amount > 100000000) return '金額が大きすぎます';
      if (!v.description) return '摘要を入力してください';
      if (v.type !== 'transfer' && !v.category_id) return 'カテゴリを選んでください';
      if (v.type === 'transfer' && (!v.account_id || !v.to_account_id)) return '振替は出金元と入金先を選んでください';
      if (v.type === 'transfer' && v.account_id === v.to_account_id) return '出金元と入金先が同じです';
      if (needsReason() && !v.receipt_missing_reason) return '領収書の写真を付けるか、無い理由を入力してください';
      return null;
    }

    el.addEventListener('change', (e) => {
      if (e.target.matches('[data-act="camera"],[data-act="pick"]')) {
        addFiles(Array.from(e.target.files ?? []));
        e.target.value = '';
        return;
      }
      if (e.target === f('type')) fillCategories();
      refresh();
    });
    el.addEventListener('input', (e) => { if (e.target.matches('[data-f]')) opts.onChange?.(); });
    el.querySelector('[data-act="remove"]')?.addEventListener('click', () => opts.onRemove?.());

    setData(d);
    return {
      el,
      getData, setData, validate,
      getFiles: () => files.slice(),
      clearFiles: () => { files = []; renderThumbs(); refresh(); },
      setNo: (n) => { $('.acct-row__no').textContent = n ? `${n}件目` : ''; },
    };
  }

  // ════════════════════════════════════════
  //  申請（1〜50件）＋写真のアップロード
  //    rows: [{ data, files }]
  //    戻り値: { ids, photoErrors: [{ index, file, message }] }
  // ════════════════════════════════════════
  async function submitRows(rows, { onProgress } = {}) {
    const sb = requireClient();
    const { data: ids, error } = await sb.rpc('acct_submit_entries', { p_entries: rows.map((r) => r.data) });
    if (error) throw error;
    const photoErrors = [];
    let done = 0;
    const total = rows.reduce((n, r) => n + (r.files?.length ?? 0), 0);
    for (let i = 0; i < rows.length; i++) {
      for (const file of rows[i].files ?? []) {
        try { await uploadReceipt(ids[i], file); }
        catch (e) { photoErrors.push({ index: i, file: file.name, message: errMsg(e) }); }
        onProgress?.(++done, total);
      }
    }
    return { ids, photoErrors };
  }

  // ════════════════════════════════════════
  //  他のページからの申請（モーダル）
  // ════════════════════════════════════════
  //   existing:    その申請元にすでにある申請（loadSourceRequests の1件分）。あれば二重申請の注意を出す（止めない）
  //   autoEventId: 自動で選んだイベント。「自動」の印を付け、手動で変えたら印を消す
  //   autoEventReason: 「自動」の印にマウスを載せたときの説明
  async function openRequest({ sourceType, sourceId, sourceLabel, defaults = {}, title, onSubmitted, existing, autoEventId, autoEventReason } = {}) {
    try { await loadMasters(); } catch (e) { toast(errMsg(e), 'error'); return; }
    let overlay = document.getElementById('acct-request-modal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.id = 'acct-request-modal';
      overlay.innerHTML = `
        <div class="modal acct-request-modal">
          <div class="modal__header">
            <h2 class="modal__title"></h2>
            <button class="modal__close" type="button" data-close>&times;</button>
          </div>
          <div class="modal__body">
            <p class="acct-request-source text-muted"></p>
            <div class="acct-request-warn" hidden></div>
            <div class="acct-request-row"></div>
            <p class="form-hint">申請は${esc(managerRolesText())}が承認すると出納帳に記録されます。</p>
          </div>
          <div class="modal__footer">
            <button class="btn btn-outline" type="button" data-close>キャンセル</button>
            <button class="btn btn-gold" type="button" data-submit>申請する</button>
          </div>
        </div>`;
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target.closest('[data-close]')) overlay.classList.remove('open');
      });
      document.body.appendChild(overlay);
    }
    overlay.querySelector('.modal__title').textContent = title ?? '費用を申請';
    overlay.querySelector('.acct-request-source').textContent =
      sourceLabel ? `申請元: ${SOURCE_LABEL[sourceType] ?? sourceType}「${sourceLabel}」` : '';
    // 二重申請の注意（ほかの方の申請は名前を出さない。Q2・Q11）
    const warn = overlay.querySelector('.acct-request-warn');
    const live = (existing ?? []).filter((r) => ['pending', 'approved'].includes(r.status));
    warn.hidden = !live.length;
    warn.innerHTML = live.length ? `<strong>${esc(SOURCE_NOUN[sourceType] ?? 'この申請元')}には申請が${live.length}件あります。</strong>
      <ul>${live.map((r) => `<li>${esc(r.category_name ?? '')} ${esc(yen(r.amount))}（${esc(STATUS[r.status]?.label ?? r.status)}・${r.is_mine ? 'あなたの申請' : 'ほかの方の申請'}）</li>`).join('')}</ul>
      同じ費用を二重に申請していないか確かめてください。別の費用なら、このまま申請できます。` : '';
    const holder = overlay.querySelector('.acct-request-row');
    holder.innerHTML = '';
    const editor = createRowEditor({ defaults: { description: sourceLabel ?? '', ...defaults, ...(autoEventId ? { event_id: autoEventId } : {}) } });
    holder.appendChild(editor.el);
    // イベントを自動で選んだときは「自動」の印。手動で変えたら消す
    const evSel = editor.el.querySelector('[data-f="event_id"]');
    if (autoEventId && evSel && evSel.value === autoEventId) {
      const mark = document.createElement('span');
      mark.className = 'acct-auto';
      mark.textContent = '自動';
      if (autoEventReason) mark.title = autoEventReason;
      evSel.previousElementSibling?.appendChild(mark);
      evSel.addEventListener('change', () => mark.remove(), { once: true });
    }
    // 他の画面からの申請では、日付が活動日などと紛れないよう「支払った日」と明記する（初期値は今日）
    if (sourceType && sourceType !== 'manual') {
      const dateLabel = editor.el.querySelector('[data-f="entry_date"]')?.previousElementSibling;
      if (dateLabel) dateLabel.innerHTML = '日付（支払った日） <b class="required">*</b>';
    }

    const oldBtn = overlay.querySelector('[data-submit]');
    const btn = oldBtn.cloneNode(true);           // 前回のリスナーを外す
    oldBtn.replaceWith(btn);
    btn.addEventListener('click', async () => {
      const msg = editor.validate();
      if (msg) { toast(msg, 'error'); return; }
      btn.disabled = true; btn.textContent = '送信中…';
      try {
        const data = { ...editor.getData(), source_type: sourceType ?? 'manual' };
        if (sourceType && sourceType !== 'manual') { data.source_id = String(sourceId); data.source_label = sourceLabel ?? null; }
        const res = await submitRows([{ data, files: editor.getFiles() }]);
        if (res.photoErrors.length) {
          toast(`申請しました。写真${res.photoErrors.length}枚を送れませんでした（出納画面の「自分の申請」から追加できます）`, 'warning');
        } else {
          toast('申請しました。承認されると出納帳に記録されます', 'success');
        }
        overlay.classList.remove('open');
        onSubmitted?.(res.ids);
      } catch (e) {
        toast(errMsg(e), 'error');
      } finally {
        btn.disabled = false; btn.textContent = '申請する';
      }
    });
    overlay.classList.add('open');
  }

  // 元データに紐付いた申請（バッジ・二重申請の警告用）
  async function getRequestsFor(sourceType, ids) {
    const list = (ids ?? []).filter(Boolean).map(String);
    if (!list.length) return {};
    const { data, error } = await requireClient().from('acct_entries')
      .select('id,source_id,status,amount,type').eq('source_type', sourceType).in('source_id', list);
    if (error) throw error;
    const map = {};
    for (const r of data ?? []) (map[r.source_id] ??= []).push(r);
    return map;
  }

  function requestBadgesHtml(requests, label = '費用') {
    const live = (requests ?? []).filter((r) => !['rejected', 'withdrawn', 'void'].includes(r.status));
    return live.map((r) => `<span class="badge ${STATUS[r.status]?.cls ?? 'badge-navy'}">${esc(label)} ${esc(yen(r.amount))}（${esc(STATUS[r.status]?.label ?? r.status)}）</span>`).join(' ');
  }

  // ════════════════════════════════════════
  //  団費: 現金の受け渡し（QR）
  //    QR の中身は "HSD1:<24文字の合言葉>"。合言葉は DB が作り、15分・1回だけ使える
  // ════════════════════════════════════════
  const HANDOFF_PREFIX = 'HSD1:';
  const parseHandoff = (raw) => {
    const m = /^HSD1:([A-Za-z0-9_-]{24})$/.exec(String(raw ?? '').trim());
    return m ? m[1] : null;
  };
  // QR を描く（qrcodejs が読み込まれているページだけ）
  function drawHandoffQr(el, token) {
    el.innerHTML = '';
    // eslint-disable-next-line no-undef
    new QRCode(el, { text: HANDOFF_PREFIX + token, width: 240, height: 240,
      colorDark: '#0d1b2a', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M });
  }
  // カメラで QR を読む（jsQR が読み込まれているページだけ）。見つかったら止めて onCode を呼ぶ
  function createQrScanner({ video, canvas, onCode, onState }) {
    let stream = null, timer = null;
    const stop = () => {
      clearInterval(timer); timer = null;
      stream?.getTracks().forEach((t) => t.stop()); stream = null;
      onState?.(false);
    };
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      } catch {
        toast('カメラを使えませんでした（ブラウザの設定でカメラを許可してください）', 'error');
        return;
      }
      video.srcObject = stream;
      await video.play();
      onState?.(true);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      timer = setInterval(() => {
        if (video.readyState !== video.HAVE_ENOUGH_DATA) return;
        canvas.width = video.videoWidth; canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        // eslint-disable-next-line no-undef
        const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (code?.data) { stop(); onCode(code.data); }
      }, 200);
    };
    return { start, stop, get running() { return !!stream; } };
  }

  // モーダルがどの方法で閉じられても（×・背景クリック・Esc）後片付けを呼ぶ。
  // common.js は背景クリック・Esc で .open を外すだけなので、class の変化を見張る
  function onModalClose(id, fn) {
    const el = document.getElementById(id);
    if (!el) return;
    let wasOpen = el.classList.contains('open');
    new MutationObserver(() => {
      const open = el.classList.contains('open');
      if (wasOpen && !open) fn();
      wasOpen = open;
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  }

  // ════════════════════════════════════════
  //  出納の団費の行の内訳（誰の・いつの分か）。会計管理者のみ（DB でも判定）
  // ════════════════════════════════════════
  async function openDuesBreakdown(entry) {
    if (!entry) return;
    let el = document.getElementById('modal-dues-breakdown');
    if (!el) {
      el = document.createElement('div');
      el.className = 'modal-overlay';
      el.id = 'modal-dues-breakdown';
      el.innerHTML = `<div class="modal" style="max-width:720px;">
        <div class="modal__header"><h2 class="modal__title">団費の内訳</h2>
          <button class="modal__close" type="button" data-close>&times;</button></div>
        <div class="modal__body" id="dues-breakdown-body"></div></div>`;
      el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('[data-close]')) el.classList.remove('open'); });
      document.body.appendChild(el);
    }
    const body = el.querySelector('#dues-breakdown-body');
    body.innerHTML = '<div class="loading-spinner" style="margin:24px auto;"></div>';
    el.classList.add('open');
    const { data, error } = await requireClient().rpc('dues_ledger_breakdown', { p_entry: entry.id });
    if (error) { body.innerHTML = `<div class="alert alert-warning"><span>${esc(errMsg(error))}</span></div>`; return; }
    const rows = data ?? [];
    const total = rows.reduce((s, r) => s + Number(r.amount || 0), 0);
    const monthsJa = (m) => (m ? String(m).split(',').map(fmtMonthJa).join('、') : '—');
    const label = (r) => (r.item_kind === 'refund' ? (REFUND_KIND[r.method] ?? '返金') : (PAY_METHOD[r.method] ?? r.method));
    body.innerHTML = `
      <p class="form-hint" style="margin-bottom:var(--space-3);">${esc(entry.description ?? '')}（${esc(yen(entry.amount))}）に含まれる分です。
        ${entry.type === 'expense' && rows.some((r) => r.item_kind === 'payment') ? 'カード手数料の行は、同じ申請の団費収入の内訳を表示しています。' : ''}</p>
      <div class="acct-table-wrap"><table class="acct-table">
        <thead><tr><th>団員</th><th>何月分</th><th>種類</th><th>日付</th><th class="num">金額</th></tr></thead>
        <tbody>${rows.length ? rows.map((r) => `<tr>
          <td data-label="団員">${esc(r.member_name)}</td>
          <td data-label="何月分">${esc(monthsJa(r.months))}</td>
          <td data-label="種類">${esc(label(r))}</td>
          <td data-label="日付">${esc(r.item_date ?? '')}</td>
          <td data-label="金額" class="num">${esc(yen(r.amount))}</td></tr>`).join('')
          : '<tr><td colspan="5" class="acct-empty">内訳がありません（移行データ、または計上が外れた行です）</td></tr>'}</tbody>
      </table></div>
      ${rows.length ? `<p class="form-hint" style="margin-top:var(--space-2);">${rows.length}件　合計 ${esc(yen(total))}</p>` : ''}`;
  }

  // ════════════════════════════════════════
  //  別の画面（活動登録・楽譜管理）からの申請（v2.00 段階4・設計書 §19）
  //    一覧の印 → 編集画面の「会計」欄 → 申請フォーム の3段階で出し分け、一覧を圧迫しない
  // ════════════════════════════════════════
  const SOURCE_NOUN = { activity: 'この活動', score: 'この楽曲', instrument: 'この備品' };
  // 印・「会計」欄・削除時の件数で数える状態（承認待ち・承認済み）。3か所で同じ数え方にする
  const LIVE_STATUSES = ['pending', 'approved'];
  const liveOf = (list) => (list ?? []).filter((r) => LIVE_STATUSES.includes(r.status));

  // 申請元ごとの申請の要約 { source_id: [{category_name, amount, status, is_mine}] }
  //   ほかの人の申請も含む（名前・摘要・日付は DB が返さない）。承認待ち・承認済みだけ
  async function loadSourceRequests(sourceType, ids) {
    const list = Array.from(new Set((ids ?? []).filter(Boolean).map(String)));
    const chunks = [];
    for (let i = 0; i < list.length; i += 500) chunks.push(list.slice(i, i + 500));   // DB の上限は1回500件
    const results = await Promise.all(chunks.map((c) => requireClient().rpc('acct_source_requests',
      { p_source_type: sourceType, p_ids: c })));
    const map = {};
    for (const { data, error } of results) {
      if (error) throw error;
      for (const r of data ?? []) (map[r.source_id] ??= []).push(r);
    }
    return map;
  }

  // 一覧の印（申請がある行だけ）。「申請 2」のように件数を文字で出す（「¥2」だと金額に見えるため。団長決定 2026-11-17）
  //   黄＝承認待ちがある／緑＝すべて承認済み
  function sourceMarkHtml(id, list) {
    const live = liveOf(list);
    if (!live.length) return '';
    const wait = live.filter((r) => r.status === 'pending').length;
    const tip = `会計申請 ${live.length}件（${wait ? `承認待ち ${wait}` : 'すべて承認済み'}）`;
    return `<button type="button" class="acct-src-mark ${wait ? 'acct-src-mark--wait' : 'acct-src-mark--ok'}" data-acct-mark="${esc(id)}" title="${esc(tip)}" aria-label="${esc(tip)}">申請 ${live.length}</button>`;
  }

  // 編集画面の一番下の「会計」欄。申請が無ければボタンだけ、あればたたんだ1行
  //   opts: { list, onRequest, open, cancelled }
  function renderSourceSection(el, { list, onRequest, open = false, cancelled = false } = {}) {
    if (!el) return;
    const live = liveOf(list);
    const wait = live.filter((r) => r.status === 'pending').length;
    const btn = '<button type="button" class="btn btn-gold btn-sm" data-acct-request>＋ 会計申請を行う</button>';
    const cancelNote = cancelled && live.some((r) => r.status === 'approved')
      ? '<p class="acct-src-note acct-src-note--warn">中止の活動です。承認済みの費用に返金・キャンセル料があるときは、会計担当者にお知らせください。</p>' : '';
    el.innerHTML = !live.length ? `${cancelNote}${btn}` : `${cancelNote}
      <details class="acct-src-box"${open ? ' open' : ''}>
        <summary><span>会計申請 ${live.length}件${wait ? ` <span class="badge badge-warning">承認待ち ${wait}</span>` : ' <span class="badge badge-success">すべて承認済み</span>'}</span><span class="acct-src-box__toggle" aria-hidden="true"></span></summary>
        <div class="acct-src-box__list">
          ${live.map((r) => `<div class="acct-src-item"><span>${esc(r.category_name ?? '')} ${esc(yen(r.amount))}<span class="acct-sub">${r.is_mine ? 'あなたの申請' : 'ほかの方の申請'}</span></span>${statusBadge(r.status)}</div>`).join('')}
          <div class="acct-src-box__foot">${btn}</div>
          <p class="acct-src-note">自分の申請を直す・取り下げるときは、<a href="ledger.html#mine">「出納」の「自分の申請」</a>で行います。</p>
        </div>
      </details>`;
    el.querySelector('[data-acct-request]')?.addEventListener('click', () => onRequest?.());
  }

  // 新規追加の「保存」のあと: 「続けて会計申請を行う／終了する」（Q7: 新規追加のときだけ使う）
  //   heading: モーダルの見出し（元のモーダル名。例「活動を追加」）、title: 本文の太字（例「活動を追加しました」）
  function openAfterSave({ heading, title, detail, note, onRequest } = {}) {
    let overlay = document.getElementById('acct-saved-modal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.id = 'acct-saved-modal';
      overlay.innerHTML = `
        <div class="modal acct-saved">
          <div class="modal__header"><h2 class="modal__title"></h2>
            <button class="modal__close" type="button" data-close>&times;</button></div>
          <div class="modal__body">
            <div class="acct-saved__icon" aria-hidden="true">✓</div>
            <p class="acct-saved__title"></p>
            <p class="acct-saved__detail"></p>
            <div class="acct-saved__choice">
              <button class="btn btn-gold" type="button" data-go>続けて会計申請を行う</button>
              <button class="btn btn-outline" type="button" data-close>終了する</button>
            </div>
            <p class="acct-saved__note"></p>
          </div>
        </div>`;
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target.closest('[data-close]')) overlay.classList.remove('open');
      });
      document.body.appendChild(overlay);
    }
    overlay.querySelector('.modal__title').textContent = heading ?? '保存しました';
    overlay.querySelector('.acct-saved__title').textContent = title ?? '保存しました';
    overlay.querySelector('.acct-saved__detail').textContent = detail ?? '';
    overlay.querySelector('.acct-saved__note').textContent = note ?? '';
    const old = overlay.querySelector('[data-go]');
    const go = old.cloneNode(true);               // 前回のリスナーを外す
    old.replaceWith(go);
    go.addEventListener('click', () => { overlay.classList.remove('open'); onRequest?.(); });
    overlay.classList.add('open');
  }

  // イベントの自動選択
  //   活動: その活動に結びつけた使用中のイベント（本番だけ・1イベント1活動。Q6）。期間では決めない
  //   楽譜: 今日を期間に含む使用中のイベントが1つだけのとき（Q8）。期間の無いイベントは対象外
  function eventForActivity(activityId) {
    return masters?.events.find((e) => e.is_active && e.activity_id === activityId)?.id ?? null;
  }
  function eventForToday() {
    const t = todayStr();
    const hit = (masters?.events ?? []).filter((e) => e.is_active && e.start_date && e.end_date
      && e.start_date <= t && t <= e.end_date);
    return hit.length === 1 ? hit[0].id : null;
  }

  // 申請元アダプター: 画面ごとに違う部分だけを受け取り、
  //   申請状況の読み込み・一覧の印・編集画面の「会計」欄・申請フォーム・新規保存後の選択 を同じ動きで提供する。
  //   新しい申請元（備品など）を足すときも、この設定を書くだけにする（処理をページにコピーしない）
  //
  //   cfg = {
  //     【必須】
  //     sourceType: 'activity' | 'score' | 'instrument'
  //     allIds:     () => 一覧の全 ID（全件読み込みに使う）
  //     describe:   (item) => ({ sourceLabel, title, defaults, autoEventId, autoEventReason })
  //                 ※ マスタを読み込んだあとに呼ぶので、eventForActivity / eventForToday を使ってよい
  //     【任意】
  //     isCancelled:(item) => 中止か（中止の活動の注意書きに使う）
  //     isEditing:  (id) => その ID を編集画面で開いているか（申請後に「会計」欄を開いたまま描き直す）
  //     onChanged:  () => 申請後に一覧を描き直す
  //     wrapId / sectionId: 「会計」欄の要素 ID（既定 'edit-acct-wrap' / 'edit-acct'）
  //   }
  function bindSource(cfg) {
    // 必須の設定が欠けていたら、申請ボタンを押したときではなく、ページを開いた時点で気づけるようにする
    const missing = ['sourceType', 'allIds', 'describe'].filter((k) => !cfg?.[k]);
    if (missing.length) throw new Error(`Accounting.bindSource: 必須の設定がありません（${missing.join(', ')}）`);
    if (!SOURCE_LABEL[cfg.sourceType]) throw new Error(`Accounting.bindSource: 未知の申請元です（${cfg.sourceType}）`);
    const wrapId = cfg.wrapId ?? 'edit-acct-wrap';
    const sectionId = cfg.sectionId ?? 'edit-acct';
    let reqs = {};          // source_id → 申請の要約
    let loadWarned = false;

    // ids を省くと全件を読み直す
    async function load(ids) {
      if (!_sb) return;
      try {
        const map = await loadSourceRequests(cfg.sourceType, ids ?? cfg.allIds());
        if (ids) { ids.forEach((id) => { reqs[id] = map[id] ?? []; }); } else { reqs = map; }
      } catch (e) {
        console.warn('会計申請の状況を取得できませんでした:', e.message);
        // 読めないと印も二重申請の注意も出ないので、1回だけ知らせる
        if (!loadWarned) { loadWarned = true; toast('会計申請の状況を読み込めませんでした。二重申請にご注意ください', 'error'); }
      }
    }

    // 編集画面の「会計」欄。item が無い（新規）ときは欄ごと隠す（保存後に「続けて会計申請を行う」を選べる）
    function renderSection(item, open = false) {
      const wrap = document.getElementById(wrapId);
      if (!wrap) return;
      wrap.hidden = !item;
      if (!item) return;
      renderSourceSection(document.getElementById(sectionId), {
        list: reqs[item.id], open, cancelled: !!cfg.isCancelled?.(item),
        onRequest: () => request(item),
      });
    }

    // 申請フォームを開く
    async function request(item) {
      if (!item) return;
      try { await loadMasters(); } catch (e) { toast(errMsg(e), 'error'); return; }
      await load([item.id]);   // 二重申請の注意は最新の状況で出す
      openRequest({
        ...cfg.describe(item),
        sourceType: cfg.sourceType, sourceId: item.id,
        existing: reqs[item.id],
        onSubmitted: async () => {
          await load([item.id]);
          cfg.onChanged?.();
          if (cfg.isEditing?.(item.id)) renderSection(item, true);   // 申請した行が見えるよう開いたままにする
        },
      });
    }

    // 一覧の印のクリック → onOpen(id)（編集画面の「会計」欄を開いた状態で開く）
    function bindMarks(container, onOpen) {
      container?.addEventListener('click', (e) => {
        const m = e.target.closest('[data-acct-mark]');
        if (m) onOpen(m.dataset.acctMark);
      });
    }

    return {
      load, renderSection, request, bindMarks,
      count: (id) => liveOf(reqs[id]).length,
      markHtml: (id) => sourceMarkHtml(id, reqs[id]),
      // 新規保存のあと: texts = { heading, title, detail, note }
      afterCreate: (item, texts) => openAfterSave({ ...texts, onRequest: () => request(item) }),
    };
  }

  // ════════════════════════════════════════
  //  会計管理（v2.00 §20）: 作業の切り替え・運搬係のキャッシュバックの自動作成
  //    入口は accounting.html。出納帳・団費管理はタブのまま、URL でタブを指定して開く
  // ════════════════════════════════════════
  const WORKS = [
    { id: 'cash-desk',  href: 'cash-desk.html',                 label: '受け渡し', title: '現金の受け渡し' },
    { id: 'ledger',     href: 'ledger.html?view=admin#pending', label: '出納',     title: '出納（承認・出納帳・立替・締め）' },
    { id: 'dues-admin', href: 'dues-admin.html#status',         label: '団費',     title: '団費（支払い状況・カードの入金確認・計上・督促）' },
  ];
  // 作業画面の上の固定の帯（v2.00 M5 Q11）。会計管理者だけ
  //   1行目: ‹ 会計管理 ／ 受け渡し・出納・団費（作業の切り替え）
  //   2行目: そのページのタブ（#tabs など。横にスクロール。下線と赤い件数は今のまま）
  //   ページ名と「更新」は帯の上に小さく1行（body.acct-work の CSS で詰める）
  function renderWorkNav(currentId, { tabs } = {}) {
    if (!isManager()) return;
    const main = document.querySelector('.main-content');
    if (!main || document.getElementById('acct-worknav')) return;
    document.body.classList.add('acct-work');
    const bar = document.createElement('div');
    bar.className = 'acct-sticky';
    bar.id = 'acct-sticky';
    const nav = document.createElement('nav');
    nav.id = 'acct-worknav';
    nav.className = 'acct-worknav';
    nav.setAttribute('aria-label', '会計管理の作業');
    nav.innerHTML = `<a class="acct-worknav__home" href="accounting.html">‹ 会計管理</a><span class="acct-worknav__sep" aria-hidden="true">／</span>${WORKS.map((w) => `
      <a class="acct-worknav__item${w.id === currentId ? ' is-active' : ''}" href="${w.href}" title="${esc(w.title)}"${w.id === currentId ? ' aria-current="page"' : ''}>${esc(w.label)}</a>`).join('')}`;
    bar.append(nav);
    const mark = document.createElement('div');
    mark.setAttribute('aria-hidden', 'true');
    const tabEl = tabs === undefined ? document.getElementById('tabs') : tabs;
    if (tabEl) {
      bar.append(tabEl);
      // タブを押したら、選んだタブを見える位置へ。下までスクロールしていたら内容の先頭へ戻す
      tabEl.addEventListener('click', (e) => {
        const t = e.target.closest('.acct-tab, [data-mode]');
        if (!t) return;
        revealTab(t);
        requestAnimationFrame(() => {
          // 固定中は帯そのものの位置は動かないので、帯の直前の目印（高さ0）で本来の位置を測る
          const top = mark.getBoundingClientRect().top + window.scrollY - (parseFloat(getComputedStyle(bar).top) || 0);
          if (window.scrollY > top + 1) window.scrollTo({ top });
        });
      });
    }
    const header = main.querySelector('.page-header');
    if (header) header.after(bar); else main.prepend(bar);
    bar.before(mark);
    // いま開いている作業を押したら、先頭のタブへ切り替えて上へ戻る（同じページで # だけが変わり、何も起きないのを防ぐ）
    nav.querySelector('.is-active')?.addEventListener('click', (e) => {
      const first = tabEl?.querySelector('.acct-tab:not([hidden]), [data-mode]');
      if (!first) return;
      e.preventDefault();
      first.click();
      window.scrollTo({ top: 0 });
    });
  }
  // 横にスクロールするタブの帯で、選んだタブを見える位置へ（ページは縦に動かさない）
  function revealTab(t) {
    const strip = t?.parentElement;
    if (!strip) return;
    const r = t.getBoundingClientRect(), s = strip.getBoundingClientRect();
    if (r.left < s.left) strip.scrollLeft -= s.left - r.left + 12;
    else if (r.right > s.right) strip.scrollLeft += r.right - s.right + 12;
  }
  // 終わった月の運搬係のキャッシュバックを作る（何度呼んでも同じ月は1回。DB が月末の時点の運搬係で決める）
  //   失敗しても画面の表示は止めない（次に開いたときにまた作られる）
  async function syncCarrierCashbacks() {
    try {
      const { data, error } = await requireClient().rpc('dues_sync_carrier_cashbacks');
      if (error) { console.warn('キャッシュバックの自動作成に失敗', error); return 0; }
      return Number(data || 0);
    } catch (e) { console.warn(e); return 0; }
  }

  return {
    WORKS, renderWorkNav, syncCarrierCashbacks,
    bindSource, eventForActivity, eventForToday,
    STATUS, REIMB, TYPE_LABEL, SOURCE_LABEL, CORRECTION_LABEL,
    DUES_STATUS, DUES_PAY_STATUS, PAY_METHOD, MEMBER_CAT, FEE_BASIS, REFUND_KIND, REFUND_STATUS, fmtMonthJa, addMonth, revealTab,
    parseHandoff, drawHandoffQr, createQrScanner, openDuesBreakdown, onModalClose,
    duesBadge: (s) => {
      const d = DUES_STATUS[s] ?? { label: s, cls: '' };
      return `<span class="dues-st ${d.cls}">${escHtml(d.label)}</span>`;
    },
    yen, todayStr, monthOf, fiscalYearOf, fmtDateTime, errMsg, isManager, managerRolesText, me,
    statusBadge, reimbBadge, toast,
    loadMasters, loadMembers, categoryById, usableAccounts, isClosedMonth,
    get masters() { return masters; },
    createRowEditor, submitRows, uploadReceipt, listAttachments, signedUrl, openPhotos,
    openRequest, getRequestsFor, requestBadgesHtml,
  };
})();
