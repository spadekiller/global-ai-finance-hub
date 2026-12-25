import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const source = new URL('../scripts/fetch-news.mjs', import.meta.url);

// Run the actual script with a realistic RSS response and mock only upstream HTTP.
// Work in a temporary directory so the published news snapshot is never changed.
async function fetchFixture(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'finance-news-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'data'));
  await copyFile(source, join(root, 'scripts', 'fetch-news.mjs'));
  const resultPath = join(root, 'data', 'news.json');
  const original = '{"previous":true}\n';
  await writeFile(resultPath, original);

  const fixture = `
    let feed = 0;
    const scenario = ${JSON.stringify(scenario)};
    globalThis.fetch = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/rss/search') {
        const section = ++feed;
        const items = Array.from({ length: scenario === 'sparse' ? 3 : scenario === 'no-backfill' ? 5 : 6 }, (_, i) => {
          const broken = section === 1 && i === 0;
          const link = broken
            ? 'https://news.google.com/rss/articles/unresolved'
            : 'https://publisher.test/section-' + section + '/article-' + (i + 1);
          return '<item><title>AI news ' + section + ' story ' + (i + 1) + ' - Publisher</title>'
            + '<link>' + link + '</link><pubDate>Fri, 25 Dec 2026 01:00:00 GMT</pubDate>'
            + '<source>Publisher</source><description>AI industry report</description></item>';
        });
        return new Response('<rss><channel>' + items.join('') + '</channel></rss>');
      }
      if (url.pathname === '/rss/articles/unresolved') {
        if (scenario === 'no-backfill') throw new Error('network down');
        return new Response('<html>no article metadata available</html>');
      }
      throw new Error('Unexpected HTTP request: ' + url);
    };
  `;
  const loaderPath = join(root, 'fixture.mjs');
  await writeFile(loaderPath, fixture);
  return { resultPath, original, run: () => run(process.execPath, ['--import', pathToFileURL(loaderPath).href, join(root, 'scripts', 'fetch-news.mjs')]) };
}

test('skips an unresolved article and backfills with the next publisher URL', async (t) => {
  const fixture = await fetchFixture(t, 'backfill');
  await fixture.run();
  const { items } = JSON.parse(await readFile(fixture.resultPath, 'utf8'));
  assert.equal(items.length, 15);
  assert.ok(!items.some((item) => item.url.includes('news.google.com')));
  assert.ok(items.some((item) => item.url === 'https://publisher.test/section-1/article-6'));
  assert.equal(items.filter((item) => item.section === 'AI 與科技前沿').length, 5);
});

test('keeps the other fourteen valid items when a single resolution throws and no replacement exists', async (t) => {
  const fixture = await fetchFixture(t, 'no-backfill');
  await fixture.run();
  const { items } = JSON.parse(await readFile(fixture.resultPath, 'utf8'));
  assert.equal(items.length, 14);
  assert.ok(!items.some((item) => item.url.includes('news.google.com')));
});

test('preserves the previous snapshot when fewer than nine usable items remain', async (t) => {
  const fixture = await fetchFixture(t, 'sparse');
  await assert.rejects(fixture.run(), /Only fetched 8 news items; expected at least 9/);
  assert.equal(await readFile(fixture.resultPath, 'utf8'), fixture.original);
});
