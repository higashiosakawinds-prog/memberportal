/**
 * equipment.js — 備品管理（QR・v2.00）の共通モジュール
 *
 *   備品一覧・移動の記録・移動履歴・貸出（誓約書）・場所/QR 管理で共通に使う。
 *   読み込み順: supabase.js → config.js → common.js → equipment.js
 *   スタイル:   css/accounting.css（表・タブ）＋ css/equipment.css
 *
 *   ■ QR の中身は ID だけ: 'HEQ1:<種別>:<8文字>'
 *     種別 B 車両 / C 保管先 / D 備品 / E 練習場所 / F 貸出先（誓約書）
 *     名前などは DB が持つ。ラベルには ID も文字で印刷し、カメラが使えないときは手入力できる
 *
 *   ■ 権限について
 *     画面の出し分けは canDo('eq_manage') / canDo('eq_vehicle') で行うが、
 *     実際の権限は DB（RLS・RPC）で判定している。エラー文は DB 側で日本語にしてある。
 *
 *   ※ QR を読むカメラ処理は accounting.js にも似たものがある。会計と並行して作っている間は
 *     会計を壊さないよう共通化せず、2.00 のリリース後にまとめる（受け入れ済みリスクに記録）
 */
const Equipment = (() => {
  'use strict';

  const QR_PREFIX = 'HEQ1';
  const CATEGORY = {
    '01': 'フルート・ピッコロ', '02': 'ダブルリード', '03': 'クラリネット', '04': 'サックス',
    '05': 'トランペット・コルネット', '06': 'ホルン', '07': 'トロンボーン', '08': 'ユーフォ',
    '09': 'チューバ・スーザフォン', '10': '弦楽器', '11': 'パーカッション', '12': 'その他', '50': '備品',
  };
  // 管理元 → 備品のタイプ（設計メモ 3.3）。色はラベルの太枠の色
  const OWNERSHIP = {
    '2': { type: '①', label: '個人所有（運搬）', color: '#2e9e4f', fixed: false },
    '1': { type: '②', label: '外部から借用',     color: '#f08a00', fixed: true },
    '0': { type: '③', label: '団所有',           color: '#ffffff', fixed: true },
  };
  const CONDITION = {
    active:   { label: '使用中', cls: 'badge-success' },
    repair:   { label: '修理中', cls: 'badge-danger' },
    disposed: { label: '廃棄',   cls: 'badge-navy' },
    returned: { label: '返却済', cls: 'badge-navy' },
  };
  const PLACE_KIND = { vehicle: '車両', storage: '保管先', venue: '練習場所', loan: '貸出先' };
  const QR_KIND = { B: '車両', C: '保管先', D: '備品', E: '練習場所', F: '貸出先' };
  const PLACE_QR_KIND = { vehicle: 'B', storage: 'C', venue: 'E', loan: 'F' };
  const LOAN_STATUS = {
    waiting:   { label: '誓約書の入力待ち', cls: 'badge-warning' },
    submitted: { label: '提出済み（承認待ち）', cls: 'badge-danger' },
    active:    { label: '貸出中',           cls: 'badge-gold' },
    returned:  { label: '返却済み',         cls: 'badge-success' },
    cancelled: { label: '取り消し',         cls: 'badge-navy' },
  };

  const esc = (v) => escHtml(v);
  const toast = (message, type) => showToast(escHtml(message), type);
  const errMsg = (e) => (e && (e.message || e.error_description)) || '通信に失敗しました。もう一度お試しください';
  const me = () => getSessionUser()?.id ?? null;
  const isManager = () => canDo('eq_manage');
  const canVehicle = () => canDo('eq_vehicle');
  const byId = (id) => document.getElementById(id);

  const pad = (n) => String(n).padStart(2, '0');
  function fmtDateTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function fmtDate(v) {
    if (!v) return '—';
    const d = new Date(String(v).length === 10 ? `${v}T00:00:00` : v);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  }
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const memberName = (p) => (p ? `${p.last_name ?? ''} ${p.first_name ?? ''}`.trim() : '');

  const qrText = (kind, id) => `${QR_PREFIX}:${kind}:${id}`;

  // 備品のタイプの色の丸（一覧用）
  function typeDot(ownership) {
    const o = OWNERSHIP[ownership];
    if (!o) return '';
    return `<span class="eq-dot" style="background:${o.color}" title="${esc(`${o.type} ${o.label}`)}"></span>`;
  }
  // 備品番号（背景にタイプの色。一覧で使う）
  const NUM_TEXT = { '2': '#ffffff', '1': '#3d2400', '0': '#1a2e4a' };
  function numChip(ownership, number) {
    const o = OWNERSHIP[ownership];
    const bg = o?.color ?? '#ffffff';
    return `<span class="eq-numchip" style="background:${bg};color:${NUM_TEXT[ownership] ?? '#1a2e4a'}" title="${esc(o ? `${o.type} ${o.label}` : '')}">${esc(number)}</span>`;
  }
  function typeLabel(ownership) {
    const o = OWNERSHIP[ownership];
    return o ? `${o.type} ${o.label}` : '—';
  }
  function conditionBadge(c) {
    const s = CONDITION[c] ?? { label: c ?? '—', cls: 'badge-navy' };
    return `<span class="badge ${s.cls}">${esc(s.label)}</span>`;
  }
  function loanBadge(st) {
    const s = LOAN_STATUS[st] ?? { label: st, cls: 'badge-navy' };
    return `<span class="badge ${s.cls}">${esc(s.label)}</span>`;
  }

  // 今の所在の表示。place は eq_places の行（団員には貸出先の行は返らない）
  function placeText(item, place) {
    if (item.location_lost) return '所在不明';
    if (!item.current_place_id) return '所在未設定';
    if (!place) return '貸出中';
    const kind = PLACE_KIND[place.kind] ?? '';
    return `${place.name}${kind && place.kind !== 'loan' ? `（${kind}）` : ''}`;
  }
  function placeHtml(item, place) {
    const t = placeText(item, place);
    if (item.location_lost) return `<span class="eq-place eq-place--lost">${esc(t)}</span>`;
    if (!item.current_place_id) return `<span class="eq-place eq-place--none">${esc(t)}</span>`;
    if (!place || place.kind === 'loan') return `<span class="eq-place eq-place--loan">${esc(t)}</span>`;
    return `<span class="eq-place">${esc(t)}</span>${place.is_active === false ? '<span class="acct-sub">（今は使われていない場所）</span>' : ''}`;
  }

  // ── 音とふるえ（読み取りの成否） ──
  //   iPhone（Safari）は、画面に触れた直後以外に作った音の出し口を止めたままにすることがある。
  //   最初に画面に触れたときに作って動かしておき、鳴らす前にも止まっていたら動かし直す
  let audioCtx = null;
  function audio() {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});   // suspended のほか、iPhone の interrupted（電話のあとなど）も
    return audioCtx;
  }
  const unlockAudio = () => {
    try {
      const ctx = audio();
      const b = ctx.createBufferSource();   // 無音を一度鳴らして出し口を動かす
      b.buffer = ctx.createBuffer(1, 1, 22050);
      b.connect(ctx.destination);
      b.start(0);
      if (ctx.state === 'running') ['pointerdown', 'touchend', 'keydown'].forEach((t) => document.removeEventListener(t, unlockAudio, true));
    } catch { /* 音が出せない端末は無視 */ }
  };
  ['pointerdown', 'touchend', 'keydown'].forEach((t) => document.addEventListener(t, unlockAudio, true));
  // 読み取りの合図（音・ふるえ・カメラの枠の色）。5種類（2026-11-24 団長決定）
  //   item: 備品を記録・登録できた（高い「ピッ」）
  //   step: 次の段階に進んだ・終わった（上がる「ピポッ」）
  //   warn: 記録はできたが、記録と違う（中くらいの「ピピッ」）
  //   dup:  もう記録済みで何も変わっていない（低くやわらかい「ポッ」）
  //   stop: 記録されていない・確認が要る。画面を見る（低い「ブーッ」）
  //   iPhone は消音のとき音が出ず、ブラウザからは震えないため、カメラの枠を色で光らせる（緑・黄・赤）
  const SIGNALS = {
    item: { tones: [[1320, 0, 0.08]], type: 'sine', gain: 0.12, vib: 40, frame: 'ok' },
    step: { tones: [[880, 0, 0.07], [1320, 0.09, 0.09]], type: 'sine', gain: 0.12, vib: [30, 40, 60], frame: 'ok' },
    warn: { tones: [[990, 0, 0.07], [990, 0.13, 0.07]], type: 'triangle', gain: 0.16, vib: [60, 60, 60], frame: 'warn' },
    dup:  { tones: [[520, 0, 0.1]], type: 'sine', gain: 0.09, vib: 20, frame: 'warn' },
    stop: { tones: [[220, 0, 0.35]], type: 'square', gain: 0.18, vib: [120, 60, 120], frame: 'ng' },
  };
  let frameTimer = null;
  function signal(kind) {
    const sg = SIGNALS[kind] ?? SIGNALS.item;
    try {
      const ctx = audio();
      const t0 = ctx.currentTime;
      sg.tones.forEach(([freq, at, len]) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = sg.type;
        o.frequency.value = freq;
        g.gain.value = sg.gain;
        o.connect(g); g.connect(ctx.destination);
        o.start(t0 + at);
        o.stop(t0 + at + len);
      });
    } catch { /* 音が出せない端末は無視 */ }
    try { navigator.vibrate?.(sg.vib); } catch { /* 無視 */ }
    try {
      document.querySelectorAll('.eq-camera').forEach((el) => {
        el.classList.remove('eq-camera--ok', 'eq-camera--warn', 'eq-camera--ng');
        void el.offsetWidth;   // 続けて同じ色でも光り直す
        el.classList.add(`eq-camera--${sg.frame}`);
      });
      clearTimeout(frameTimer);
      frameTimer = setTimeout(() => document.querySelectorAll('.eq-camera')
        .forEach((el) => el.classList.remove('eq-camera--ok', 'eq-camera--warn', 'eq-camera--ng')), 600);
    } catch { /* 無視 */ }
  }
  // 以前の呼び方（成功／エラー）
  function beep(ok = true) { signal(ok ? 'item' : 'stop'); }

  // ── 続けて読むカメラ ──
  //   onCode(text) が Promise を返す間は次を読まない。同じ QR は holdMs の間は無視する（映り続けるため）
  function createScanner({ video, canvas, onCode, onState, holdMs = 2500 }) {
    let stream = null, timer = null, busy = false, paused = false;
    let last = '', lastAt = 0;
    // gen: stop() のたびに増やす。カメラの許可待ちの間に stop() されたら、許可後に点けずに止める
    // starting: 起動中に start() がもう一度呼ばれたら、同じ起動を待たせる（二重起動しない）
    let gen = 0, starting = null;
    const stopStream = () => {
      gen += 1;
      clearInterval(timer); timer = null;
      stream?.getTracks().forEach((t) => t.stop()); stream = null;
      video.srcObject = null;
      onState?.(false);
    };
    function start() {
      if (stream) { paused = false; return Promise.resolve(true); }
      if (!starting) starting = open().finally(() => { starting = null; });
      return starting;
    }
    async function open() {
      const my = gen;
      if (!navigator.mediaDevices?.getUserMedia) {
        toast('この端末ではカメラを使えません。QR の下の8文字を入力してください', 'error');
        return false;
      }
      let s;
      try {
        s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      } catch {
        if (my === gen) toast('カメラを使えませんでした（ブラウザの設定でカメラを許可してください）。QR の下の8文字を入力することもできます', 'error');
        return false;
      }
      if (my !== gen) { s.getTracks().forEach((t) => t.stop()); return false; }   // 許可待ちの間に止められた
      stream = s;
      video.srcObject = stream;
      try { await video.play(); } catch { /* iOS で自動再生できないときは playsinline で表示される */ }
      if (my !== gen) return false;   // 再生を待つ間に止められた（stop() でストリームは止まっている）
      paused = false;
      onState?.(true);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      timer = setInterval(async () => {
        if (busy || paused || video.readyState !== video.HAVE_ENOUGH_DATA) return;
        const w = video.videoWidth, h = video.videoHeight;
        if (!w || !h) return;
        const scale = Math.min(1, 720 / Math.max(w, h));
        canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        // eslint-disable-next-line no-undef
        const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        const text = code?.data?.trim();
        if (!text) return;
        const now = Date.now();
        if (text === last && now - lastAt < holdMs) { lastAt = now; return; }
        last = text; lastAt = now;
        busy = true;
        try { await onCode(text); } finally { busy = false; }
      }, 180);
      return true;
    }
    return {
      start,
      stop: stopStream,
      pause() { paused = true; },
      // keepLast: 直前の QR がまだ映っていても holdMs の間は読み直さない（確認画面を閉じた直後など）
      resume({ keepLast = true } = {}) { paused = false; if (keepLast) lastAt = Date.now(); else last = ''; },
      forget() { last = ''; },
      get running() { return !!stream; },
    };
  }

  // ── QR を描く（qrcodejs） ──
  function drawQr(el, text, size = 160) {
    el.innerHTML = '';
    // eslint-disable-next-line no-undef
    new QRCode(el, { text, width: size, height: size, colorDark: '#000000', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M });
  }

  // ── ラベル印刷 ──
  //   labels: [{ kind, id, title, sub, color }]。color があれば QR の周りをその色の太枠にする（備品のタイプ）
  //   色は文字で書かない（G9）。白の枠は外側の細い線で見えるようにする
  //   size: 'large'（A4 1枚に12枚）/ 'mini'（2cm×3cm。A4 1枚に81枚）
  const LABEL_SIZES = { large: '大きいサイズ（A4 1枚に12枚）', mini: 'ミニサイズ（2cm×3cm・A4 1枚に81枚）' };
  function printLabels(labels, size = 'large') {
    if (!labels.length) { toast('印刷するラベルを選んでください', 'error'); return false; }
    let area = byId('eq-print-area');
    if (!area) {
      area = document.createElement('div');
      area.id = 'eq-print-area';
      document.body.appendChild(area);
    }
    const mini = size === 'mini';
    area.innerHTML = `<div class="${mini ? 'eq-labels eq-labels--mini' : 'eq-labels'}">${labels.map((l, i) => (mini ? `
      <div class="eq-mlabel">
        <div class="eq-mlabel__frame" style="border-color:${l.color || '#ffffff'}"><div class="eq-mlabel__qr" id="eq-lq-${i}"></div></div>
        <div class="eq-mlabel__num">${esc(l.kind === 'D' ? (l.sub || l.title) : l.title)}</div>
        <div class="eq-mlabel__id">${esc(l.id)}</div>
      </div>` : `
      <div class="eq-label">
        <div class="eq-label__frame" style="border-color:${l.color || '#ffffff'}">
          <div class="eq-label__qr" id="eq-lq-${i}"></div>
        </div>
        <div class="eq-label__title">${esc(l.title)}</div>
        ${l.sub ? `<div class="eq-label__sub">${esc(l.sub)}</div>` : ''}
        <div class="eq-label__id">${esc(QR_KIND[l.kind] ?? '')} ${esc(l.id)}</div>
      </div>`)).join('')}</div>`;
    labels.forEach((l, i) => drawQr(byId(`eq-lq-${i}`), qrText(l.kind, l.id), 150));
    printArea();
    return true;
  }

  // #eq-print-area だけを印刷する（qrcodejs の画像ができるのを少し待つ）
  function printArea() {
    document.body.classList.add('eq-printing');
    const done = () => { document.body.classList.remove('eq-printing'); window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    setTimeout(() => window.print(), 300);
  }

  // ── 備品管理（サイドバーの1項目）の作業 ──
  //   備品管理のトップ（equipment.html）で選び、各画面の上の切り替えボタンでも移れる
  const WORKS = [
    { id: 'eq-scan', href: 'eq-scan.html', perm: 'nav_eq_scan', label: '移動の記録', icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z"/><path stroke-linecap="round" stroke-linejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0z"/></svg>`,
      desc: '備品を運ぶ・しまうときに、移動元 → 移動先 → 備品を記録します（QR を読むか、一覧から選べます）。備品委員は棚卸しもここで行います。' },
    { id: 'eq-history', href: 'eq-history.html', perm: 'nav_eq_history', label: '移動履歴', icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
      desc: '読み取りの記録を見ます（団員は自分の分、備品委員は全員の分）。読み間違いの取り消しもできます。' },
    { id: 'instrument-lending', href: 'instrument-lending.html', perm: 'nav_instrument_lending', label: '貸出（誓約書）', icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"/></svg>`,
      desc: '貸出を作り、誓約書の入力用 QR を渡します。提出された誓約書を確認・承認し、引き渡しで備品の QR を読むと、備品が貸出先へ移ります。' },
    { id: 'eq-admin', href: 'eq-admin.html', perm: 'nav_eq_admin', label: 'QR コード管理', icon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 4.875c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5A1.125 1.125 0 013.75 9.375v-4.5zM3.75 14.625c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5a1.125 1.125 0 01-1.125-1.125v-4.5zM13.5 4.875c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5A1.125 1.125 0 0113.5 9.375v-4.5z"/><path stroke-linecap="round" stroke-linejoin="round" d="M6.75 6.75h.75v.75h-.75v-.75zM6.75 16.5h.75v.75h-.75V16.5zM16.5 6.75h.75v.75h-.75v-.75zM13.5 13.5h.75v.75h-.75v-.75zM13.5 19.5h.75v.75h-.75v-.75zM19.5 13.5h.75v.75h-.75v-.75zM19.5 19.5h.75v.75h-.75v-.75zM16.5 16.5h.75v.75h-.75v-.75z"/></svg>`,
      desc: '保管先・練習場所・車両の登録、QR ラベルの印刷（大きいサイズ・ミニサイズ）、一般 QR の付け替えを行います。' },
  ];
  const myWorks = () => WORKS.filter((w) => canDo(w.perm));
  function renderWorkNav(currentId) {
    const main = document.querySelector('.main-content');
    if (!main || document.getElementById('eq-worknav')) return;
    const nav = document.createElement('nav');
    nav.id = 'eq-worknav';
    nav.className = 'eq-worknav';
    nav.setAttribute('aria-label', '備品管理の作業');
    nav.innerHTML = `<a class="eq-worknav__home" href="equipment.html">備品管理</a>${myWorks().map((w) => `
      <a class="eq-worknav__item${w.id === currentId ? ' is-active' : ''}" href="${w.href}"${w.id === currentId ? ' aria-current="page"' : ''}>
        <span class="eq-worknav__icon">${w.icon}</span>${esc(w.label)}</a>`).join('')}`;
    main.prepend(nav);
  }

  async function loadMembers() {
    const { data, error } = await _sb.from('profiles').select('id,last_name,first_name,last_kana,first_kana,roles')
      .order('last_kana').order('first_kana');
    if (error) throw error;
    return data ?? [];
  }

  // モーダルがどの方法で閉じられても後片付けを呼ぶ（accounting.js と同じ方法）
  function onModalClose(id, fn) {
    const el = byId(id);
    if (!el) return;
    let wasOpen = el.classList.contains('open');
    new MutationObserver(() => {
      const open = el.classList.contains('open');
      if (wasOpen && !open) fn();
      wasOpen = open;
    }).observe(el, { attributes: true, attributeFilter: ['class'] });
  }

  return {
    QR_PREFIX, CATEGORY, OWNERSHIP, CONDITION, PLACE_KIND, QR_KIND, PLACE_QR_KIND, LOAN_STATUS,
    esc, toast, errMsg, me, isManager, canVehicle, byId, fmtDateTime, fmtDate, todayStr, memberName,
    qrText, typeDot, numChip, typeLabel, conditionBadge, loanBadge, placeText, placeHtml,
    beep, signal, createScanner, drawQr, printLabels, LABEL_SIZES, printArea, loadMembers, onModalClose,
    WORKS, myWorks, renderWorkNav,
  };
})();
