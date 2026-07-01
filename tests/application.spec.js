const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const repoRoot = path.resolve(__dirname, '..');
const indexUrl = pathToFileURL(path.join(repoRoot, 'index.html')).href;
const applicationUrl = pathToFileURL(path.join(repoRoot, 'application', 'index.html')).href;

function readTimecodesEndpoint() {
  const siteDataPath = path.join(repoRoot, 'assets', 'site-data.js');
  const context = { window: {} };

  vm.runInNewContext(fs.readFileSync(siteDataPath, 'utf8'), context, {
    filename: siteDataPath
  });

  return context.window.__siteData.requests.timecodesEndpoint;
}

function readTranslations(lang) {
  const langPath = path.join(repoRoot, 'assets', 'lang', `${lang}.js`);
  const context = { window: { __translations: {} } };

  vm.runInNewContext(fs.readFileSync(langPath, 'utf8'), context, {
    filename: langPath
  });

  return context.window.__translations[lang];
}

function readCanonicalizeVideoUrl(lang = 'en') {
  const canonicalizerPath = path.join(repoRoot, 'assets', 'js', 'video-url-canonicalizer.js');
  const context = {
    URL,
    document: {
      documentElement: { lang }
    },
    window: {
      __translations: translations
    }
  };

  vm.runInNewContext(fs.readFileSync(canonicalizerPath, 'utf8'), context, {
    filename: canonicalizerPath
  });

  return context.window.cuttoVideoUrls.canonicalizeVideoUrl;
}

function readSiteVersion() {
  const siteVersionPath = path.join(repoRoot, 'assets', 'site-version.js');
  const context = { window: {} };

  vm.runInNewContext(fs.readFileSync(siteVersionPath, 'utf8'), context, {
    filename: siteVersionPath
  });

  return context.window.__cuttoLatestSiteVersion;
}

function readHtml(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function extractAttributes(html, tagName, attributeName) {
  const pattern = new RegExp(`^\\s*<${tagName}\\b[^>]*\\s${attributeName}="([^"]+)"`, 'gim');

  return Array.from(html.matchAll(pattern), (match) => match[1]);
}

function extractInlineScripts(html) {
  const pattern = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;

  return Array.from(html.matchAll(pattern), (match) => match[1]);
}

function getVersionRedirectUrl(html, href, latestVersion) {
  const redirectScript = extractInlineScripts(html)
    .find((script) => script.includes('window.__cuttoLatestSiteVersion'));
  let redirectedUrl = null;
  const context = {
    URL,
    window: {
      __cuttoSiteVersion: 'stale-site-version',
      __cuttoLatestSiteVersion: latestVersion,
      location: {
        href,
        protocol: new URL(href).protocol,
        replace(url) {
          redirectedUrl = url;
        }
      }
    }
  };

  vm.runInNewContext(redirectScript, context);

  return redirectedUrl;
}

const timecodesEndpoint = readTimecodesEndpoint();
const siteVersion = readSiteVersion();
const translations = {
  en: readTranslations('en'),
  ru: readTranslations('ru')
};
const outputArgKeys = ['original_video_timecodes', 'highlights', 'auto_edit'];
const authorPhotosExampleUrl = 'https://drive.google.com/drive/folders/1bmbtwm_ANTqn0fpLwJeA9RHmE-ZpIJvI?usp=sharing';

async function openApplicationPage(page) {
  await page.goto(applicationUrl);
  await expect(page.locator('#timecode-request-form')).toBeVisible();
}

async function openLandingPage(page) {
  await page.goto(indexUrl);
  await expect(page.locator('.hero')).toBeVisible();
  await expect(page.locator('.examples-showcase')).toBeVisible();
}

async function fillValidRequest(page) {
  await page.locator('#video-path').fill(' https://www.youtube.com/watch?v=dQw4w9WgXcQ ');
  await page.locator('#response-email').fill(' user@example.com ');
  await page.locator('#request-comment').fill(' Please keep technical terms ');
}

async function clickSubmit(page) {
  await page.locator('.request-send-button').click();
}

async function chooseRadio(page, name, value) {
  const input = page.locator(`input[name="${name}"][value="${value}"]`);

  await page.locator('label.request-choice').filter({ has: input }).click();
  await expect(input).toBeChecked();
}

async function chooseOutput(page, output) {
  await page.locator(`.output-card[data-output-card="${output}"] .output-card-main`).click();
}

async function mockTimecodesEndpoint(page, handler) {
  const requests = [];

  await page.route(timecodesEndpoint, async (route) => {
    requests.push(route.request());
    await handler(route);
  });

  return requests;
}

function fulfillJson(route, status, payload) {
  return route.fulfill({
    status,
    headers: {
      'access-control-allow-origin': '*',
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
}

function parseJsonPost(request) {
  return JSON.parse(request.postData());
}

function getInputsFromRequest(request) {
  return JSON.parse(parseJsonPost(request).inputs_json);
}

function getMutableLocalAssetUrls(html, baseUrl) {
  const scriptUrls = extractAttributes(html, 'script', 'src');
  const styleUrls = extractAttributes(html, 'link', 'href');

  return [...scriptUrls, ...styleUrls].filter((rawUrl) => {
    const url = new URL(rawUrl, baseUrl);

    return url.origin === 'https://usecutto.app'
      && (url.pathname.endsWith('.js') || url.pathname.endsWith('.css'));
  });
}

function expectOnlyOutputArgs(inputs, expectedKeys) {
  for (const key of outputArgKeys) {
    if (expectedKeys.includes(key)) {
      expect(inputs).toHaveProperty(key);
    } else {
      expect(inputs).not.toHaveProperty(key);
    }
  }
}

test.describe('static cache busting', () => {
  test('pins mutable local assets and page links to the current site version', async () => {
    const pages = [
      {
        relativePath: 'index.html',
        baseUrl: 'https://usecutto.app/index.html',
        versionPath: 'assets/site-version.js'
      },
      {
        relativePath: path.join('application', 'index.html'),
        baseUrl: 'https://usecutto.app/application/index.html',
        versionPath: '../assets/site-version.js'
      }
    ];

    for (const pageInfo of pages) {
      const html = readHtml(pageInfo.relativePath);
      const assetUrls = getMutableLocalAssetUrls(html, pageInfo.baseUrl);

      expect(html).toContain(`window.__cuttoSiteVersion = '${siteVersion}'`);
      expect(html).toContain(`data-version-path="${pageInfo.versionPath}"`);
      expect(html).toContain('http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate"');
      expect(assetUrls.length).toBeGreaterThan(0);
      expect(getVersionRedirectUrl(html, pageInfo.baseUrl, 'next-site-version')).toBe(`${pageInfo.baseUrl}?v=next-site-version`);
      expect(getVersionRedirectUrl(html, `${pageInfo.baseUrl}?v=next-site-version`, 'next-site-version')).toBeNull();

      for (const rawUrl of assetUrls) {
        const url = new URL(rawUrl, pageInfo.baseUrl);

        expect(url.searchParams.get('v')).toBe(siteVersion);
      }
    }

    const indexHtml = readHtml('index.html');
    const applicationLinks = extractAttributes(indexHtml, 'a', 'href')
      .filter((href) => new URL(href, 'https://usecutto.app/index.html').pathname === '/application/index.html');

    expect(applicationLinks).toHaveLength(2);
    for (const href of applicationLinks) {
      expect(new URL(href, 'https://usecutto.app/index.html').searchParams.get('v')).toBe(siteVersion);
    }

    const applicationHtml = readHtml(path.join('application', 'index.html'));
    const backLink = extractAttributes(applicationHtml, 'a', 'href')
      .find((href) => new URL(href, 'https://usecutto.app/application/index.html').pathname === '/index.html');

    expect(new URL(backLink, 'https://usecutto.app/application/index.html').searchParams.get('v')).toBe(siteVersion);
  });
});

test.describe('landing page language switcher and examples', () => {
  test('shows the switcher and localizes Russian example projects', async ({ page }) => {
    await openLandingPage(page);

    await expect(page.locator('.lang-switcher')).toBeVisible();
    await expect(page.locator('.lang-btn[data-lang="ru"]')).toHaveClass(/active/);
    await expect(page.locator('.hero-headline')).toContainText('От сырого видео к готовому контенту');
    await expect(page.locator('.example-card-title').first()).toHaveText('[Бушвакер] История Китая: Империя Сун');
    await expect(page.locator('.example-card')).toHaveCount(4);

    await page.locator('.lang-btn[data-lang="en"]').click();

    await expect(page.locator('.lang-btn[data-lang="en"]')).toHaveClass(/active/);
    await expect(page.locator('.hero-headline')).toContainText('From raw video to upload-ready content');
    await expect(page.locator('.example-card')).toHaveCount(4);
    await expect(page.locator('.example-card-title').first()).toHaveText('[Bushwacker] History of China: Song Empire');
    await expect(page.locator('.example-card-button-label').first()).toHaveText('open playlist');

    await page.locator('.lang-btn[data-lang="ru"]').click();

    await expect(page.locator('.lang-btn[data-lang="ru"]')).toHaveClass(/active/);
    await expect(page.locator('.hero-headline')).toContainText('От сырого видео к готовому контенту');
    await expect(page.locator('.example-card-title').first()).toHaveText('[Бушвакер] История Китая: Империя Сун');
    await expect(page.locator('.example-card-button-label').first()).toHaveText('открыть плейлист');
  });

  test('reflects the language selected from the application page', async ({ page }) => {
    await openApplicationPage(page);
    await page.locator('.lang-btn[data-lang="en"]').click();

    await openLandingPage(page);

    await expect(page.locator('.lang-btn[data-lang="en"]')).toHaveClass(/active/);
    await expect(page.locator('.hero-headline')).toContainText('From raw video to upload-ready content');
    await expect(page.locator('.example-card-title').first()).toHaveText('[Bushwacker] History of China: Song Empire');
  });
});

test.describe('application page request form', () => {
  test('keeps application translations in parity across supported languages', async () => {
    const ruApplicationKeys = Object.keys(translations.ru)
      .filter((key) => key.startsWith('application.'))
      .sort();

    for (const lang of ['en']) {
      const applicationKeys = Object.keys(translations[lang])
        .filter((key) => key.startsWith('application.'))
        .sort();

      expect(applicationKeys).toEqual(ruApplicationKeys);
    }
  });

  test('canonicalizes supported YouTube, Twitch, and Kick URL formats', async () => {
    const canonicalizeVideoUrl = readCanonicalizeVideoUrl();
    const cases = [
      ['https://www.youtube.com/watch?v=SE5DyYk1yuk', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://m.youtube.com/watch?v=SE5DyYk1yuk', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://music.youtube.com/watch?v=SE5DyYk1yuk', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://youtu.be/SE5DyYk1yuk?si=abc', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/live/_3rNyG-hEeM?si=abc', 'https://www.youtube.com/watch?v=_3rNyG-hEeM', 'youtube'],
      ['https://www.youtube.com/shorts/SE5DyYk1yuk?t=1', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/embed/SE5DyYk1yuk?start=10', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/v/SE5DyYk1yuk?feature=share', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/e/SE5DyYk1yuk?list=PLx', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/watch_popup?v=SE5DyYk1yuk', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube-nocookie.com/embed/SE5DyYk1yuk', 'https://www.youtube.com/watch?v=SE5DyYk1yuk', 'youtube'],
      ['https://www.youtube.com/watch?v=_3rNyG-hEeM&t=17092s', 'https://www.youtube.com/watch?v=_3rNyG-hEeM', 'youtube'],
      ['https://www.youtube.com/watch?v=rhpj_69Qezg&list=PLx&index=1', 'https://www.youtube.com/watch?v=rhpj_69Qezg', 'youtube'],
      ['https://www.twitch.tv/videos/123456789?t=5m10s', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://m.twitch.tv/videos/123456789', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://go.twitch.tv/videos/123456789', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://www.twitch.tv/somechannel/v/123456789?t=1h', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://www.twitch.tv/somechannel/video/123456789', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://player.twitch.tv/?video=123456789&parent=example.com', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://player.twitch.tv/?video=v123456789', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://www.twitch.tv/somechannel/schedule?vodID=123456789', 'https://www.twitch.tv/videos/123456789', 'twitch'],
      ['https://kick.com/somechannel/videos/550e8400-e29b-41d4-a716-446655440000?t=5m10s', 'https://kick.com/somechannel/videos/550e8400-e29b-41d4-a716-446655440000', 'kick'],
      ['https://www.kick.com/some-channel/videos/550E8400-E29B-41D4-A716-446655440000?utm_source=share', 'https://kick.com/some-channel/videos/550e8400-e29b-41d4-a716-446655440000', 'kick'],
      ['https://kick.com/some_channel/videos/123456789', 'https://kick.com/some_channel/videos/123456789', 'kick']
    ];

    for (const [rawUrl, canonicalUrl, platform] of cases) {
      expect(canonicalizeVideoUrl(rawUrl)).toEqual({
        ok: true,
        canonicalUrl,
        platform
      });
    }
  });

  test('rejects ambiguous and unsupported video URLs with platform-specific copy', async () => {
    const canonicalizeVideoUrl = readCanonicalizeVideoUrl();
    const youtubeError = translations.en['application.error.youtubeUrl'];
    const twitchError = translations.en['application.error.twitchUrl'];
    const kickError = translations.en['application.error.kickUrl'];
    const unsupportedError = translations.en['application.error.unsupportedVideoUrl'];

    expect(canonicalizeVideoUrl('https://www.youtube.com/playlist?list=PLx')).toEqual({
      ok: false,
      error: youtubeError,
      platform: 'youtube'
    });
    expect(canonicalizeVideoUrl('https://www.youtube.com/watch?v=SE5DyYk1yuk&v=_3rNyG-hEeM')).toEqual({
      ok: false,
      error: youtubeError,
      platform: 'youtube'
    });
    expect(canonicalizeVideoUrl('https://www.youtube.com/clip/UgkxExample')).toEqual({
      ok: false,
      error: youtubeError,
      platform: 'youtube'
    });
    expect(canonicalizeVideoUrl('https://www.twitch.tv/somechannel')).toEqual({
      ok: false,
      error: twitchError,
      platform: 'twitch'
    });
    expect(canonicalizeVideoUrl('https://player.twitch.tv/?channel=somechannel')).toEqual({
      ok: false,
      error: twitchError,
      platform: 'twitch'
    });
    expect(canonicalizeVideoUrl('https://kick.com/somechannel')).toEqual({
      ok: false,
      error: kickError,
      platform: 'kick'
    });
    expect(canonicalizeVideoUrl('https://kick.com/somechannel/clips/550e8400-e29b-41d4-a716-446655440000')).toEqual({
      ok: false,
      error: kickError,
      platform: 'kick'
    });
    expect(canonicalizeVideoUrl('https://kick.com/somechannel/videos/not-a-vod')).toEqual({
      ok: false,
      error: kickError,
      platform: 'kick'
    });
    expect(canonicalizeVideoUrl('https://example.com/watch?v=SE5DyYk1yuk')).toEqual({
      ok: false,
      error: unsupportedError
    });
  });

  test('exposes and uses the configured timecodes endpoint', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);

    await expect.poll(() => (
      page.evaluate(() => window.__siteData.requests.timecodesEndpoint)
    )).toBe(timecodesEndpoint);

    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    expect(requests).toHaveLength(1);
    expect(requests[0].url()).toBe(timecodesEndpoint);
  });

  test('canonicalizes the video input on blur', async ({ page }) => {
    await openApplicationPage(page);

    await expect(page.locator('#video-normalize-notice')).toBeHidden();
    await page.locator('#video-path').fill(' https://youtu.be/SE5DyYk1yuk?si=abc ');
    await page.locator('#video-path').blur();

    await expect(page.locator('#video-path')).toHaveValue('https://www.youtube.com/watch?v=SE5DyYk1yuk');
    await expect(page.locator('#video-normalize-notice')).toBeVisible();
    await expect(page.locator('#video-normalize-notice')).toHaveText('Мы привели ссылку к нужному формату.');

    await page.locator('#video-path').fill('https://www.youtube.com/watch?v=_3rNyG-hEeM');
    await expect(page.locator('#video-normalize-notice')).toBeHidden();
    await page.locator('#video-path').blur();

    await expect(page.locator('#video-path')).toHaveValue('https://www.youtube.com/watch?v=_3rNyG-hEeM');
    await expect(page.locator('#video-normalize-notice')).toBeHidden();
  });

  test('submits only the canonical video_path for non-canonical supported URLs', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await page.locator('#video-path').fill('https://player.twitch.tv/?video=v123456789&parent=cutto.app');
    await page.locator('#response-email').fill('user@example.com');
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);
    expect(getInputsFromRequest(requests[0]).user_inputs.video_path).toBe('https://www.twitch.tv/videos/123456789');
  });

  test('blocks unsupported YouTube, Twitch, and Kick URLs before submit', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await page.locator('#response-email').fill('user@example.com');
    await chooseOutput(page, 'timecodes');

    await page.locator('#video-path').fill('https://www.youtube.com/playlist?list=PLx');
    await clickSubmit(page);

    expect(requests).toHaveLength(0);
    await expect(page.locator('#video-path')).toHaveJSProperty(
      'validationMessage',
      translations.ru['application.error.youtubeUrl']
    );

    await page.locator('#video-path').fill('https://www.twitch.tv/somechannel');
    await clickSubmit(page);

    expect(requests).toHaveLength(0);
    await expect(page.locator('#video-path')).toHaveJSProperty(
      'validationMessage',
      translations.ru['application.error.twitchUrl']
    );

    await page.locator('#video-path').fill('https://kick.com/somechannel');
    await clickSubmit(page);

    expect(requests).toHaveLength(0);
    await expect(page.locator('#video-path')).toHaveJSProperty(
      'validationMessage',
      translations.ru['application.error.kickUrl']
    );
  });

  test('shows exact English canonicalization errors after language switch', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await page.locator('.lang-btn[data-lang="en"]').click();
    await page.locator('#video-path').fill('https://www.youtube.com/playlist?list=PLx');
    await page.locator('#response-email').fill('user@example.com');
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    expect(requests).toHaveLength(0);
    await expect(page.locator('#video-path')).toHaveJSProperty(
      'validationMessage',
      'Please paste a YouTube link to a specific video. Playlists, channels, clips, and search pages are not supported.'
    );
  });

  test('starts with default radio options selected and no output selected', async ({ page }) => {
    await openApplicationPage(page);

    await expect(page).toHaveTitle('Обработать моё видео с CUTTO');
    await expect(page.locator('.application-hero h1')).toHaveText('Обработать моё видео с CUTTO');
    await expect(page.locator('label[for="video-path"] span')).toHaveText('YouTube, Twitch или Kick VOD');
    await expect(page.locator('label[for="author-photo-link-1"] span')).toHaveText('Фото авторов (необязательно)');
    await expect(page.locator('#author-photos-help')).toHaveText('Один автор — одна папка на Google Drive с включённым доступом на просмотр. пример');
    await expect(page.locator('#author-photos-help .request-field-example-link')).toHaveAttribute('href', authorPhotosExampleUrl);
    await expect(page.locator('#author-photos-help .request-field-example-link')).toHaveAttribute('target', '_blank');
    await expect(page.locator('#author-photos-help .request-field-example-link')).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(page.locator('#author-photos-warning')).toBeHidden();
    await expect(page.locator('.output-picker legend span')).toHaveText('Что создать?');
    await expect(page.locator('.output-card[data-output-card="timecodes"] .output-title')).toHaveText('Главы (таймкоды) для исходного видео');
    await expect(page.locator('.output-card[data-output-card="timecodes"] .output-description')).toHaveText('Получите список глав в формате YouTube');
    await expect(page.locator('.output-card[data-output-card="highlights"] .output-title')).toHaveText('Хайлайты');
    await expect(page.locator('.output-card[data-output-card="highlights"] .output-description')).toHaveText('Получите короткие клипы из самых интересных моментов');
    await expect(page.locator('.output-card[data-output-card="auto-edit"] .output-title')).toHaveText('Автомонтаж');
    await expect(page.locator('.output-card[data-output-card="auto-edit"] .output-description')).toHaveText('Получите укороченное видео');

    const formOrder = await page.evaluate(() => {
      const videoField = document.getElementById('video-path').closest('.request-field');
      const authorPhotosField = document.getElementById('author-photo-link-1').closest('.request-field');
      const outputPicker = document.querySelector('.output-picker');
      const emailField = document.getElementById('response-email').closest('.request-field');
      const commentField = document.getElementById('request-comment').closest('.request-field');
      const sendButton = document.querySelector('.request-send-button');

      return Boolean(videoField.compareDocumentPosition(authorPhotosField) & Node.DOCUMENT_POSITION_FOLLOWING)
        && Boolean(authorPhotosField.compareDocumentPosition(outputPicker) & Node.DOCUMENT_POSITION_FOLLOWING)
        && Boolean(outputPicker.compareDocumentPosition(emailField) & Node.DOCUMENT_POSITION_FOLLOWING)
        && Boolean(emailField.compareDocumentPosition(commentField) & Node.DOCUMENT_POSITION_FOLLOWING)
        && Boolean(commentField.compareDocumentPosition(sendButton) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    const disclaimerStyle = await page.locator('.request-disclaimer').evaluate((element) => {
      const style = window.getComputedStyle(element);

      return {
        backgroundColor: style.backgroundColor,
        borderTopColor: style.borderTopColor,
        borderRadius: style.borderTopLeftRadius
      };
    });

    expect(formOrder).toBe(true);
    await expect(page.locator('.request-disclaimer')).toContainText('Если вы ВПЕРВЫЕ используете сервис');
    await expect(page.locator('.request-disclaimer svg')).toBeVisible();
    expect(disclaimerStyle.backgroundColor).toBe('rgb(255, 247, 237)');
    expect(disclaimerStyle.borderTopColor).toBe('rgb(254, 215, 170)');
    expect(parseFloat(disclaimerStyle.borderRadius)).toBeGreaterThanOrEqual(8);
    await expect(page.locator('input[name="language-code"][value="ru"]')).toBeChecked();
    await expect(page.locator('input[name="detect-speakers"]')).toHaveCount(0);
    await expect(page.locator('#output-timecodes')).not.toBeChecked();
    await expect(page.locator('#output-highlights')).not.toBeChecked();
    await expect(page.locator('#output-auto-edit')).not.toBeChecked();
    await expect(page.locator('#output-highlights')).toBeEnabled();
    await expect(page.locator('#output-auto-edit')).toBeEnabled();
    await expect(page.locator('#highlight-thumbnails')).toBeEnabled();
    await expect(page.locator('#highlight-thumbnails')).not.toBeChecked();
    await expect(page.locator('#auto-edit-thumbnail')).toBeEnabled();
    await expect(page.locator('#auto-edit-thumbnail')).not.toBeChecked();
    await expect(page.locator('#auto-edit-audiobook')).not.toBeChecked();
    await expect(page.locator('#timecodes-audiobook')).not.toBeChecked();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(1);
    await expect(page.locator('[data-author-photo-add]')).toHaveCount(1);
    await expect(page.locator('[data-author-photo-remove]')).toHaveCount(0);
    expect(await page.locator('[data-author-photo-add]').evaluate((button) => (
      !button.closest('.request-input-shell')
    ))).toBe(true);
    expect(await page.locator('[data-author-photo-add]').evaluate((button) => {
      const style = window.getComputedStyle(button);
      return {
        backgroundColor: style.backgroundColor,
        width: style.width,
        height: style.height
      };
    })).toEqual({
      backgroundColor: 'rgb(99, 102, 241)',
      width: '56px',
      height: '56px'
    });
    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toHaveClass(/request-send-button--blocked/);
    await expect(page.locator('[data-output-panel="timecodes"]')).toBeHidden();
    await expect(page.locator('[data-output-panel="highlights"]')).toBeHidden();
    await expect(page.locator('[data-output-panel="auto-edit"]')).toBeHidden();
  });

  test('translates redesigned application copy to English', async ({ page }) => {
    await openApplicationPage(page);

    await page.locator('.lang-btn[data-lang="en"]').click();

    await expect(page).toHaveTitle('Process my video with CUTTO');
    await expect(page.locator('.application-hero h1')).toHaveText('Process my video with CUTTO');
    await expect(page.locator('label[for="video-path"] span')).toHaveText('YouTube, Twitch, or Kick VOD link');
    await expect(page.locator('label[for="author-photo-link-1"] span')).toHaveText('Photos of authors (optional)');
    await expect(page.locator('#author-photos-help')).toHaveText('Paste one Google Drive folder link per author. Each link must be shared to view. example');
    await expect(page.locator('[data-author-photo-add]')).toHaveAttribute('aria-label', 'Add author photo link');
    await expect(page.locator('.request-disclaimer')).toContainText('If this is your FIRST TIME using the service');

    const englishDescriptions = await page.locator('.output-card .output-description').allTextContents();
    expect(englishDescriptions).toEqual([
      'Get a chapter list in YouTube format',
      'Get short clips of the most interesting parts',
      'Get a shortened video'
    ]);
    for (const description of englishDescriptions) {
      expect(description.startsWith('Get ')).toBe(true);
      expect(description).not.toMatch(/you get/i);
    }

    await chooseOutput(page, 'timecodes');

    await expect(page.locator('.output-card[data-output-card="timecodes"] .output-param-label')).toHaveText('Make audiobook from chapters');
    await expect(page.locator('.output-card[data-output-card="timecodes"] .output-param-description')).toHaveText('Get folder of .mp3 files');

    await chooseOutput(page, 'auto-edit');

    await expect(page.locator('[data-output-panel="auto-edit"] label[for="auto-edit-audiobook"] .output-param-label')).toHaveText('Make audiobook from chapters');
    await expect(page.locator('[data-output-panel="auto-edit"] label[for="auto-edit-audiobook"] .output-param-description')).toHaveText('Get folder of .mp3 files');

    await chooseOutput(page, 'highlights');

    await expect(page.locator('[data-output-panel="highlights"] label[for="highlight-internal-cuts"] .output-param-label')).toHaveText('Remove distractions inside highlights');
    await expect(page.locator('[data-output-panel="highlights"] label[for="highlight-internal-cuts"] .output-param-description')).toHaveText('Silence is always removed');
  });

  test('opens the author photos example link without filling the input', async ({ page }) => {
    await openApplicationPage(page);

    const link = page.locator('#author-photos-help .request-field-example-link');
    const linkStyle = await link.evaluate((element) => {
      const style = window.getComputedStyle(element);

      return {
        backgroundColor: style.backgroundColor,
        color: style.color,
        textDecorationLine: style.textDecorationLine
      };
    });

    expect(linkStyle.backgroundColor).toBe('rgba(99, 102, 241, 0.1)');
    expect(linkStyle.color).toBe('rgb(99, 102, 241)');
    expect(linkStyle.textDecorationLine).toContain('underline');

    const popupPromise = page.waitForEvent('popup');
    await link.click();
    const popup = await popupPromise;

    await expect.poll(() => popup.url()).toBe(authorPhotosExampleUrl);
    await popup.close();
    await expect(page.locator('#author-photo-link-1')).toHaveValue('');
  });

  test('adds and removes author photo link rows up to the four row limit', async ({ page }) => {
    await openApplicationPage(page);

    await expect(page.locator('[data-author-photo-input]')).toHaveCount(1);

    await page.locator('[data-author-photo-add]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(1);
    await expect(page.locator('#author-photos-warning')).toHaveText('Вставьте корректную ссылку на фото автора, прежде чем добавлять следующего.');

    await page.locator('#author-photo-link-1').fill('https://example.com/not-drive');
    await page.locator('[data-author-photo-add]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(1);
    await expect(page.locator('#author-photos-warning')).toHaveText('Вставьте корректную ссылку на Google Drive.');

    await page.locator('#author-photo-link-1').fill('https://drive.google.com/drive/folders/author-1');
    await page.locator('[data-author-photo-add]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(2);
    await expect(page.locator('#author-photo-link-2')).toBeFocused();

    await page.locator('#author-photo-link-2').fill('https://drive.google.com/drive/folders/author-2');
    await page.locator('[data-author-photo-add]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(3);

    await page.locator('#author-photo-link-3').fill('https://www.drive.google.com/drive/folders/author-3');
    await page.locator('[data-author-photo-add]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(4);
    await expect(page.locator('[data-author-photo-add]')).toHaveCount(0);
    await expect(page.locator('[data-author-photo-remove]')).toHaveCount(4);
    await expect(page.locator('[data-author-photo-row]').first().locator('[data-author-photo-remove]')).toHaveCount(1);

    await page.locator('[data-author-photo-row]').first().locator('[data-author-photo-remove]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(3);
    await expect(page.locator('#author-photo-link-1')).toHaveValue('https://drive.google.com/drive/folders/author-2');
    await expect(page.locator('[data-author-photo-add]')).toHaveCount(1);

    await page.locator('[data-author-photo-row]').nth(1).locator('[data-author-photo-remove]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(2);
    await expect(page.locator('#author-photo-link-1')).toHaveValue('https://drive.google.com/drive/folders/author-2');

    await page.locator('[data-author-photo-row]').first().locator('[data-author-photo-remove]').click();
    await expect(page.locator('[data-author-photo-input]')).toHaveCount(1);
    await expect(page.locator('#author-photo-link-1')).toHaveValue('');
    await expect(page.locator('[data-author-photo-remove]')).toHaveCount(0);
    await expect(page.locator('[data-author-photo-add]')).toHaveCount(1);
  });

  test('allows timecodes, highlights, and auto-edit options', async ({ page }) => {
    await openApplicationPage(page);

    await chooseOutput(page, 'auto-edit');

    await expect(page.locator('#output-auto-edit')).toBeChecked();
    await expect(page.locator('.output-card[data-output-card="auto-edit"]')).toHaveClass(/is-selected/);
    await expect(page.locator('[data-output-panel="auto-edit"]')).toBeVisible();
    await expect(page.locator('[data-output-panel="highlights"]')).toBeHidden();
    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('[data-output-panel="auto-edit"] .output-toggle')).toHaveCount(4);
    await expect(page.locator('[data-output-panel="auto-edit"] .output-toggle').nth(0)).toHaveAttribute('for', 'auto-edit-timecodes');
    await expect(page.locator('[data-output-panel="auto-edit"] .output-toggle').nth(1)).toHaveAttribute('for', 'auto-edit-audiobook');
    await expect(page.locator('[data-output-panel="auto-edit"] .output-toggle').nth(2)).toHaveAttribute('for', 'auto-edit-cut-more');
    await expect(page.locator('[data-output-panel="auto-edit"] .output-toggle').nth(3)).toHaveAttribute('for', 'auto-edit-thumbnail');
    await expect(page.locator('[data-output-panel="auto-edit"] label[for="auto-edit-audiobook"] .output-param-label')).toHaveText('Сделать аудиокнигу из глав');
    await expect(page.locator('[data-output-panel="auto-edit"] label[for="auto-edit-audiobook"] .output-param-description')).toHaveText('Получите папку с .mp3-файлами');

    await page.locator('label[for="auto-edit-thumbnail"]').click();
    await page.locator('label[for="auto-edit-audiobook"]').click();
    await expect(page.locator('#auto-edit-audiobook')).toBeChecked();
    await expect(page.locator('#auto-edit-timecodes')).toBeChecked();

    await page.locator('label[for="auto-edit-timecodes"]').click();
    await expect(page.locator('#auto-edit-audiobook')).toBeChecked();
    await expect(page.locator('#auto-edit-timecodes')).toBeChecked();

    await page.locator('label[for="auto-edit-cut-more"]').click();

    await expect(page.locator('#auto-edit-thumbnail')).not.toBeChecked();
    await expect(page.locator('#auto-edit-timecodes')).toBeChecked();
    await expect(page.locator('#auto-edit-audiobook')).toBeChecked();
    await expect(page.locator('#auto-edit-cut-more')).toBeChecked();
    await expect(page.locator('#author-photos-warning')).toBeVisible();

    await chooseOutput(page, 'auto-edit');

    await expect(page.locator('#output-auto-edit')).not.toBeChecked();
    await expect(page.locator('[data-output-panel="auto-edit"]')).toBeHidden();
    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toHaveClass(/request-send-button--blocked/);

    await chooseOutput(page, 'timecodes');

    await expect(page.locator('#output-timecodes')).toBeChecked();
    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('[data-output-panel="timecodes"]')).toBeVisible();
    await expect(page.locator('[data-output-panel="timecodes"] .output-toggle')).toHaveCount(1);
    await expect(page.locator('[data-output-panel="timecodes"] .output-toggle')).toHaveAttribute('for', 'timecodes-audiobook');
    await expect(page.locator('[data-output-panel="timecodes"] .output-param-label')).toHaveText('Сделать аудиокнигу из глав');
    await expect(page.locator('[data-output-panel="timecodes"] .output-param-description')).toHaveText('Получите папку с .mp3-файлами');
    await page.locator('label[for="timecodes-audiobook"]').click();
    await expect(page.locator('#timecodes-audiobook')).toBeChecked();
    await expect(page.locator('[data-output-panel="highlights"]')).toBeHidden();
    await expect(page.locator('[data-output-panel="auto-edit"]')).toBeHidden();

    await chooseOutput(page, 'highlights');

    await expect(page.locator('#output-highlights')).toBeChecked();
    await expect(page.locator('.output-card[data-output-card="highlights"]')).toHaveClass(/is-selected/);
    await expect(page.locator('[data-output-panel="highlights"]')).toBeVisible();
    await expect(page.locator('#highlights-count')).toHaveValue('5');
    await expect(page.locator('#highlight-thumbnails')).toBeEnabled();
    await expect(page.locator('#highlight-thumbnails')).not.toBeChecked();
    await expect(page.locator('#highlight-internal-cuts')).toBeEnabled();
    await expect(page.locator('#highlight-internal-cuts')).not.toBeChecked();
    await expect(page.locator('[data-output-panel="highlights"] .output-toggle')).toHaveCount(2);
    await expect(page.locator('[data-output-panel="highlights"] .output-toggle').nth(0)).toHaveAttribute('for', 'highlight-thumbnails');
    await expect(page.locator('[data-output-panel="highlights"] .output-toggle').nth(1)).toHaveAttribute('for', 'highlight-internal-cuts');
    await expect(page.locator('label[for="highlight-internal-cuts"] .output-param-label')).toHaveText('Удалять заминки и отвлечения внутри хайлайта');
    await expect(page.locator('label[for="highlight-internal-cuts"] .output-param-description')).toHaveText('Тишина всегда удаляется');
    await page.locator('label[for="highlight-thumbnails"]').click();
    await expect(page.locator('#highlight-thumbnails')).not.toBeChecked();
    await expect(page.locator('#author-photos-warning')).toHaveText('Вставьте ссылку на фото авторов, чтобы создать обложки.');
    await expect(page.locator('[data-output-panel="auto-edit"]')).toBeHidden();
    await expect(page.locator('#output-auto-edit')).not.toBeChecked();

    await chooseOutput(page, 'highlights');

    await expect(page.locator('#output-highlights')).not.toBeChecked();
    await expect(page.locator('[data-output-panel="highlights"]')).toBeHidden();
    await expect(page.locator('.request-send-button')).toBeEnabled();

    await chooseOutput(page, 'timecodes');

    await expect(page.locator('#output-timecodes')).not.toBeChecked();
    await expect(page.locator('[data-output-panel="timecodes"]')).toBeHidden();
    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toHaveClass(/request-send-button--blocked/);
  });

  test('does not submit when valid contact fields are filled but no output is selected', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await page.locator('#video-path').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await page.locator('#response-email').fill('user@example.com');
    await page.locator('#response-email').press('Enter');
    await page.locator('#timecode-request-form').dispatchEvent('submit');
    await page.waitForTimeout(100);

    expect(requests).toHaveLength(0);
    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toHaveClass(/request-send-button--blocked/);
  });

  test('submits auto-edit with selected options', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'auto-edit');
    await page.locator('label[for="auto-edit-thumbnail"]').click();
    await page.locator('label[for="auto-edit-audiobook"]').click();
    await page.locator('label[for="auto-edit-cut-more"]').click();
    await expect(page.locator('#auto-edit-thumbnail')).not.toBeChecked();
    await expect(page.locator('#auto-edit-audiobook')).toBeChecked();
    await expect(page.locator('#auto-edit-timecodes')).toBeChecked();
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);

    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      auto_edit: {
        thumbnail_needed: false,
        timecodes_needed: true,
        audio_book_from_edited_audio: true,
        cut_more: true
      }
    });
    expectOnlyOutputArgs(inputs, ['auto_edit']);
  });

  test('submits auto-edit audiobook flag as false by default', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'auto-edit');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);

    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      auto_edit: {
        thumbnail_needed: false,
        timecodes_needed: false,
        audio_book_from_edited_audio: false,
        cut_more: false
      }
    });
    expectOnlyOutputArgs(inputs, ['auto_edit']);
  });

  test('required and native validation prevent requests', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);

    await expect(page.locator('.request-send-button')).toBeDisabled();

    await chooseOutput(page, 'timecodes');

    await clickSubmit(page);
    expect(requests).toHaveLength(0);

    await page.locator('#video-path').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await clickSubmit(page);
    expect(requests).toHaveLength(0);

    await page.locator('#response-email').fill('not-an-email');
    await clickSubmit(page);
    expect(requests).toHaveLength(0);
  });

  test('submits default options and empty comment when optional controls are unchanged', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await page.locator('#video-path').fill('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await page.locator('#response-email').fill('user@example.com');
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');

    expect(requests).toHaveLength(1);

    const payload = parseJsonPost(requests[0]);
    expect(payload.comment).toBe('');
    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      original_video_timecodes: {
        audio_book_from_original_audio: false
      }
    });
    expectOnlyOutputArgs(inputs, ['original_video_timecodes']);
  });

  test('submits highlights with count and thumbnail photo dirs as null when thumbnails are off', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'highlights');

    await expect(page.locator('[data-output-panel="highlights"]')).toBeVisible();
    await expect(page.locator('#highlight-thumbnails')).toBeEnabled();
    await page.locator('label[for="highlight-thumbnails"]').click();
    await expect(page.locator('#highlight-thumbnails')).not.toBeChecked();
    await expect(page.locator('#author-photos-warning')).toBeVisible();

    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);

    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      highlights: {
        num_clips: 5,
        thumbnails_needed: false,
        allow_internal_cuts: false
      }
    });
    expectOnlyOutputArgs(inputs, ['highlights']);
  });

  test('submits highlights internal cuts when selected', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'highlights');
    await page.locator('label[for="highlight-internal-cuts"]').click();
    await expect(page.locator('#highlight-internal-cuts')).toBeChecked();

    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);

    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      highlights: {
        num_clips: 5,
        thumbnails_needed: false,
        allow_internal_cuts: true
      }
    });
    expectOnlyOutputArgs(inputs, ['highlights']);
  });

  test('submits author photo dirs once in user inputs for thumbnail outputs', async ({ page }) => {
    const authorPhotoLinks = [
      'https://drive.google.com/drive/folders/author-1',
      'https://www.drive.google.com/drive/folders/author-2'
    ];
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await page.locator('#author-photo-link-1').fill(` ${authorPhotoLinks[0]} `);
    await page.locator('[data-author-photo-add]').click();
    await page.locator('#author-photo-link-2').fill(` ${authorPhotoLinks[1]} `);
    await chooseOutput(page, 'highlights');
    await page.locator('label[for="highlight-thumbnails"]').click();
    await chooseOutput(page, 'auto-edit');
    await page.locator('label[for="auto-edit-thumbnail"]').click();
    await expect(page.locator('#highlight-thumbnails')).toBeChecked();
    await expect(page.locator('#auto-edit-thumbnail')).toBeChecked();
    await expect(page.locator('#author-photos-warning')).toBeHidden();

    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);

    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'ru',
        author_photo_dirs: authorPhotoLinks,
        detect_speakers: 'TRUE'
      },
      highlights: {
        num_clips: 5,
        thumbnails_needed: true,
        allow_internal_cuts: false
      },
      auto_edit: {
        thumbnail_needed: true,
        timecodes_needed: false,
        audio_book_from_edited_audio: false,
        cut_more: false
      }
    });
    expect(inputs.highlights).not.toHaveProperty('author_photo_dirs');
    expect(inputs.auto_edit).not.toHaveProperty('author_photo_dirs');
    expectOnlyOutputArgs(inputs, ['highlights', 'auto_edit']);
  });

  test('does not submit when an added author photo row is invalid', async ({ page }) => {
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await page.locator('#author-photo-link-1').fill('https://drive.google.com/drive/folders/author-1');
    await page.locator('[data-author-photo-add]').click();
    await page.locator('#author-photo-link-2').fill('https://example.com/not-drive');
    await chooseOutput(page, 'timecodes');

    await clickSubmit(page);

    expect(requests).toHaveLength(0);
    await expect(page.locator('#author-photos-warning')).toHaveText('Вставьте корректную ссылку на Google Drive.');
    await expect(page.locator('#author-photo-link-2')).toHaveJSProperty(
      'validationMessage',
      'Вставьте корректную ссылку на Google Drive.'
    );
  });

  test('submits trimmed payload and marks the request as sent', async ({ page }) => {
    let releaseResponse;
    const responseIsReleased = new Promise((resolve) => {
      releaseResponse = resolve;
    });
    const requests = await mockTimecodesEndpoint(page, async (route) => {
      await responseIsReleased;
      await fulfillJson(route, 200, { ok: true });
    });

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseRadio(page, 'language-code', 'en');
    await chooseOutput(page, 'timecodes');
    await page.locator('label[for="timecodes-audiobook"]').click();
    await expect(page.locator('#timecodes-audiobook')).toBeChecked();

    const submitPromise = clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toContainText('Отправляем...');

    releaseResponse();
    await submitPromise;

    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);
    expect(requests[0].method()).toBe('POST');
    expect(requests[0].headers()['content-type']).toContain('text/plain;charset=utf-8');

    const payload = parseJsonPost(requests[0]);
    expect(payload).toMatchObject({
      email: 'user@example.com',
      comment: 'Please keep technical terms'
    });
    expect(payload).not.toHaveProperty('pipeline');
    expect(payload.requested_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(payload.requested_at))).toBe(false);
    expect(new Date(payload.requested_at).toISOString()).toBe(payload.requested_at);
    const inputs = getInputsFromRequest(requests[0]);
    expect(inputs).toEqual({
      user_inputs: {
        video_path: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        language_code: 'en',
        author_photo_dirs: null,
        detect_speakers: 'TRUE'
      },
      original_video_timecodes: {
        audio_book_from_original_audio: true
      }
    });
    expectOnlyOutputArgs(inputs, ['original_video_timecodes']);
  });

  test('does not submit twice while a request is pending', async ({ page }) => {
    let releaseResponse;
    const responseIsReleased = new Promise((resolve) => {
      releaseResponse = resolve;
    });
    const requests = await mockTimecodesEndpoint(page, async (route) => {
      await responseIsReleased;
      await fulfillJson(route, 200, { ok: true });
    });

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');

    const submitPromise = clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect.poll(() => requests.length).toBe(1);

    await page.locator('#response-email').press('Enter');
    await page.locator('#request-comment').press('Enter');
    await page.waitForTimeout(100);

    expect(requests).toHaveLength(1);

    releaseResponse();
    await submitPromise;

    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');
    expect(requests).toHaveLength(1);
  });

  test('resets the sent state after editing the submitted form', async ({ page }) => {
    await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 200, { ok: true }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeDisabled();
    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');

    await page.locator('#request-comment').fill('Updated comment');

    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Создать');

    await clickSubmit(page);
    await expect(page.locator('.request-send-button')).toContainText('Ваш запрос отправлен');

    await chooseOutput(page, 'auto-edit');

    await expect(page.locator('#output-auto-edit')).toBeChecked();
    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Создать');
  });

  test('resets the form and alerts when the server returns HTTP error', async ({ page }) => {
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    const requests = await mockTimecodesEndpoint(page, (route) => fulfillJson(route, 500, { ok: false }));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Создать');
    expect(requests).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Не удалось зарегистрировать запрос. Попробуйте еще раз.');
    expect(alerts[0]).toContain('HTTP 500');
  });

  test('resets the form and alerts when the server rejects the request', async ({ page }) => {
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    const requests = await mockTimecodesEndpoint(page, (route) => (
      fulfillJson(route, 200, { ok: false, error: 'Quota exceeded' })
    ));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Создать');
    expect(requests).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Не удалось зарегистрировать запрос. Попробуйте еще раз.');
    expect(alerts[0]).toContain('Quota exceeded');
  });

  test('resets the form and alerts when the server returns malformed JSON', async ({ page }) => {
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    const requests = await mockTimecodesEndpoint(page, (route) => (
      route.fulfill({
        status: 200,
        headers: {
          'access-control-allow-origin': '*',
          'content-type': 'application/json'
        },
        body: 'not json'
      })
    ));

    await openApplicationPage(page);
    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Создать');
    expect(requests).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Не удалось зарегистрировать запрос. Попробуйте еще раз.');
  });

  test('uses English submit states and errors after language switch', async ({ page }) => {
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    const requests = await mockTimecodesEndpoint(page, (route) => (
      fulfillJson(route, 200, { ok: false, error: 'Quota exceeded' })
    ));

    await openApplicationPage(page);
    await page.locator('.lang-btn[data-lang="en"]').click();
    await expect(page.locator('.request-send-button')).toContainText('Create');
    await expect(page.locator('.request-disclaimer')).toContainText('If this is your FIRST TIME using the service');

    await fillValidRequest(page);
    await chooseOutput(page, 'timecodes');
    await clickSubmit(page);

    await expect(page.locator('.request-send-button')).toBeEnabled();
    await expect(page.locator('.request-send-button')).toContainText('Create');
    expect(requests).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Failed to register request. Please try again.');
    expect(alerts[0]).toContain('Quota exceeded');
  });
});
