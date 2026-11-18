#!/bin/bash
# 各機能ページのプレースホルダーHTMLを生成する

PAGES=(
  "scores:楽譜管理:SCORES:LIBRARY"
  "distribution:配布・貸出管理:DISTRIBUTION:LIBRARY"
  "ledger:出納帳:ACCOUNTING:ACCOUNTING"
  "dues:団費収入:DUES:ACCOUNTING"
  "instruments:楽器一覧:INSTRUMENTS:INSTRUMENTS"
  "instrument-lending:楽器貸出管理:LENDING:INSTRUMENTS"
  "contact:連絡網:CONTACT:COMMUNICATION"
  "requests:団員申請:REQUESTS:COMMUNICATION"
  "members:団員一覧:MEMBERS:MAIN"
)

for entry in "${PAGES[@]}"; do
  IFS=':' read -r id title badge section <<< "$entry"
  FILE="/home/claude/higasui/pages/${id}.html"
  cat > "$FILE" << HTMLEOF
<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — 東大阪吹奏楽団</title>
  <link rel="stylesheet" href="../css/variables.css">
  <link rel="stylesheet" href="../css/common.css">
  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/dist/umd/supabase.js" integrity="sha384-uteMfOloLDGt042uDz+xHGF3ym63/WQ6rFq7murQRG8Ih7QrXGEGNtWd8688sb4O" crossorigin="anonymous"></script>
</head>
<body>

<header class="site-header" id="site-header"></header>
<div class="sidebar-overlay" id="sidebar-overlay"></div>

<div class="app-layout">
  <nav class="sidebar" id="sidebar"></nav>

  <main class="main-content">
    <div class="page-header fade-in">
      <div>
        <p class="page-header__eyebrow">${badge}</p>
        <h1 class="page-header__title">${title}</h1>
      </div>
    </div>

    <div class="card fade-in fade-in-1">
      <div class="card__body" style="text-align:center;padding:var(--space-16);color:var(--gray-500);">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1"
             width="48" height="48" style="margin:0 auto var(--space-4);opacity:0.3;">
          <path stroke-linecap="round" stroke-linejoin="round" d="M11.42 15.17L17.25 21A2.652 2.652 0 0021 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 11-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 004.486-6.336l-3.276 3.277a3.004 3.004 0 01-2.25-2.25l3.276-3.276a4.5 4.5 0 00-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437l1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008z"/>
        </svg>
        <p style="font-size:var(--text-lg);font-weight:700;color:var(--navy-800);margin-bottom:var(--space-2);">${title}</p>
        <p style="font-size:var(--text-sm);">このページは現在開発中です。</p>
      </div>
    </div>
  </main>
</div>

<div class="toast-container" id="toast-container"></div>
<script src="../js/supabase.js"></script>
<script src="../js/common.js"></script>
</body>
</html>
HTMLEOF
  echo "Created: $FILE"
done

echo "All placeholder pages generated."
