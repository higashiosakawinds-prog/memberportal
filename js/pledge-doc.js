/**
 * pledge-doc.js — 誓約書（印刷用）の HTML を作る
 *
 *   誓約書の入力ページ（pledge-form.html・ログイン不要）と、貸出（誓約書）画面（instrument-lending.html）で
 *   同じ見た目の誓約書を出すために共通にしている。common.js に頼らない（入力ページは common.js を読まない）。
 *   必要なもの: config.js の escHtml、qrcodejs（返却用の QR を描くとき）
 *   スタイル: css/equipment.css の .eq-doc
 *
 *   PledgeDoc.html(d) → HTML 文字列。描いたあとに PledgeDoc.drawQr(root) で返却用の QR を描く
 *     d = { title, body, version, loan_no, borrower_name, reason, start_date, due_date, status,
 *           items: [{ name, number }], signer: { org, name, email, phone, address },
 *           is_minor, is_member, guardian: { name, phone, email }, agree_guardian,
 *           periods: [{ no, start, due, at }]（PledgeDoc.periods で作る）, period（どの期の誓約書か。省略＝最新）,
 *           agree_repair, agree_maintenance, agreed_at, approved_at, qr_id }
 */
const PledgeDoc = (() => {
  'use strict';
  const esc = (v) => escHtml(v);
  const pad = (n) => String(n).padStart(2, '0');
  const date = (v) => {
    if (!v) return '—';
    const d = new Date(String(v).length === 10 ? `${v}T00:00:00` : v);
    return Number.isNaN(d.getTime()) ? '—' : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  };
  const dateTime = (v) => {
    if (!v) return '—';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? '—' : `${date(v)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const STATUS = {
    waiting: '入力待ち', submitted: '提出済み（団の確認待ち）', active: '貸出中',
    returned: '返却済み', cancelled: '取り消し',
  };
  const check = (on) => (on ? '☑' : '☐');

  // 期の一覧（DB の eq__loan_periods と同じ考え方）。第1期＝貸出日〜最初の返却期限、延長（継続）のたびに次の期
  //   changes: eq_loans.due_changes（{period, start, from, to, at}）。start が無い古い記録は「変更前の期限の翌日」
  function periods(start, due, changes) {
    const list = changes ?? [];
    const next = (ymd) => { const t = new Date(`${ymd}T00:00:00`); t.setDate(t.getDate() + 1); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
    return [{ no: 1, start, due: list[0]?.from ?? due, at: null },
      ...list.map((c, i) => ({ no: i + 2, start: c.start ?? (c.from ? next(c.from) : null), due: c.to, at: c.at }))];
  }

  // 誓約書の文面: 空行を詰め、条の見出しを太字にする（A4 1枚に収めるため）
  const termsHtml = (body) => String(body ?? '').split('\n').filter((x) => x.trim())
    .map((x) => (/^第\d+条/.test(x) ? `<b class="eq-doc__art">${esc(x)}</b>` : `<span>${esc(x)}</span>`)).join('');

  // d.periods（期の一覧）と d.period（どの期の誓約書か。省略＝最新）。2期目以降は、その期の期間と継続の経過を載せる
  function html(d) {
    const s = d.signer ?? {};
    const g = d.guardian ?? {};
    const ps = d.periods?.length ? d.periods : [{ no: 1, start: d.start_date, due: d.due_date }];
    const k = Math.min(Math.max(Number(d.period) || ps.length, 1), ps.length);
    const p = ps[k - 1];
    const multi = ps.length > 1;
    const title = `${d.title || '誓約書'}${multi ? `（第${k}期${k > 1 ? '・継続' : ''}）` : ''}`;
    return `<div class="eq-doc">
      <h1>${esc(title)}</h1>
      <p class="eq-doc__head" style="text-align:right;">東大阪吹奏楽団 御中　貸出番号 No.${esc(d.loan_no)}${d.status ? `（${esc(d.status === 'submitted' && d.approved_at ? '承認済み（引き渡し前）' : (STATUS[d.status] ?? d.status))}）` : ''}</p>
      <div class="eq-doc__terms">${termsHtml(d.body)}</div>
      <table class="eq-doc__grid">
        <tr><th>借用する備品</th><td colspan="3">${(d.items ?? []).map((x) => `${esc(x.name)}（${esc(x.number)}）`).join('、')}</td></tr>
        <tr><th>使用目的</th><td colspan="3">${esc(d.reason ?? '')}</td></tr>
        <tr><th>${multi ? `貸出期間（第${k}期）` : '貸出日・返却期限'}</th><td colspan="3">${esc(date(p.start))} ～ ${p.due ? esc(date(p.due)) : '返却期限は未設定'}</td></tr>
        ${k > 1 ? `<tr><th>継続の経過</th><td colspan="3">継続 ${k - 1} 回目。${ps.slice(0, k).map((x) => `第${x.no}期 ${esc(date(x.start))}～${esc(date(x.due))}${x.no === k ? '（この書類）' : ''}`).join('、')}<br><small>第2条により、貸出期間のみを変更した書類として追加で発行（${esc(date(p.at))}）。そのほかの内容は第1期の誓約のとおり</small></td></tr>` : ''}
        <tr><th>団体名</th><td>${esc(s.org ?? '')}</td><th>責任者名</th><td>${esc(s.name ?? '')}</td></tr>
        <tr><th>メールアドレス</th><td>${esc(s.email ?? '')}</td><th>電話番号</th><td>${esc(s.phone ?? '')}</td></tr>
        <tr><th>住所</th><td colspan="3">${esc(s.address ?? '')}</td></tr>
        ${d.is_minor ? `<tr><th>保護者の氏名</th><td>${esc(g.name ?? '')}</td><th>保護者の電話</th><td>${esc(g.phone ?? '')}</td></tr>
        <tr><th>保護者のメール</th><td colspan="3">${esc(g.email ?? '')}</td></tr>` : ''}
        <tr><th>同意</th><td colspan="3">
          ${check(d.agree_repair)} 第6条（破損・故障・紛失・盗難の対処と費用の負担、修理）
          ${check(d.agree_maintenance)} 第7条（返却前のメンテナンスと証明）${d.is_member ? '（団員のため楽器店での証明は不要）' : ''}
          ${d.is_minor ? `${check(d.agree_guardian)} 第11条（保護者の同意を得ていること）` : ''}
          ${check(!!d.agreed_at)} 上記の誓約の内容すべて　に同意します
        </td></tr>
        <tr><th>同意した日時</th><td>${esc(dateTime(d.agreed_at))}</td><th>団の承認</th><td>${d.approved_at ? esc(dateTime(d.approved_at)) : '（承認前）'}</td></tr>
      </table>
      ${d.qr_id ? `<div class="eq-doc__qr">
        <div class="eq-doc__qr-img" data-qr="HEQ1:F:${esc(d.qr_id)}"></div>
        <div><strong>返却用の QR コード</strong><br>
          返却の際は、この誓約書の印刷データまたはスクリーンショットをご用意ください（この QR を団の担当者が読み取ります）。
          ${d.is_member ? '' : 'あわせて、メンテナンスを行ったことを証明する領収書などをお持ちください。'}<br>
          <span style="font-family:Consolas,monospace;">${esc(d.qr_id)}</span></div>
      </div>` : ''}
      <p class="eq-doc__foot" style="font-size:9pt;margin-top:4mm;">誓約書 第${esc(d.version ?? 1)}版${multi ? `・第${k}期` : ''}</p>
    </div>`;
  }

  function drawQr(root, size = 120) {
    root.querySelectorAll('[data-qr]').forEach((el) => {
      el.innerHTML = '';
      // eslint-disable-next-line no-undef
      if (typeof QRCode !== 'undefined') new QRCode(el, { text: el.dataset.qr, width: size, height: size, colorDark: '#000000', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M });
    });
  }

  return { html, drawQr, periods, STATUS };
})();
