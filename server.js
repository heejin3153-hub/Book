require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const path = require('path');
const crypto = require('crypto');
const { Jimp } = require('jimp');

const app = express();
const PORT = process.env.PORT || 3000;
// 알라딘 OpenAPI가 2026-10-30부로 완전히 종료되어(errorCode 999) 대체 API로 교체함.
// 네이버 책검색도 2026-07-31부로 신규 발급이 끊겨서(개발자센터에 '검색' 메뉴 자체가
// 사라짐 - 쇼핑/책/전문자료 검색은 API HUB로도 이관 안 되고 그냥 종료됨) 책 검색은
// 카카오 책검색 API로 교체함. 페이지 수 조회는 국립중앙도서관 쪽 API들(소장자료 검색
// Open API, 서지정보유통지원시스템 seoji)이 가입 절차가 복잡하거나 원하는 필드(PAGE)가
// 없거나 해서, 가입 없이 바로 쓸 수 있는 Google Books API(ISBN 조회)로 교체함.
// 다들 Aladin만큼 정보가 풍부하진 않아서(카테고리/부제/줄거리/책속에서/실측 책 크기(mm)
// 정보가 없음) 관련 기능은 값이 없으면 조용히 생략되도록 처리되어 있음.
const KAKAO_REST_API_KEY = process.env.KAKAO_REST_API_KEY;
const GOOGLE_BOOKS_API_KEY = process.env.GOOGLE_BOOKS_API_KEY;
const YES24_API_KEY = process.env.YES24_API_KEY;

// index.html은 배포할 때마다 바뀌는데, 특히 iOS Safari(홈화면 웹앱 포함)가
// 캐시를 꽤 오래 들고 있어서 새로 배포해도 새로고침해도 예전 화면이 계속
// 보이는 경우가 있었음 - HTML은 매번 서버에 재검증하도록 강제함(304는 여전히
// 빠르게 받으니 매번 전체를 다시 받는 건 아님)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));
app.use(express.json());

// 외부 API가 응답을 안 주고 멈추면 요청이 영영 안 끝나버려서(결국 클라이언트도 멈춤)
// 모든 외부 fetch에 공통 타임아웃을 둠 - 타임아웃 나면 평소 네트워크 오류와 동일하게
// 처리되도록(각 호출부의 기존 catch에서 그대로 폴백) AbortError를 그냥 던짐
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// 책 검색 API (카카오 책검색)
app.get('/api/search', async (req, res) => {
  const { query } = req.query;

  if (!query) {
    return res.status(400).json({ error: '검색어를 입력해주세요.' });
  }

  if (!KAKAO_REST_API_KEY) {
    return res.status(500).json({
      error: 'KAKAO_REST_API_KEY가 설정되지 않았습니다. .env 파일을 확인해주세요.'
    });
  }

  try {
    const url = `https://dapi.kakao.com/v3/search/book?query=${encodeURIComponent(query)}&size=20`;
    const response = await fetchWithTimeout(url, {
      headers: { Authorization: `KakaoAK ${KAKAO_REST_API_KEY}` }
    });
    const data = await response.json();

    if (data.errorType) {
      console.error('카카오 검색 API 오류:', data.errorType, data.message);
      return res.status(502).json({ error: `카카오 API 오류: ${data.message || data.errorType}` });
    }

    if (!data.documents) {
      return res.json({ books: [] });
    }

    // ISBN이 있어야 이후 상세조회(페이지 수 등)가 가능해서, ISBN 없는 결과는 제외
    const books = data.documents.map(item => {
      const isbns = (item.isbn || '').trim().split(/\s+/).filter(Boolean);
      const isbn13 = isbns.find(n => n.length === 13) || isbns[isbns.length - 1] || '';
      return {
        title: item.title,
        author: (item.authors || []).join(', '),
        isbn: isbn13,
        publisher: item.publisher,
        pubDate: (item.datetime || '').slice(0, 10),
        cover: item.thumbnail,
        itemId: isbn13,
        categoryName: ''
      };
    }).filter(b => b.isbn);

    res.json({ books });
  } catch (error) {
    console.error('검색 오류:', error);
    res.status(500).json({ error: '검색 중 오류가 발생했습니다.' });
  }
});

// 예스24 상세조회(detail=Y)로 페이지 수를 가져옴 - 책등 사진 조회에 쓰던 것과 같은 키.
// itemList에 detail=Y를 줘도 되지만 itemDetail이 ISBN 단건 조회용으로 더 정확함.
// 응답 包装이 {success,message,data:{meta,items:[...],currentPage,pageSize,totalCount,
// errorCode}} 형태로, 단건 조회도 목록과 동일하게 items 배열(길이 1)로 옴 - ?debug=1로
// 실제 호출해서 확인함(이전엔 문서만 보고 data.data가 바로 아이템인 줄 알았던 게 버그였음 -
// NO_PAGES_FIELD로 항상 실패하고 조용히 구글북스로만 넘어가고 있었음)
async function fetchYes24Pages(isbn) {
  if (!YES24_API_KEY) return { pages: null, reason: 'NO_API_KEY', raw: null, item: null };
  try {
    const url = `https://apis.yes24.com/v1/goods/itemDetail?searchType=ISBN13&query=${encodeURIComponent(isbn)}&detail=Y`;
    const r = await fetchWithTimeout(url, { headers: { 'X-Api-Key': YES24_API_KEY } });
    const json = await r.json();
    if (!json || json.success === false) return { pages: null, reason: 'API_NOT_SUCCESS', raw: json, item: null };
    const item = (json.data && json.data.items && json.data.items[0]) || null;
    if (!item) return { pages: null, reason: 'NO_ITEM_IN_RESPONSE', raw: json, item: null };
    const pages = Number(item.pages);
    // item 자체는 페이지 수가 없어도(절판/품절 등) 분야(카테고리) 정보는 들어있을 수
    // 있어서, pages가 없는 경우에도 item은 그대로 돌려줘서 호출부가 카테고리만이라도 쓸 수 있게 함
    if (!(pages > 0)) return { pages: null, reason: 'NO_PAGES_FIELD', raw: json, item };
    return { pages, publisher: item.publisher || '', reason: null, raw: json, item };
  } catch (error) {
    console.error('예스24 상세조회 오류:', error.message);
    return { pages: null, reason: 'FETCH_ERROR: ' + error.message, raw: null, item: null };
  }
}

// 예스24 상세조회 응답의 분야/카테고리 필드명이 공식 문서에 명확히 안 나와 있어서,
// 실제 운영 중 나타날 수 있는 여러 후보 필드명을 순서대로 확인함(문자열/배열 모두 대응).
// 어떤 필드로 들어왔는지는 ?debug=1 응답의 _debug.yes24.item으로 직접 확인 가능함
function extractYes24Category(item) {
  if (!item) return '';
  // 실제 응답(?debug=1로 확인)에서 분야는 goodsSortNm 필드로 내려옴
  // (예: "국내도서-소설/시/희곡") - '-'는 대분류/소분류 구분자라 categoryToTags()가
  // 쓰는 '>' 구분자로 바꾸고, '/'는 "여러 장르가 묶인 분류"를 가리내는 의미라
  // categoryToTags()의 하위 분류 처리를 위해 그대로 둠
  if (typeof item.goodsSortNm === 'string' && item.goodsSortNm.trim()) {
    return item.goodsSortNm.trim().replace(/\s*-\s*/g, '>');
  }
  // goodsSortNm이 없는 경우를 대비한 보조 후보들(실제 확인되진 않았지만 혹시 몰라 남겨둠)
  const candidates = [
    item.categoryName, item.category, item.categories, item.subject,
    item.saleCtgr, item.saleCtgryName, item.ctgryNm, item.categoryNm, item.adultCategoryName
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (Array.isArray(c)) {
      const joined = c.filter(Boolean).join('>');
      if (joined) return joined;
    } else if (typeof c === 'string' && c.trim()) {
      return c.trim().replace(/\s*,\s*/g, '>');
    }
  }
  return '';
}

function extractGoogleBooksCategory(info) {
  if (!info || !Array.isArray(info.categories) || info.categories.length === 0) return '';
  return info.categories.filter(Boolean).join('>');
}

// 알라딘 오픈API는 폐쇄됐지만 상품 상세 "페이지"(HTML) 자체는 여전히 공개돼 있고,
// 예스24(goodsSortNm)보다 훨씬 구체적인 분류를 JSON-LD(schema.org 구조화 데이터)의
// genre 필드로 그대로 노출하고 있음(예: "과학소설(SF), 세계의 문학, 중국소설"). 페이지
// HTML 구조가 바뀌면 깨질 수 있는 스크래핑이라 모든 실패는 조용히 빈 값으로 처리하고
// 호출부가 예스24 분류로 폴백하게 함
async function fetchAladinGenre(isbn) {
  try {
    const url = `https://www.aladin.co.kr/shop/wproduct.aspx?ISBN=${encodeURIComponent(isbn)}`;
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
    }, 4000);
    if (!res.ok) return '';
    const html = await res.text();

    // 1차: JSON-LD의 genre 필드 (가장 신뢰도 높음)
    const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of ldMatches) {
      try {
        const data = JSON.parse(m[1].trim());
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (!item) continue;
          if (typeof item.genre === 'string' && item.genre.trim()) {
            return item.genre.split(',').map(s => s.trim()).filter(Boolean).join('>');
          }
          if (Array.isArray(item.genre) && item.genre.length) {
            return item.genre.map(s => String(s).trim()).filter(Boolean).join('>');
          }
        }
      } catch (e) { /* 이 JSON-LD 블록이 파싱 안 돼도 다음 블록을 계속 시도함 */ }
    }

    // 2차 폴백: <ul id="ulCategory"> 안의 분류 경로
    const ulMatch = html.match(/<ul[^>]*id=["']ulCategory["'][^>]*>([\s\S]*?)<\/ul>/i);
    if (ulMatch) {
      const liTexts = [...ulMatch[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
        .map(li => li[1].replace(/<[^>]+>/g, '').trim())
        .filter(Boolean);
      if (liTexts.length) return liTexts.join('>');
    }
    return '';
  } catch (error) {
    console.error('알라딘 장르 조회 오류:', error.message);
    return '';
  }
}

// 예스24 상세조회 item.contentDetail.bookIntroduction은 <b> 같은 HTML 태그와 \r\n이
// 섞여 있는데, 화면 쪽은 이 값을 escapeHtml()로 이스케이프한 뒤 CSS white-space:pre-line
// 으로 보여주는 순수 텍스트 취급이라(마크업을 실제로 렌더링하지 않음), 태그를 그대로
// 두면 "<b>"가 글자 그대로 보임 - 태그는 제거하고 줄바꿈만 \n으로 통일함
function cleanYes24Intro(html) {
  if (!html) return '';
  return html.replace(/<[^>]+>/g, '').replace(/\r\n/g, '\n').trim();
}

// 책 상세 정보(주로 페이지 수) 조회 API - 예스24(detail=Y)를 먼저 시도하고, 페이지 수를
// 못 찾으면 Google Books API로 ISBN 조회해서 보완함
// :itemId 자리에는 /api/search가 돌려준 isbn13이 들어옴(예전 알라딘 itemId와 이름만 같음)
app.get('/api/detail/:itemId', async (req, res) => {
  const isbn = req.params.itemId;
  // ?debug=1 을 붙이면 예스24/구글북스가 왜 실패했는지(원본 응답 포함) 같이 돌려줌 -
  // 브라우저에서 /api/detail/{isbn}?debug=1 로 직접 열어서 확인하는 용도(임시 진단용).
  // 원본 응답(raw)에 민감한 내용은 없지만 운영 환경에서까지 누구나 열어볼 수 있게 둘
  // 이유는 없어서 NODE_ENV=production이면 무시함(카테고리 필드명 진단은 끝남 - goodsSortNm)
  const debug = req.query.debug === '1' && process.env.NODE_ENV !== 'production';

  const empty = {
    pages: 0, cover: '', isbn, publisher: '', categoryName: '',
    depthMm: null, heightMm: null, widthMm: null,
    subTitle: '', originalTitle: '', fullDescription: '', story: '', phraseList: []
  };

  // 페이지 수(예스24)와 장르(알라딘 페이지 스크래핑)는 서로 독립적이라 동시에 조회함
  const [yes24, aladinGenre] = await Promise.all([fetchYes24Pages(isbn), fetchAladinGenre(isbn)]);
  // 알라딘 페이지 쪽이 예스24(goodsSortNm, "국내도서-소설/시/희곡" 정도로 뭉뚱그려짐)보다
  // 훨씬 구체적인 분류를 주므로 우선 사용하고, 실패/빈 값일 때만 예스24로 폴백함
  let categoryName = aladinGenre || extractYes24Category(yes24.item);

  if (yes24.pages) {
    // 페이지 수는 예스24에서 구했지만 분야(카테고리)가 없으면, 구글북스에 한 번 더
    // 물어서 카테고리만 보완함(페이지 수 조회는 이미 끝났으니 조금 늦어져도 괜찮음)
    if (!categoryName && GOOGLE_BOOKS_API_KEY) {
      try {
        const gUrl = `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(isbn)}&country=KR&key=${GOOGLE_BOOKS_API_KEY}`;
        const gRes = await fetchWithTimeout(gUrl);
        const gData = await gRes.json();
        const gItem = (gData.items || [])[0];
        if (gItem) categoryName = extractGoogleBooksCategory(gItem.volumeInfo || {});
      } catch (e) {
        console.error('카테고리 보완용 구글북스 조회 오류:', e.message);
      }
    }
    const result = {
      ...empty,
      pages: yes24.pages,
      publisher: yes24.publisher || '',
      categoryName,
      fullDescription: cleanYes24Intro(yes24.item && yes24.item.contentDetail && yes24.item.contentDetail.bookIntroduction)
    };
    return res.json(debug ? { ...result, _debug: { yes24, aladinGenre } } : result);
  }

  // 구글북스 키 없이 호출하면 일일 할당량이 0이라 전부 429로 막힘(책이 있고 없고와
  // 무관하게 전멸) - GOOGLE_BOOKS_API_KEY 필수. 또한 서버가 있는 지역을 구글이
  // 특정 못 하면 "Cannot determine user location" 403이 나서 country=KR을 같이 넘겨줌
  if (!GOOGLE_BOOKS_API_KEY) {
    console.error('GOOGLE_BOOKS_API_KEY가 설정되지 않았습니다 - 예스24에 없으면 페이지 수 조회가 실패합니다.');
    return res.json(debug ? { ...empty, categoryName, _debug: { aladinGenre, yes24, googleBooks: 'NO_API_KEY' } } : { ...empty, categoryName });
  }

  try {
    const url = `https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(isbn)}&country=KR&key=${GOOGLE_BOOKS_API_KEY}`;

    const response = await fetchWithTimeout(url);
    const data = await response.json();

    if (data.error) {
      console.error('구글북스 API 오류:', data.error.code, data.error.message);
      return res.json(debug ? { ...empty, categoryName, _debug: { aladinGenre, yes24, googleBooks: data } } : { ...empty, categoryName });
    }

    const item = (data.items || [])[0];

    if (!item) {
      // 못 찾아도 치명적이진 않음 - 검색 결과에서 가져온 기본 정보로 책을 추가할 순 있어서 빈 값으로 응답
      return res.json(debug ? { ...empty, categoryName, _debug: { aladinGenre, yes24, googleBooks: data } } : { ...empty, categoryName });
    }

    const info = item.volumeInfo || {};
    categoryName = categoryName || extractGoogleBooksCategory(info);

    const result = {
      ...empty,
      title: info.title || '',
      author: (info.authors || []).join(', '),
      pages: info.pageCount || 0,
      // 표지는 일부러 비워둠 - 구글북스 표지는 한국 책의 경우 품질이 떨어지거나 없는
      // 경우가 많아서, 검색 결과(카카오)에서 이미 가져온 표지를 덮어쓰지 않게 함
      cover: '',
      isbn,
      publisher: info.publisher || '',
      categoryName,
      // Google Books는 실측 책 두께(mm)·부제/원제/줄거리/책속에서를 제공하지 않음
      fullDescription: info.description || ''
    };
    res.json(debug ? { ...result, _debug: { aladinGenre, yes24, googleBooks: { pageCount: info.pageCount } } } : result);
  } catch (error) {
    console.error('상세 조회 오류:', error);
    res.json(debug ? { ...empty, categoryName, _debug: { aladinGenre, yes24, googleBooksError: error.message } } : { ...empty, categoryName });
  }
});

// 예스24 검색 결과 중 "도서" 항목만 대상으로, 제목(+저자)이 그럴듯하게 일치하는 걸 고름
// (ISBN이 정확히 안 맞는 경우 - 판본이 다르거나 절판 등 - 를 위한 느슨한 폴백 매칭)
function pickBestYes24Match(items, title, author) {
  const books = (items || []).filter(it => it.goodsType === '도서');
  if (books.length === 0) return null;
  const normalize = s => (s || '').replace(/[\s():,.'"『』「」\-]/g, '').toLowerCase();
  const nTitle = normalize(title);
  if (!nTitle) return null;
  const titleMatches = books.filter(it => {
    const nItemTitle = normalize(it.title);
    return nItemTitle && (nItemTitle.includes(nTitle) || nTitle.includes(nItemTitle));
  });
  if (titleMatches.length === 0) return null;
  const firstAuthorName = (author || '').split(/[,\/]/)[0].replace(/\(.*?\)/g, '').trim();
  if (firstAuthorName) {
    const withAuthor = titleMatches.find(it => (it.author || '').includes(firstAuthorName));
    if (withAuthor) return withAuthor;
  }
  return titleMatches[0];
}

// 예스24는 책등 사진이 없는 상품도 404 대신 "이미지 준비중" 같은 안내용 대체 이미지를 200으로 내려줌.
// 용량이나 가로세로 비율로는 구분이 안 돼서(안내 이미지도 요청 크기에 맞춰 늘어남),
// 존재할 수 없는 상품번호로 한 번 요청해서 그 "안내 이미지" 원본 자체를 해시로 저장해두고,
// 이후 모든 응답을 그 해시와 정확히 비교해서 완전히 똑같으면 안내 이미지로 판단함.
let placeholderHashPromise = null;
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function getPlaceholderHash() {
  if (!placeholderHashPromise) {
    placeholderHashPromise = (async () => {
      try {
        const res = await fetchWithTimeout('https://image.yes24.com/goods/999999999999/SIDE/XL');
        if (!res.ok) { placeholderHashPromise = null; return null; }
        const buf = await res.buffer();
        const hash = sha256(buf);
        console.log(`[yes24-spine] placeholder 기준 확보: ${buf.length} bytes, hash ${hash}`);
        return hash;
      } catch (e) {
        console.error('[yes24-spine] placeholder 기준 확보 실패:', e.message);
        // null을 그대로 캐싱해버리면 한 번 실패(네트워크 끊김 등)로 끝이라 이후 요청도
        // 전부 placeholderHash=null로 비교를 건너뛰게 됨 - 다음 요청에서 다시 시도하도록 리셋
        placeholderHashPromise = null;
        return null;
      }
    })();
  }
  return placeholderHashPromise;
}
// 안내 이미지가 하나만 있는 게 아니었음 - 없는 상품번호로 받은 것과, 실제 있는 상품인데
// 책등 사진만 없는 경우 받는 안내 이미지가 서로 달라서(또는 CDN이 매번 살짝 다르게
// 재인코딩해서) 해시가 정확히 일치하지 않는 경우가 있었음. 그래서 해시 일치 여부와
// 별개로, 이미지 대부분이 거의 흰 배경인지(안내 이미지 특유의 "거의 빈 캔버스에 작은
// 안내 문구"인지)도 함께 확인해서 이중으로 걸러냄.
async function analyzeBlankness(buf) {
  try {
    const img = await Jimp.read(buf);
    // 32로 올려서(기존 24) 가늘게 들어간 제목 글씨/장식선 같은 디테일이 축소 과정에서
    // 더 쉽게 뭉개져 사라지는 일을 줄임 - 흰 비율이 실제보다 더 높게 나오는 오판 원인 중 하나였음
    const SAMPLE = 32;
    const small = img.clone().resize({ w: SAMPLE, h: SAMPLE });
    let white = 0, total = 0;
    small.scan(0, 0, small.bitmap.width, small.bitmap.height, function (x, y, idx) {
      const r = this.bitmap.data[idx], g = this.bitmap.data[idx + 1], b = this.bitmap.data[idx + 2];
      total++;
      if (r > 245 && g > 245 && b > 245) white++;
    });
    return { decoded: true, ratio: total > 0 ? white / total : null, width: img.bitmap.width, height: img.bitmap.height };
  } catch (e) {
    return { decoded: false, error: e.message };
  }
}
// 예스24 안내 이미지는 정사각형에 가까운 캔버스 한가운데 작은 문구만 있는 모양이라
// 거의 새하얌(흰 비율이 매우 높음). 반면 실제 책등 사진은 세로로 길쭉한데(width가
// height보다 뚜렷이 작음), 흰색·아이보리 배경의 미니멀한 표지가 24px 축소 과정에서
// 우연히 0.9를 넘기는 경우가 있었음 - 그래서 "진짜 책등처럼 길쭉한 비율"이면 더 엄격한
// 기준(0.95)을, 그렇지 않은(안내 이미지일 가능성이 더 높은) 비율이면 기존 기준(0.9)을 적용함
function isMostlyBlank(info) {
  if (!info || !info.decoded || info.ratio === null) return false;
  const looksLikeSpineShape = info.width > 0 && info.height > 0 && info.width < info.height * 0.7;
  const threshold = looksLikeSpineShape ? 0.95 : 0.9;
  return info.ratio > threshold;
}
// debugInfo를 넘기면(디버깅용) 판정 근거(바이트 수/해시/흰색 비율 등)를 그 객체에 채워 넣음
async function isLikelyRealSpineImage(url, debugInfo) {
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) { if (debugInfo) debugInfo.httpStatus = res.status; return false; }
    const buf = await res.buffer();
    const hash = sha256(buf);
    const placeholderHash = await getPlaceholderHash();
    const isPlaceholder = placeholderHash && hash === placeholderHash;
    const blank = isPlaceholder ? null : await analyzeBlankness(buf);
    const isBlank = !isPlaceholder && isMostlyBlank(blank);
    if (debugInfo) {
      debugInfo.bytes = buf.length; debugInfo.hash = hash;
      debugInfo.isPlaceholderHash = isPlaceholder; debugInfo.blank = blank; debugInfo.rejected = isPlaceholder || isBlank;
    }
    console.log(`[yes24-spine] ${url} -> ${buf.length} bytes, hash ${hash.slice(0, 12)}${isPlaceholder ? ' (PLACEHOLDER-HASH)' : ''}${blank && blank.decoded ? ` whiteRatio=${blank.ratio.toFixed(3)}` : ''}${blank && !blank.decoded ? ` (디코딩 실패: ${blank.error})` : ''}${isBlank ? ' (BLANK-LIKE)' : ''}`);
    return !isPlaceholder && !isBlank;
  } catch (e) {
    if (debugInfo) debugInfo.error = e.message;
    return true; // 확인 자체가 실패하면 과도하게 걸러내지 않고 일단 있는 걸로 취급
  }
}

// 예스24 책등(SIDE) 이미지 조회 - ISBN으로 먼저 찾고, 안 되면 제목+저자로 재검색해서 비슷한 책을 찾음
app.get('/api/yes24-spine', async (req, res) => {
  const { isbn, title, author, debug: debugParam } = req.query;
  // _debug와 동일하게 운영 환경에서는 진단 응답(원본 raw 포함)을 열어주지 않음
  const debug = debugParam === '1' && process.env.NODE_ENV !== 'production';
  if (!isbn) return res.status(400).json({ error: 'isbn이 필요합니다.' });
  if (!YES24_API_KEY) return res.json({ spineUrl: null }); // 키 미설정 시 조용히 폴백(기존 표지 흐림 방식)

  try {
    const isbnUrl = `https://apis.yes24.com/v1/goods/itemList?query=${encodeURIComponent(isbn)}`;
    const isbnResponse = await fetchWithTimeout(isbnUrl, { headers: { 'X-Api-Key': YES24_API_KEY } });
    const isbnData = await isbnResponse.json();
    const isbnItems = (isbnData.data && isbnData.data.items) || [];
    let match = isbnItems.find(it => it.isbn13 === isbn) || null;

    if (!match && title) {
      const titleUrl = `https://apis.yes24.com/v1/goods/itemList?query=${encodeURIComponent(title)}`;
      const titleResponse = await fetchWithTimeout(titleUrl, { headers: { 'X-Api-Key': YES24_API_KEY } });
      const titleData = await titleResponse.json();
      const titleItems = (titleData.data && titleData.data.items) || [];
      match = pickBestYes24Match(titleItems, title, author);
    }

    if (!match) return res.json({ spineUrl: null });
    const spineUrl = `https://image.yes24.com/goods/${match.itemId}/SIDE/XL`;
    // ?debug=1이면 "이미지 준비중" 판정 근거(바이트 수/해시/흰색 비율 등)를 그대로 내려줌 -
    // 실제 안내 이미지가 왜 안 걸러지는지 값을 직접 보고 임계값을 맞추기 위한 임시 진단용
    const debugInfo = debug ? {} : null;
    const ok = await isLikelyRealSpineImage(spineUrl, debugInfo);
    if (debug) return res.json({ spineUrl: ok ? spineUrl : null, itemId: match.itemId, rawUrl: spineUrl, debug: debugInfo });
    if (!ok) return res.json({ spineUrl: null });
    res.json({ spineUrl, itemId: match.itemId });
  } catch (error) {
    console.error('예스24 책등 조회 오류:', error);
    res.json({ spineUrl: null }); // 실패해도 기존 표지 흐림 방식으로 자연스럽게 폴백
  }
});

// 표지 이미지 프록시 - 캔버스(이미지 카드 생성)에서 CORS 제약 없이 그릴 수 있도록 서버가 대신 가져옴
app.get('/api/image-proxy', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send('url이 필요합니다.');

  try {
    const parsed = new URL(url);
    const allowedHosts = ['image.aladin.co.kr', 'www.aladin.co.kr', 'image1.aladin.co.kr', 'image2.aladin.co.kr', 'image3.aladin.co.kr', 'image4.aladin.co.kr', 'image.yes24.com'];
    // search1.daumcdn.net / search1.kakaocdn.net 등 카카오 책검색 표지 이미지 CDN
    const isAllowed = allowedHosts.some(h => parsed.hostname === h) || parsed.hostname.endsWith('.aladin.co.kr') || parsed.hostname.endsWith('.yes24.com') || parsed.hostname.endsWith('.daumcdn.net') || parsed.hostname.endsWith('.kakaocdn.net');
    if (!isAllowed) return res.status(400).send('허용되지 않은 도메인입니다.');

    // 일부 CDN(특히 알라딘)이 브라우저가 직접 보내는 평범한 이미지 요청과 달리, 이
    // User-Agent/Referer가 없는 서버발 요청은 403 등으로 거부하는 경우가 있어서(캔버스로
    // 공유 이미지를 만들 때만 표지가 단색으로 깨지고, 실제 화면의 <img> 태그는 멀쩡한
    // 이유) 평범한 브라우저가 그 이미지 호스트 자체 페이지에서 요청하는 것처럼 헤더를 채워서 보냄
    const imgRes = await fetchWithTimeout(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': `${parsed.protocol}//${parsed.hostname}/`,
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });
    if (!imgRes.ok) {
      console.error(`이미지 프록시 실패: ${imgRes.status} ${parsed.hostname}`);
      return res.status(502).send('이미지를 가져올 수 없습니다.');
    }

    res.set('Content-Type', imgRes.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('Access-Control-Allow-Origin', '*');
    // 헤더를 보낸 뒤(res.set 이후) 스트리밍 도중 끊기면 더 이상 try/catch로 못 잡으므로
    // body 스트림 자체에 에러 핸들러를 달아서 응답을 정리함(안 달면 커넥션이 매달려 있을 수 있음)
    imgRes.body.on('error', (err) => {
      console.error('이미지 프록시 스트림 오류:', err.message);
      res.destroy();
    });
    imgRes.body.pipe(res);
  } catch (error) {
    console.error('이미지 프록시 오류:', error);
    if (!res.headersSent) res.status(500).send('이미지 프록시 오류');
  }
});

app.listen(PORT, () => {
  console.log(`독서기록 앱이 http://localhost:${PORT} 에서 실행 중입니다.`);
});
