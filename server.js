const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const cheerio = require('cheerio');
const path = require('path');
const mongoose = require('mongoose');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// MongoDB接続
const MONGO_URI = process.env.MONGO_URI || '';
if (MONGO_URI) {
  mongoose.connect(MONGO_URI)
    .then(() => console.log('MongoDB 接続成功'))
    .catch(err => console.error('MongoDB 接続失敗:', err.message));
}

// スキーマ定義
const leadSchema = new mongoose.Schema({
  email: String,
  shopName: String,
  url: String,
  score: Number,
  issueCount: Number,
  criticalCount: Number,
  categoryScores: Array,
  analyzedAt: { type: Date, default: Date.now },
});

const bookingSchema = new mongoose.Schema({
  method: String,
  name: String,
  shopName: String,
  phone: String,
  email: String,
  date: String,
  time: String,
  address: String,
  note: String,
  diagUrl: String,
  diagScore: String,
  createdAt: { type: Date, default: Date.now },
});

const Lead = mongoose.model('Lead', leadSchema);
const Booking = mongoose.model('Booking', bookingSchema);

// メイン分析エンドポイント
app.post('/api/analyze', async (req, res) => {
  const { url, email, shopName } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URLを入力してください' });
  }

  try {
    const targetUrl = url.startsWith('http') ? url : `https://${url}`;

    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
      timeout: 15000,
      redirect: 'follow',
    });

    if (!response.ok) {
      throw new Error(`サイトに接続できません (${response.status})`);
    }

    const html = await response.text();
    const finalUrl = response.url;
    const headers = response.headers;

    const report = analyzeWebsite(html, finalUrl, headers);
    report.analyzedUrl = targetUrl;

    // リード情報をDBに保存
    if (MONGO_URI) {
      try {
        await Lead.create({
          email: email || '',
          shopName: shopName || '',
          url: targetUrl,
          score: report.percentage,
          issueCount: report.issueCount,
          criticalCount: report.criticalCount,
          categoryScores: report.categoryScores,
        });
      } catch (e) { console.error('リード保存エラー:', e.message); }
    }

    res.json(report);
  } catch (error) {
    res.status(500).json({
      error: `分析に失敗しました: ${error.message}`,
    });
  }
});

// 予約エンドポイント
app.post('/api/booking', async (req, res) => {
  const { method, name, shopName, phone, email, date, time } = req.body;

  if (!name || !shopName || !phone || !email || !date || !time) {
    return res.status(400).json({ error: '必須項目をすべて入力してください' });
  }

  try {
    let bookingId = Date.now().toString(36);

    if (MONGO_URI) {
      const booking = await Booking.create(req.body);
      bookingId = booking._id.toString();
    }

    console.log(`\n📅 新しい予約が入りました!`);
    console.log(`   方法: ${method === 'visit' ? '訪問' : 'オンライン'}`);
    console.log(`   お名前: ${name}`);
    console.log(`   店名: ${shopName}`);
    console.log(`   電話: ${phone}`);
    console.log(`   メール: ${email}`);
    console.log(`   日時: ${date} ${time}〜`);
    if (req.body.address) console.log(`   住所: ${req.body.address}`);
    if (req.body.note) console.log(`   備考: ${req.body.note}`);
    console.log(`   診断URL: ${req.body.diagUrl} (${req.body.diagScore}点)\n`);

    res.json({ success: true, bookingId });
  } catch (e) {
    console.error('予約保存エラー:', e.message);
    res.status(500).json({ error: '予約の保存に失敗しました' });
  }
});

// 管理用APIの認証
// 環境変数 ADMIN_TOKEN と一致するトークンがないと一覧を返さない。
// ADMIN_TOKEN が未設定の場合は管理用APIを無効にする（安全側に倒す）。
const crypto = require('crypto');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) {
    return res.status(403).json({ error: '管理用APIは無効です（ADMIN_TOKEN未設定）' });
  }
  const provided = req.get('x-admin-token') || req.query.token || '';
  const a = Buffer.from(String(provided));
  const b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: '認証に失敗しました' });
  }
  next();
}

// リード一覧（管理用）
app.get('/api/leads', requireAdmin, async (req, res) => {
  if (!MONGO_URI) return res.json([]);
  const leads = await Lead.find().sort({ analyzedAt: -1 });
  res.json(leads);
});

// 予約一覧（管理用）
app.get('/api/bookings', requireAdmin, async (req, res) => {
  if (!MONGO_URI) return res.json([]);
  const bookings = await Booking.find().sort({ createdAt: -1 });
  res.json(bookings);
});

function analyzeWebsite(html, url, headers) {
  const $ = cheerio.load(html);
  const results = {
    score: 0,
    maxScore: 0,
    categories: [],
  };

  // ============================
  // 1. 基本SEO分析
  // ============================
  const seo = { name: 'SEO（検索エンジン対策）', icon: '🔍', items: [], score: 0, maxScore: 0 };

  // タイトルタグ
  const title = $('title').text().trim();
  if (!title) {
    seo.items.push({ status: 'error', text: 'ページタイトルが設定されていません', advice: 'タイトルタグに「店名 | エリア名 | 料理ジャンル」を含めましょう。Google検索で最初に表示される部分です。' });
  } else if (title.length < 10) {
    seo.items.push({ status: 'warning', text: `タイトルが短すぎます（${title.length}文字）`, advice: '「店名 - エリア名で人気の○○料理」のように、30〜60文字で地域名と料理ジャンルを含めましょう。' });
  } else if (title.length > 60) {
    seo.items.push({ status: 'warning', text: `タイトルが長すぎます（${title.length}文字）`, advice: 'Google検索では60文字程度しか表示されません。重要なキーワードを前半に配置しましょう。' });
  } else {
    seo.items.push({ status: 'good', text: `タイトルタグが適切に設定されています（${title.length}文字）`, advice: '' });
    seo.score += 10;
  }
  seo.maxScore += 10;

  // メタディスクリプション
  const metaDesc = $('meta[name="description"]').attr('content') || '';
  if (!metaDesc) {
    seo.items.push({ status: 'error', text: 'メタディスクリプションが未設定です', advice: 'Google検索結果に表示される説明文です。「○○エリアの△△料理店。名物は□□。ランチ営業あり。」のように120文字程度で設定しましょう。' });
  } else if (metaDesc.length < 50) {
    seo.items.push({ status: 'warning', text: `メタディスクリプションが短いです（${metaDesc.length}文字）`, advice: '80〜120文字程度で、お店の魅力・場所・料理ジャンルを含めると検索からの来店が増えます。' });
  } else {
    seo.items.push({ status: 'good', text: 'メタディスクリプションが設定されています', advice: '' });
    seo.score += 10;
  }
  seo.maxScore += 10;

  // 見出しタグ（H1）
  const h1Count = $('h1').length;
  if (h1Count === 0) {
    seo.items.push({ status: 'warning', text: 'H1見出しタグがありません', advice: 'ページの主題をH1タグで1つ設定しましょう。店名や「○○エリアの△△料理」などが効果的です。' });
  } else if (h1Count > 1) {
    seo.items.push({ status: 'warning', text: `H1タグが${h1Count}個あります`, advice: 'H1タグはページに1つが理想的です。複数あるとGoogleが主題を判断しにくくなります。' });
  } else {
    seo.items.push({ status: 'good', text: 'H1見出しタグが適切に設定されています', advice: '' });
    seo.score += 5;
  }
  seo.maxScore += 5;

  // 構造化データ
  const jsonLd = $('script[type="application/ld+json"]');
  let hasRestaurantSchema = false;
  jsonLd.each((_, el) => {
    try {
      const data = JSON.parse($(el).html());
      if (JSON.stringify(data).includes('Restaurant') || JSON.stringify(data).includes('FoodEstablishment')) {
        hasRestaurantSchema = true;
      }
    } catch (e) {}
  });

  if (hasRestaurantSchema) {
    seo.items.push({ status: 'good', text: 'レストラン向け構造化データが設定されています', advice: '' });
    seo.score += 10;
  } else {
    seo.items.push({ status: 'warning', text: '構造化データ（リッチスニペット）が未設定です', advice: 'Google検索結果に営業時間・評価・価格帯を表示できる「構造化データ」を追加すると、クリック率が大幅に向上します。' });
  }
  seo.maxScore += 10;

  results.categories.push(seo);

  // ============================
  // 2. モバイル対応
  // ============================
  const mobile = { name: 'スマホ対応', icon: '📱', items: [], score: 0, maxScore: 0 };

  const viewport = $('meta[name="viewport"]').attr('content') || '';
  if (!viewport) {
    mobile.items.push({ status: 'error', text: 'ビューポート設定がありません', advice: '飲食店検索の80%以上がスマホからです。スマホ対応は最優先事項です。viewport metaタグを追加しましょう。' });
  } else if (viewport.includes('width=device-width')) {
    mobile.items.push({ status: 'good', text: 'ビューポートが正しく設定されています', advice: '' });
    mobile.score += 15;
  } else {
    mobile.items.push({ status: 'warning', text: 'ビューポート設定が不完全です', advice: '<meta name="viewport" content="width=device-width, initial-scale=1"> を設定してください。' });
  }
  mobile.maxScore += 15;

  // レスポンシブCSS確認
  const hasMediaQuery = html.includes('@media') || $('link[media]').length > 0;
  if (hasMediaQuery) {
    mobile.items.push({ status: 'good', text: 'レスポンシブデザインが確認できます', advice: '' });
    mobile.score += 10;
  } else {
    mobile.items.push({ status: 'warning', text: 'レスポンシブデザインが確認できません', advice: 'スマホでの見やすさは集客に直結します。画面サイズに応じたレイアウト調整を実装しましょう。' });
  }
  mobile.maxScore += 10;

  // タップ可能な電話番号
  const telLinks = $('a[href^="tel:"]').length;
  if (telLinks > 0) {
    mobile.items.push({ status: 'good', text: 'タップで電話できるリンクがあります', advice: '' });
    mobile.score += 10;
  } else {
    mobile.items.push({ status: 'error', text: 'タップで電話できるリンクがありません', advice: '電話番号に tel: リンクを設定すると、スマホからワンタップで予約電話ができます。これだけで予約数が増えます。' });
  }
  mobile.maxScore += 10;

  results.categories.push(mobile);

  // ============================
  // 3. 集客・コンテンツ
  // ============================
  const content = { name: '集客力・コンテンツ', icon: '🎯', items: [], score: 0, maxScore: 0 };

  // 画像の数と最適化
  const images = $('img');
  const imageCount = images.length;
  let imagesWithAlt = 0;
  let imagesWithoutAlt = 0;
  images.each((_, img) => {
    if ($(img).attr('alt')) imagesWithAlt++;
    else imagesWithoutAlt++;
  });

  if (imageCount === 0) {
    content.items.push({ status: 'error', text: '画像がありません', advice: '料理の写真は最大の集客ツールです。メイン料理・店内・外観の写真を最低でも5枚以上掲載しましょう。プロのカメラマンに撮影してもらうと効果が倍増します。' });
  } else if (imageCount < 3) {
    content.items.push({ status: 'warning', text: `画像が${imageCount}枚しかありません`, advice: '料理写真を増やしましょう。「美味しそう」と思ってもらえる写真が来店動機の第1位です。最低5枚、理想は10枚以上。' });
  } else {
    content.items.push({ status: 'good', text: `${imageCount}枚の画像があります`, advice: '' });
    content.score += 10;
  }
  content.maxScore += 10;

  if (imagesWithoutAlt > 0) {
    content.items.push({ status: 'warning', text: `${imagesWithoutAlt}枚の画像にalt属性がありません`, advice: '画像にalt属性（代替テキスト）を追加すると、Google画像検索からの流入が増えます。「自家製パスタ ボロネーゼ」のように料理名を入れましょう。' });
  } else if (imageCount > 0) {
    content.items.push({ status: 'good', text: 'すべての画像にalt属性が設定されています', advice: '' });
    content.score += 5;
  }
  content.maxScore += 5;

  // メニュー情報
  const bodyText = $('body').text().toLowerCase();
  const hasMenu = bodyText.includes('メニュー') || bodyText.includes('menu') || bodyText.includes('料理') || bodyText.includes('コース');
  if (hasMenu) {
    content.items.push({ status: 'good', text: 'メニュー情報が確認できます', advice: '' });
    content.score += 10;
  } else {
    content.items.push({ status: 'error', text: 'メニュー情報が見つかりません', advice: 'メニューと価格の掲載は必須です。来店前に「何がいくらで食べられるか」を確認したいお客様がほとんどです。写真付きメニューが理想的です。' });
  }
  content.maxScore += 10;

  // 価格情報
  const hasPrice = bodyText.includes('円') || bodyText.includes('¥') || bodyText.includes('price') || html.includes('￥');
  if (hasPrice) {
    content.items.push({ status: 'good', text: '価格情報が掲載されています', advice: '' });
    content.score += 10;
  } else {
    content.items.push({ status: 'error', text: '価格情報が見つかりません', advice: '価格が不明だと来店のハードルが上がります。メニューに価格を明記するか、「ランチ1,000円〜」のように目安を掲載しましょう。' });
  }
  content.maxScore += 10;

  // 営業時間
  const hasHours = bodyText.includes('営業時間') || bodyText.includes('営業日') || bodyText.includes('定休') || bodyText.includes('open') || bodyText.includes('時〜') || bodyText.includes('時～');
  if (hasHours) {
    content.items.push({ status: 'good', text: '営業時間の情報があります', advice: '' });
    content.score += 10;
  } else {
    content.items.push({ status: 'error', text: '営業時間が見つかりません', advice: '営業時間・定休日は最も検索される情報の一つです。トップページの目立つ場所に掲載しましょう。' });
  }
  content.maxScore += 10;

  // アクセス・住所
  const hasAccess = bodyText.includes('アクセス') || bodyText.includes('住所') || bodyText.includes('地図') || bodyText.includes('map') || bodyText.includes('駅') || $('iframe[src*="google.com/maps"]').length > 0 || $('iframe[src*="maps.google"]').length > 0;
  if (hasAccess) {
    content.items.push({ status: 'good', text: 'アクセス情報が掲載されています', advice: '' });
    content.score += 10;
  } else {
    content.items.push({ status: 'error', text: 'アクセス・住所情報が見つかりません', advice: 'Google Mapの埋め込みと最寄り駅からの道順を掲載しましょう。「駅から徒歩○分」は来店判断に直結します。' });
  }
  content.maxScore += 10;

  // Googleマップ埋め込み
  const hasGoogleMap = $('iframe[src*="google.com/maps"]').length > 0 || $('iframe[src*="maps.google"]').length > 0;
  if (hasGoogleMap) {
    content.items.push({ status: 'good', text: 'Googleマップが埋め込まれています', advice: '' });
    content.score += 5;
  } else {
    content.items.push({ status: 'warning', text: 'Googleマップの埋め込みがありません', advice: 'Googleマップを埋め込むと、お客様が迷わず来店できます。住所だけでなくマップも表示しましょう。' });
  }
  content.maxScore += 5;

  results.categories.push(content);

  // ============================
  // 4. 予約・問い合わせ導線
  // ============================
  const conversion = { name: '予約・問い合わせ導線', icon: '📞', items: [], score: 0, maxScore: 0 };

  // 予約システム
  const hasReservation = bodyText.includes('予約') || bodyText.includes('reserve') || bodyText.includes('booking') || bodyText.includes('ご予約');
  if (hasReservation) {
    conversion.items.push({ status: 'good', text: '予約に関する情報があります', advice: '' });
    conversion.score += 10;
  } else {
    conversion.items.push({ status: 'error', text: '予約機能・情報が見つかりません', advice: 'オンライン予約機能を導入しましょう。電話予約だけではお客様を逃します。無料のGoogleで予約や、食べログ・ホットペッパーとの連携も検討してください。' });
  }
  conversion.maxScore += 10;

  // SNSリンク
  const hasSNS = {
    instagram: $('a[href*="instagram.com"]').length > 0,
    twitter: $('a[href*="twitter.com"]').length > 0 || $('a[href*="x.com"]').length > 0,
    facebook: $('a[href*="facebook.com"]').length > 0,
    line: $('a[href*="line.me"]').length > 0 || bodyText.includes('line@') || bodyText.includes('公式line'),
  };
  const snsCount = Object.values(hasSNS).filter(Boolean).length;

  if (hasSNS.instagram) {
    conversion.items.push({ status: 'good', text: 'Instagramアカウントが連携されています', advice: '' });
    conversion.score += 10;
  } else {
    conversion.items.push({ status: 'error', text: 'Instagramへのリンクがありません', advice: '飲食店にとってInstagramは最重要SNSです。料理写真を定期投稿し、HPからリンクしましょう。ハッシュタグ戦略で新規客を獲得できます。' });
  }
  conversion.maxScore += 10;

  if (hasSNS.line) {
    conversion.items.push({ status: 'good', text: 'LINE公式アカウントが連携されています', advice: '' });
    conversion.score += 10;
  } else {
    conversion.items.push({ status: 'warning', text: 'LINE公式アカウントへのリンクがありません', advice: 'LINE公式アカウントでリピーター獲得が可能です。クーポン配信やポイントカード機能で再来店率を上げましょう。' });
  }
  conversion.maxScore += 10;

  if (snsCount === 0) {
    conversion.items.push({ status: 'error', text: 'SNSリンクが一つもありません', advice: 'SNSは無料の集客ツールです。まずはInstagramから始めて、HPにリンクを設置しましょう。' });
  }

  // 問い合わせフォーム
  const hasForm = $('form').length > 0;
  const hasContactLink = $('a[href*="mailto:"]').length > 0;
  if (hasForm) {
    conversion.items.push({ status: 'good', text: 'お問い合わせフォームがあります', advice: '' });
    conversion.score += 5;
  } else if (hasContactLink) {
    conversion.items.push({ status: 'good', text: 'メールでの問い合わせが可能です', advice: '' });
    conversion.score += 3;
  } else {
    conversion.items.push({ status: 'warning', text: 'お問い合わせフォームがありません', advice: '宴会・貸切などの相談窓口として、お問い合わせフォームがあると法人需要を取り込めます。' });
  }
  conversion.maxScore += 5;

  results.categories.push(conversion);

  // ============================
  // 5. 技術・パフォーマンス
  // ============================
  const tech = { name: 'サイト技術・表示速度', icon: '⚡', items: [], score: 0, maxScore: 0 };

  // HTTPS
  if (url.startsWith('https')) {
    tech.items.push({ status: 'good', text: 'SSL（HTTPS）が有効です', advice: '' });
    tech.score += 10;
  } else {
    tech.items.push({ status: 'error', text: 'SSL（HTTPS）が無効です', advice: 'HTTPSは必須です。Googleが検索順位を下げるだけでなく、ブラウザに「安全ではないサイト」と表示されてお客様が離脱します。' });
  }
  tech.maxScore += 10;

  // ファビコン
  const hasFavicon = $('link[rel="icon"]').length > 0 || $('link[rel="shortcut icon"]').length > 0;
  if (hasFavicon) {
    tech.items.push({ status: 'good', text: 'ファビコンが設定されています', advice: '' });
    tech.score += 3;
  } else {
    tech.items.push({ status: 'warning', text: 'ファビコンが未設定です', advice: 'ブラウザのタブやブックマークに表示されるアイコンです。お店のロゴを設定しましょう。' });
  }
  tech.maxScore += 3;

  // OGP（SNSシェア時の表示）
  const hasOGP = $('meta[property="og:title"]').length > 0 || $('meta[property="og:image"]').length > 0;
  if (hasOGP) {
    tech.items.push({ status: 'good', text: 'OGPタグ（SNSシェア設定）が設定されています', advice: '' });
    tech.score += 8;
  } else {
    tech.items.push({ status: 'warning', text: 'OGPタグが未設定です', advice: 'SNSでシェアされた時に、お店の写真とタイトルが表示されるようにOGPタグを設定しましょう。口コミ効果が大幅に向上します。' });
  }
  tech.maxScore += 8;

  // HTML内のページサイズ
  const htmlSize = Buffer.byteLength(html, 'utf8');
  const htmlSizeKB = Math.round(htmlSize / 1024);
  if (htmlSizeKB > 500) {
    tech.items.push({ status: 'warning', text: `ページサイズが大きいです（${htmlSizeKB}KB）`, advice: 'ページの読み込みが遅いとお客様が離脱します。画像の圧縮やコードの最適化を行いましょう。' });
  } else {
    tech.items.push({ status: 'good', text: `ページサイズは適切です（${htmlSizeKB}KB）`, advice: '' });
    tech.score += 5;
  }
  tech.maxScore += 5;

  // 外部リソースの数
  const externalScripts = $('script[src]').length;
  const externalStyles = $('link[rel="stylesheet"]').length;
  if (externalScripts + externalStyles > 20) {
    tech.items.push({ status: 'warning', text: `外部ファイルが多いです（JS: ${externalScripts}個, CSS: ${externalStyles}個）`, advice: '読み込むファイルが多いとページ表示が遅くなります。不要なプラグインやスクリプトを削除しましょう。' });
  } else {
    tech.items.push({ status: 'good', text: '外部ファイル数は適切です', advice: '' });
    tech.score += 4;
  }
  tech.maxScore += 4;

  results.categories.push(tech);

  // ============================
  // 6. グルメサイト・外部連携
  // ============================
  const external = { name: 'グルメサイト・外部連携', icon: '🌐', items: [], score: 0, maxScore: 0 };

  const hasTabelog = $('a[href*="tabelog.com"]').length > 0;
  const hasHotpepper = $('a[href*="hotpepper"]').length > 0;
  const hasGurunavi = $('a[href*="gurunavi"]').length > 0;
  const hasRetty = $('a[href*="retty"]').length > 0;
  const hasUberEats = $('a[href*="ubereats"]').length > 0;
  const hasMenuLink = $('a[href*="menu.jp"]').length > 0 || bodyText.includes('出前館') || bodyText.includes('uber eats');

  const gourmetSites = [
    { name: '食べログ', has: hasTabelog },
    { name: 'ホットペッパー', has: hasHotpepper },
    { name: 'ぐるなび', has: hasGurunavi },
    { name: 'Retty', has: hasRetty },
  ];

  const linkedSites = gourmetSites.filter(s => s.has);
  if (linkedSites.length > 0) {
    external.items.push({ status: 'good', text: `グルメサイトへのリンクがあります（${linkedSites.map(s => s.name).join('・')}）`, advice: '' });
    external.score += 8;
  } else {
    external.items.push({ status: 'warning', text: 'グルメサイトへのリンクがありません', advice: '食べログ・ホットペッパーなどの口コミサイトへのリンクがあると信頼感が増します。高評価の場合は積極的にリンクしましょう。' });
  }
  external.maxScore += 8;

  if (hasUberEats || hasMenuLink) {
    external.items.push({ status: 'good', text: 'デリバリーサービスとの連携があります', advice: '' });
    external.score += 5;
  } else {
    external.items.push({ status: 'info', text: 'デリバリーサービスへのリンクがありません', advice: 'UberEats・出前館などのデリバリー対応があれば、リンクを設置して売上チャネルを拡大しましょう。' });
  }
  external.maxScore += 5;

  // Googleビジネスプロフィール
  const hasGBP = bodyText.includes('googleビジネス') || bodyText.includes('google business') || $('a[href*="business.google"]').length > 0 || $('a[href*="g.page"]').length > 0;
  if (hasGBP) {
    external.items.push({ status: 'good', text: 'Googleビジネスプロフィールとの連携が確認できます', advice: '' });
    external.score += 10;
  } else {
    external.items.push({ status: 'warning', text: 'Googleビジネスプロフィールへのリンクがありません', advice: 'Googleマップ検索で上位表示されるために、Googleビジネスプロフィールの最適化は必須です。口コミ管理と写真投稿を定期的に行いましょう。' });
  }
  external.maxScore += 10;

  results.categories.push(external);

  // 総合スコア計算
  let totalScore = 0;
  let totalMax = 0;
  results.categories.forEach(cat => {
    totalScore += cat.score;
    totalMax += cat.maxScore;
  });
  results.score = totalScore;
  results.maxScore = totalMax;
  results.percentage = Math.round((totalScore / totalMax) * 100);

  // 総合評価
  if (results.percentage >= 80) {
    results.grade = 'A';
    results.gradeLabel = '優秀';
    results.summary = 'HPの基本はしっかりしています。さらなる集客アップのために、細かな改善を進めましょう。';
  } else if (results.percentage >= 60) {
    results.grade = 'B';
    results.gradeLabel = '良好';
    results.summary = '基本的な部分はできていますが、改善の余地があります。特に赤い項目を優先的に対応しましょう。';
  } else if (results.percentage >= 40) {
    results.grade = 'C';
    results.gradeLabel = '要改善';
    results.summary = 'いくつかの重要な要素が不足しています。改善することで集客が大幅にアップする可能性があります。';
  } else if (results.percentage >= 20) {
    results.grade = 'D';
    results.gradeLabel = '要大幅改善';
    results.summary = '多くの改善点があります。基本的な情報の掲載とスマホ対応から始めましょう。専門家のサポートをおすすめします。';
  } else {
    results.grade = 'E';
    results.gradeLabel = '危険';
    results.summary = 'HPが集客の足を引っ張っている可能性があります。早急な改善が必要です。';
  }

  // 優先改善項目（エラーのものを抽出）
  results.priorities = [];
  results.categories.forEach(cat => {
    cat.items.forEach(item => {
      if (item.status === 'error') {
        results.priorities.push({ category: cat.name, ...item });
      }
    });
  });

  // 目標スコア（目安）：原則90点。すでに90点以上なら100点を目標にする
  // ※実績データに基づく予測ではなく、表示用の目安
  const targetPercentage = results.percentage >= 90 ? 100 : 90;
  results.potentialPercentage = targetPercentage;

  // 改善項目数
  let errorCount = 0;
  let warningCount = 0;
  results.categories.forEach(cat => {
    cat.items.forEach(item => {
      if (item.status === 'error') errorCount++;
      if (item.status === 'warning') warningCount++;
    });
  });
  results.issueCount = errorCount + warningCount;
  results.criticalCount = errorCount;

  // カテゴリ別スコア（フロント表示用：名前とパーセンテージだけ）
  results.categoryScores = results.categories.map(cat => ({
    name: cat.name,
    icon: cat.icon,
    percentage: cat.maxScore > 0 ? Math.round((cat.score / cat.maxScore) * 100) : 0,
  }));

  // 成長シミュレーション（6ヶ月間の改善推移）
  const current = results.percentage;
  const target = targetPercentage;
  results.growthTimeline = [
    { month: '現在', score: current },
    { month: '1ヶ月後', score: Math.round(current + (target - current) * 0.3) },
    { month: '2ヶ月後', score: Math.round(current + (target - current) * 0.55) },
    { month: '3ヶ月後', score: Math.round(current + (target - current) * 0.75) },
    { month: '4ヶ月後', score: Math.round(current + (target - current) * 0.85) },
    { month: '5ヶ月後', score: Math.round(current + (target - current) * 0.92) },
    { month: '6ヶ月後', score: target },
  ];

  // 詳細項目はフロントに返さない（コンサルで使う）
  delete results.categories;
  delete results.priorities;

  return results;
}

const PORT = process.env.PORT || 3456;
app.listen(PORT, () => {
  console.log(`🍽️  飲食店HP診断ツール起動: http://localhost:${PORT}`);
});
