/**
 * สคริปต์สำหรับดึงข้อมูล Metadata ของผลงานวิจัย (Title, Year, Journal, Abstract, Authors)
 * จาก Crossref API ตามรายการ DOI ในไฟล์ papers.js แล้วบันทึกเป็นไฟล์ papers_cache.js
 * เพื่อให้หน้า services.html แสดงผลงานวิจัยได้ทันทีโดยไม่ต้องรอโหลดสดทีละเรื่อง
 *
 * วิธีใช้งาน:
 *   node update_papers_cache.js          (ดึงเฉพาะ DOI ใหม่ที่ยังไม่มีใน papers_cache.js)
 *   node update_papers_cache.js --force  (ดึงข้อมูลใหม่ทั้งหมดทุก DOI)
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PAPERS_FILE = path.join(__dirname, 'papers.js');
const CACHE_FILE = path.join(__dirname, 'papers_cache.js');
const CONCURRENCY = 5;
const DELAY_BETWEEN_BATCHES_MS = 150;
const FORCE_REFRESH = process.argv.includes('--force');

function loadGlobalObject(filePath, varName) {
  if (!fs.existsSync(filePath)) return {};
  const code = fs.readFileSync(filePath, 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  // แปลง const/let ระดับบนสุดให้เข้าถึงผ่าน sandbox ได้
  vm.runInContext(`${code}\nthis.__exported = (typeof ${varName} !== 'undefined') ? ${varName} : {};`, sandbox);
  return sandbox.__exported || {};
}

function parseCrossrefPaper(doi, message) {
  let title = (message.title && message.title.length > 0) ? message.title[0] : '';
  if (!title && message.assertion) {
    const assertTitle = message.assertion.find(a => a.name === 'articletitle');
    if (assertTitle) title = assertTitle.value;
  }

  const yearRaw = message.published && message.published['date-parts']
    ? message.published['date-parts'][0][0]
    : (message['published-print'] && message['published-print']['date-parts']
        ? message['published-print']['date-parts'][0][0]
        : (message['published-online'] && message['published-online']['date-parts']
            ? message['published-online']['date-parts'][0][0]
            : ''));

  const journal = (message['container-title'] && message['container-title'][0]) ? message['container-title'][0] : '';

  let abstractText = '';
  if (message.abstract) {
    abstractText = message.abstract.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (abstractText.length > 250) abstractText = abstractText.substring(0, 250) + '...';
  }

  let fallbackAuthor = '';
  if (!abstractText && message.author && message.author.length > 0) {
    const authors = message.author.map(a => `${a.given || ''} ${a.family || ''}`.trim()).filter(Boolean);
    fallbackAuthor = authors.slice(0, 3).join(', ');
    if (authors.length > 3) fallbackAuthor += ' et al.';
  }

  return {
    title,
    year: yearRaw ? String(yearRaw) : '',
    journal,
    abstractText,
    fallbackAuthor,
    isValid: true
  };
}

async function fetchOneDoi(doi, attempt = 1) {
  const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}?mailto=opscif@mahidol.ac.th`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'MUFRF-Landing/1.0 (mailto:opscif@mahidol.ac.th)' }
    });

    if (res.status === 404) {
      return { isValid: false };
    }

    if (!res.ok) {
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await new Promise(r => setTimeout(r, 800 * attempt));
        return fetchOneDoi(doi, attempt + 1);
      }
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    if (!json || !json.message) return { isValid: false };
    return parseCrossrefPaper(doi, json.message);
  } catch (err) {
    if (attempt < 2) {
      await new Promise(r => setTimeout(r, 600));
      return fetchOneDoi(doi, attempt + 1);
    }
    throw err;
  }
}

async function main() {
  const papersData = loadGlobalObject(PAPERS_FILE, 'relatedPapersData');
  const existingCache = FORCE_REFRESH ? {} : loadGlobalObject(CACHE_FILE, 'relatedPapersCache');

  const uniqueDois = [];
  const seen = new Set();
  for (const list of Object.values(papersData)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const doi = typeof raw === 'string' ? raw.trim() : '';
      if (doi && !seen.has(doi)) {
        seen.add(doi);
        uniqueDois.push(doi);
      }
    }
  }

  const nextCache = {};
  const toFetch = [];
  for (const doi of uniqueDois) {
    if (!FORCE_REFRESH && existingCache[doi] && existingCache[doi].isValid) {
      nextCache[doi] = existingCache[doi];
    } else {
      toFetch.push(doi);
    }
  }

  console.log(`Total unique DOIs in papers.js: ${uniqueDois.length}`);
  console.log(`Already cached: ${uniqueDois.length - toFetch.length}, To fetch: ${toFetch.length}`);

  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (doi) => {
      try {
        const entry = await fetchOneDoi(doi);
        nextCache[doi] = entry;
        successCount++;
      } catch (err) {
        console.warn(`Failed DOI ${doi}: ${err.message}`);
        // คงค่าเดิมไว้ถ้ามี หรือข้ามไปเพื่อให้หน้าเว็บไปลองดึงสดเอง
        if (existingCache[doi]) nextCache[doi] = existingCache[doi];
        failCount++;
      }
    }));

    const done = Math.min(i + batch.length, toFetch.length);
    process.stdout.write(`\rProgress: ${done}/${toFetch.length} (ok: ${successCount}, failed: ${failCount})`);
    if (i + CONCURRENCY < toFetch.length) {
      await new Promise(r => setTimeout(r, DELAY_BETWEEN_BATCHES_MS));
    }
  }

  if (toFetch.length > 0) console.log('');

  const output = [
    '// ===== RELATED PAPERS CACHE (AUTO-GENERATED) =====',
    '// สร้างโดย update_papers_cache.js เพื่อเร่งความเร็วในการแสดงผลผลงานวิจัยหน้า services.html',
    `// อัปเดตล่าสุด: ${new Date().toISOString()} (${Object.keys(nextCache).length} DOIs)`,
    '// หากมีการเพิ่ม DOI ใหม่ใน papers.js สามารถรัน: node update_papers_cache.js',
    '',
    `const relatedPapersCache = ${JSON.stringify(nextCache, null, 2)};`,
    ''
  ].join('\n');

  fs.writeFileSync(CACHE_FILE, output, 'utf8');
  console.log(`Saved ${Object.keys(nextCache).length} entries to ${path.basename(CACHE_FILE)}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
