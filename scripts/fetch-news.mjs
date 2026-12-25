import { writeFile } from 'node:fs/promises';

const FEEDS = [
  {
    section: 'AI 與科技前沿',
    query: 'OpenAI OR Anthropic OR Gemini OR Meta AI OR artificial intelligence model',
    category: 'AI 與科技前沿'
  },
  {
    section: '全球財經脈動',
    query: 'AI investment OR artificial intelligence economy OR data center energy OR semiconductor economy',
    category: '全球財經'
  },
  {
    section: '美股與全球市場焦點',
    query: 'AI stocks OR Nvidia OR Microsoft AI OR Google AI earnings OR semiconductor stocks',
    category: '市場焦點'
  }
];

const SECTION_LIMIT = 5;
const CANDIDATE_LIMIT = 15;
const URL_RESOLUTION_TIMEOUT_MS = 10_000;
const OUTPUT_PATH = new URL('../data/news.json', import.meta.url);

const payload = {
  generatedAt: new Date().toISOString(),
  source: 'Google News RSS',
  items: []
};

for (const feed of FEEDS) {
  const rss = await fetchRss(feed.query);
  const rssItems = parseItems(rss)
    .filter((item) => item.title && item.url)
    .slice(0, CANDIDATE_LIMIT);

  const parsed = [];
  for (const item of rssItems) {
    if (parsed.length >= SECTION_LIMIT) break;

    const resolvedUrl = await resolveGoogleNewsUrl(item.url);
    if (!isPublisherUrl(resolvedUrl)) {
      console.warn(`Skipping unresolved publisher URL in ${feed.section}: ${item.title}`);
      continue;
    }

    parsed.push(toBriefItem(feed, { ...item, url: resolvedUrl }, parsed.length));
  }

  payload.items.push(...parsed);
}

payload.items = dedupeByUrl(payload.items).slice(0, 15);

if (payload.items.length < 9) {
  throw new Error(`Only fetched ${payload.items.length} news items; expected at least 9.`);
}

await writeFile(OUTPUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
console.log(`Generated ${payload.items.length} Google News RSS brief items at ${payload.generatedAt}`);

async function fetchRss(query) {
  const url = new URL('https://news.google.com/rss/search');
  url.searchParams.set('q', `${query} when:2d`);
  url.searchParams.set('hl', 'zh-TW');
  url.searchParams.set('gl', 'TW');
  url.searchParams.set('ceid', 'TW:zh-Hant');

  const response = await fetch(url, {
    headers: {
      'user-agent': 'global-ai-finance-hub/1.0'
    }
  });

  if (!response.ok) {
    throw new Error(`Google News RSS failed: HTTP ${response.status}`);
  }

  return response.text();
}

function isPublisherUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && url.hostname !== 'news.google.com'
      && !value.includes('example.com')
      && !value.includes('news.google.com/rss/articles');
  } catch {
    return false;
  }
}

async function resolveGoogleNewsUrl(url) {
  if (!url.includes('news.google.com/rss/articles/')) {
    return url;
  }

  try {
    const articlePage = await fetch(url, {
      signal: AbortSignal.timeout(URL_RESOLUTION_TIMEOUT_MS),
      headers: {
        'user-agent': 'global-ai-finance-hub/1.0'
      }
    });

    if (!articlePage.ok) {
      return url;
    }

    const html = await articlePage.text();
    const id = readAttribute(html, 'data-n-a-id');
    const timestamp = readAttribute(html, 'data-n-a-ts');
    const signature = readAttribute(html, 'data-n-a-sg');

    if (!id || !timestamp || !signature) {
      return url;
    }

    const resolved = await fetchGoogleNewsResolvedUrl(id, timestamp, signature);
    return resolved || url;
  } catch {
    return url;
  }
}

async function fetchGoogleNewsResolvedUrl(id, timestamp, signature) {
  const endpoint = new URL('https://news.google.com/_/DotsSplashUi/data/batchexecute');
  endpoint.searchParams.set('rpcids', 'Fbv4je');

  const requestPayload = [
    'garturlreq',
    [
      [
        'en-US',
        'US',
        ['FINANCE_TOP_INDICES', 'WEB_TEST_1_0_0'],
        null,
        null,
        1,
        1,
        'US:en',
        null,
        180,
        null,
        null,
        null,
        null,
        null,
        0,
        null,
        null,
        [1608992183, 723341000]
      ],
      'en-US',
      'US',
      1,
      [2, 3, 4, 8],
      1,
      0,
      '655000234',
      0,
      0,
      null,
      0
    ],
    id,
    Number(timestamp),
    signature
  ];
  const rpcPayload = [[['Fbv4je', JSON.stringify(requestPayload), null, 'generic']]];
  const body = `f.req=${encodeURIComponent(JSON.stringify(rpcPayload))}`;

  const response = await fetch(endpoint, {
    signal: AbortSignal.timeout(URL_RESOLUTION_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'user-agent': 'global-ai-finance-hub/1.0'
    },
    body
  });

  if (!response.ok) {
    return '';
  }

  const text = await response.text();
  const match = text.match(/\\"garturlres\\",\\"(https?:[^\\"]+)/);
  return match ? decodeEscapedJsonString(match[1]) : '';
}

function readAttribute(html, name) {
  const match = html.match(new RegExp(`${name}="([^"]+)"`));
  return match?.[1] || '';
}

function decodeEscapedJsonString(value) {
  return value
    .replace(/\\u003d/g, '=')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/');
}

function parseItems(xml) {
  const itemMatches = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];

  return itemMatches.map((match) => {
    const itemXml = match[1];
    const title = decodeXml(readTag(itemXml, 'title'));
    const url = decodeXml(readTag(itemXml, 'link'));
    const publishedAt = new Date(readTag(itemXml, 'pubDate')).toISOString();
    const source = decodeXml(readSource(itemXml)) || hostName(url);
    const description = stripHtml(decodeXml(readTag(itemXml, 'description')));

    return {
      title: cleanGoogleTitle(title),
      url,
      publishedAt,
      source,
      description
    };
  });
}

function toBriefItem(feed, item, index) {
  const originalTitle = item.title;
  const translatedTitle = translateTitleToZhHant(originalTitle);
  const translationNote = isLikelyEnglish(originalTitle)
    ? '系統翻譯，請以原文為準'
    : '原文為中文或 RSS 已提供中文標題';
  const subject = inferSubject(translatedTitle);
  const tags = inferTags(feed, `${originalTitle} ${translatedTitle}`);

  return {
    id: `${slug(feed.section)}-${index + 1}`,
    section: feed.section,
    subject,
    title: translatedTitle,
    originalTitle,
    translatedTitle,
    translationNote,
    category: inferCategory(feed, `${originalTitle} ${translatedTitle}`),
    source: item.source,
    publishedAt: item.publishedAt,
    fact: `${item.source} 報導：${translatedTitle}`,
    inference: buildInference(feed.section, translatedTitle, item.description),
    hypothesis: buildHypothesis(feed.section, `${originalTitle} ${translatedTitle}`),
    tags,
    url: item.url
  };
}

function translateTitleToZhHant(title) {
  const normalized = title.replace(/\s+/g, ' ').trim();

  if (!isLikelyEnglish(normalized)) {
    return normalized;
  }

  const replacements = [
    [/\bArtificial Intelligence\b/gi, '人工智慧'],
    [/\bAI\b/g, 'AI'],
    [/\bdata centers?\b/gi, '資料中心'],
    [/\bsemiconductors?\b/gi, '半導體'],
    [/\bchipmakers?\b/gi, '晶片製造商'],
    [/\bchip stocks?\b/gi, '晶片股'],
    [/\bstocks?\b/gi, '股票'],
    [/\bshares?\b/gi, '股價'],
    [/\bearnings\b/gi, '財報'],
    [/\binvestment\b/gi, '投資'],
    [/\bcapital spending\b/gi, '資本支出'],
    [/\bpricing pressure\b/gi, '價格壓力'],
    [/\boverbought\b/gi, '超買'],
    [/\bmarket\b/gi, '市場'],
    [/\beconomy\b/gi, '經濟'],
    [/\bcloud\b/gi, '雲端'],
    [/\benergy\b/gi, '能源'],
    [/\bdemand\b/gi, '需求'],
    [/\bbacklash\b/gi, '反彈聲浪'],
    [/\bboom\b/gi, '熱潮'],
    [/\brisks?\b/gi, '風險'],
    [/\bresilience\b/gi, '韌性'],
    [/\bbargains?\b/gi, '便宜標的'],
    [/\bpowering\b/gi, '推動'],
    [/\bhigher\b/gi, '走高'],
    [/\bslows?\b/gi, '放緩'],
    [/\bdraining funds\b/gi, '抽走資金'],
    [/\bcrypto market\b/gi, '加密貨幣市場'],
    [/\bcapital flows?\b/gi, '資金流向'],
    [/\btruth behind\b/gi, '背後真相'],
    [/\bnew group\b/gi, '新一批'],
    [/\bS&P 500\b/gi, '標普 500'],
    [/\bMorgan Stanley\b/g, '摩根士丹利'],
    [/\bBarron'?s\b/gi, 'Barron’s'],
    [/\bCommerzbank\b/g, '德國商業銀行'],
    [/\bNvidia\b/gi, '輝達'],
    [/\bMicrosoft\b/g, '微軟'],
    [/\bGoogle\b/g, 'Google'],
    [/\bMeta\b/g, 'Meta'],
    [/\bOpenAI\b/g, 'OpenAI'],
    [/\bApple\b/g, '蘋果']
  ];

  let translated = normalized;
  for (const [pattern, value] of replacements) {
    translated = translated.replace(pattern, value);
  }

  const hasChinese = /[\u4e00-\u9fff]/.test(translated);
  if (!hasChinese) {
    return `AI 財經快訊：${normalized}`;
  }

  return translated
    .replace(/\s+--\s+/g, ' — ')
    .replace(/\s+-\s+/g, ' — ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyEnglish(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  return latin >= 12 && latin > cjk;
}

function readTag(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  return match?.[1]?.trim() || '';
}

function readSource(xml) {
  const match = xml.match(/<source[^>]*>([\s\S]*?)<\/source>/);
  return match?.[1]?.trim() || '';
}

function decodeXml(value) {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripHtml(value) {
  return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanGoogleTitle(title) {
  return title.replace(/\s+-\s+[^-]+$/u, '').trim();
}

function hostName(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Google News';
  }
}

function inferSubject(title) {
  const candidates = ['OpenAI', 'Anthropic', 'Google', 'Apple', 'Meta', 'Microsoft', 'Nvidia', 'NVIDIA', 'Amazon', 'Tesla', 'TSMC', 'IMF', 'Fed'];
  return candidates.find((name) => title.toLowerCase().includes(name.toLowerCase())) || title.split(/[：:,-]/u)[0].slice(0, 28);
}

function inferCategory(feed, title) {
  const lower = title.toLowerCase();

  if (lower.includes('stock') || lower.includes('shares') || lower.includes('earnings')) return '市場焦點';
  if (lower.includes('chip') || lower.includes('nvidia') || lower.includes('semiconductor')) return 'AI 晶片';
  if (lower.includes('regulation') || lower.includes('law') || lower.includes('policy')) return 'AI 監管';
  if (lower.includes('data center') || lower.includes('cloud')) return '雲端基礎設施';
  if (lower.includes('model') || lower.includes('openai') || lower.includes('anthropic') || lower.includes('gemini')) return '前沿模型';

  return feed.category;
}

function inferTags(feed, title) {
  const tags = new Set([feed.category]);
  const dictionary = ['OpenAI', 'Anthropic', 'Google', 'Apple', 'Meta', 'Microsoft', 'Nvidia', 'AI', 'data center', 'semiconductor', 'earnings', 'stocks', 'cloud'];

  for (const tag of dictionary) {
    if (title.toLowerCase().includes(tag.toLowerCase())) {
      tags.add(tag);
    }
  }

  return [...tags].slice(0, 5);
}

function buildInference(section, title, description) {
  const context = description || title;

  if (section === 'AI 與科技前沿') {
    return `這則消息顯示 AI 技術競爭仍集中在模型能力、產品整合與企業導入速度；${trimSentence(context)}。`;
  }

  if (section === '全球財經脈動') {
    return `這則消息反映 AI 已成為總體經濟、能源、半導體與資本支出的共同變數；${trimSentence(context)}。`;
  }

  return `這則消息代表市場資金仍把 AI 收入、算力供給與科技股獲利視為評價核心；${trimSentence(context)}。`;
}

function buildHypothesis(section, title) {
  const lower = title.toLowerCase();

  if (section === 'AI 與科技前沿') {
    return lower.includes('open') || lower.includes('model')
      ? '若新模型或新平台能轉化為清楚的企業使用案例，AI 軟體與雲端服務的付費滲透率可能繼續提高。'
      : '若產品體驗能明顯降低使用門檻，AI 應用將更快從試點走向日常工作流程。';
  }

  if (section === '全球財經脈動') {
    return '若 AI 投資循環維持強度，半導體、資料中心與能源基礎設施可能持續支撐全球成長預期。';
  }

  return '若企業財報能證明 AI 支出正在轉化為收入與利潤，科技股估值仍有機會維持溢價。';
}

function trimSentence(value) {
  return value.replace(/\s+/g, ' ').slice(0, 120).trim();
}

function dedupeByUrl(items) {
  const seen = new Set();

  return items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
}

function slug(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5-]/g, '');
}
