import { parseCount } from '@clipped-page/shared/count';
import type { Author, Metrics, Payload, Post, PostCard, Quote, Video } from '@clipped-page/shared';

export type ExtractedTweet = {
  payload: Payload;
  src: string;
};

const MAX_POSTS = 15;

/**
 * X's web app has no test ids on posts. These are the stable hooks it does have:
 * - every post is an `<article>` that holds an engagement bar (`role="group"` with
 *   `data-engagement-action` buttons). A repost wraps the post `<article>` in a
 *   second `<article>` with the "reposted" header, and a quoted post is a nested
 *   `<article>` (without an engagement bar) inside an embedded-tweet frame.
 * - the post text is the `div[lang]`, and the author header is the element with
 *   `data-anchor-to-hovered-child` (avatar, display name and @handle).
 */
const QUOTE_FRAME = '[data-slot="embedded-tweet-frame"]';
const BOUNDARY = `article, ${QUOTE_FRAME}`;
const ENGAGEMENT_ACTION = '[data-engagement-action]';
const AUTHOR_HEADER = '[data-anchor-to-hovered-child]';
const STATUS_PATH = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;
const HANDLE_TEXT = /^@([A-Za-z0-9_]+)$/;

// Twitter epoch of snowflake ids, in ms.
const SNOWFLAKE_EPOCH = 1_288_834_974_657n;
// Ids below this value are from before snowflake ids (November 2010) and carry no timestamp.
const FIRST_SNOWFLAKE_ID = 20_000_000_000_000n;

/**
 * Extract a tweet (and its thread/parent-chain context, when visible in the DOM)
 * starting from the article the user clicked.
 *
 * Chain rule: only walk on permalink pages. All posts before focal are taken
 * as conversation parents; posts after focal are taken only while the author
 * matches focal's author (thread continuation).
 */
export function extractTweetFromArticle(focal: HTMLElement): ExtractedTweet | null {
  const focalPost = extractPost(focal);
  if (!focalPost) return null;
  const src = extractCanonicalUrl(focal);
  if (!src) return null;

  const isPermalink = /\/status\/\d+/.test(location.pathname);
  if (!isPermalink) {
    return { src, payload: { posts: [focalPost], focal: 0 } };
  }

  const allArticles = findPostArticles(document.querySelector('main') ?? document);
  const focalIdx = allArticles.indexOf(focal);
  if (focalIdx === -1) {
    return { src, payload: { posts: [focalPost], focal: 0 } };
  }

  const parents: Array<Post> = [];
  for (let i = 0; i < focalIdx; i++) {
    const p = extractPost(allArticles[i]!);
    if (p) parents.push(p);
  }

  /**
   * Top-level post: walk forward through same-author continuations (thread).
   * Reply: walk backward only (parent chain). A self-reply later in the
   * conversation is not part of "between root and focal" so it stays out.
   */
  const continuations: Array<Post> = [];
  if (focalIdx === 0) {
    for (let i = focalIdx + 1; i < allArticles.length; i++) {
      const p = extractPost(allArticles[i]!);
      if (!p) continue;
      if (p.author.handle === focalPost.author.handle) continuations.push(p);
      else break;
    }
  }

  let posts = [...parents, focalPost, ...continuations];
  let focalIndex = parents.length;
  let truncated = false;

  if (posts.length > MAX_POSTS) {
    const before = Math.min(focalIndex, Math.floor(MAX_POSTS / 2));
    const after = Math.min(posts.length - focalIndex - 1, MAX_POSTS - 1 - before);
    posts = posts.slice(focalIndex - before, focalIndex + after + 1);
    focalIndex = before;
    truncated = true;
  }

  return {
    src,
    payload: { posts, focal: focalIndex, ...(truncated ? { truncated } : {}) },
  };
}

/** All post articles under `root`, in document order. Quoted posts and repost wrappers are not included. */
export function findPostArticles(root: ParentNode = document): Array<HTMLElement> {
  const out: Array<HTMLElement> = [];
  for (const group of Array.from(root.querySelectorAll<HTMLElement>('[role="group"]'))) {
    if (!group.querySelector(ENGAGEMENT_ACTION)) continue;
    const article = group.closest('article');
    if (article && !out.includes(article)) out.push(article);
  }
  return out;
}

/** The post's own engagement bar (reply, repost, like, bookmark, share). */
export function findEngagementBar(article: HTMLElement): HTMLElement | null {
  for (const group of ownAll<HTMLElement>(article, '[role="group"]')) {
    if (group.querySelector(ENGAGEMENT_ACTION)) return group;
  }
  return null;
}

/**
 * On a tweet permalink page, returns the focal article (the one whose status id
 * matches the URL). On other pages, returns the topmost tweet currently in viewport.
 */
export function findTargetArticle(): HTMLElement | null {
  const articles = findPostArticles(document.querySelector('main') ?? document);
  if (articles.length === 0) return null;

  const m = location.pathname.match(/\/status\/(\d+)/);
  if (m) {
    const id = m[1];
    for (const a of articles) {
      if (findStatus(a)?.id === id) return a;
    }
    return articles[0] ?? null;
  }

  for (const a of articles) {
    const r = a.getBoundingClientRect();
    if (r.bottom > 0 && r.top < window.innerHeight) return a;
  }
  return articles[0] ?? null;
}

function extractPost(article: HTMLElement): Post | null {
  const status = findStatus(article);
  if (!status) return null;
  const author = extractAuthor(article);
  const timestamp = extractTimestamp(article, status.id);
  if (author == null || timestamp == null) return null;
  /* `text` may legitimately be empty for a bare quote-tweet (the user quoted
   * a post without adding a comment) or a media-only post. */
  const text = extractText(article);
  const images = extractImages(article);
  const videos = extractVideos(article);
  const metrics = extractMetrics(article);
  const card = extractCard(article);
  const frame = ownAll<HTMLElement>(article, QUOTE_FRAME)[0];
  const quote = frame ? extractQuote(frame) : null;
  return {
    author,
    text,
    timestamp,
    ...(images.length > 0 ? { images } : {}),
    ...(videos.length > 0 ? { videos } : {}),
    ...(metrics ? { metrics } : {}),
    ...(card ? { card } : {}),
    ...(quote ? { quote } : {}),
  };
}

function extractQuote(frame: HTMLElement): Quote | null {
  const root = frame.querySelector<HTMLElement>('article') ?? frame;
  const author = extractAuthor(root);
  if (!author) return null;

  /* The frame links to the quoted post. Fall back to any status link inside it. */
  const href = frame.getAttribute('data-href') ?? frame.querySelector('a[href*="/status/"]')?.getAttribute('href') ?? '';
  const m = href.match(STATUS_PATH);
  if (!m) return null;
  const timestamp = extractTimestamp(root, m[2]!);
  if (!timestamp) return null;

  const images = extractImages(root);
  const videos = extractVideos(root);
  return {
    author,
    text: extractText(root),
    timestamp,
    url: `x.com/${m[1]}/status/${m[2]}`,
    ...(images.length > 0 ? { images } : {}),
    ...(videos.length > 0 ? { videos } : {}),
  };
}

/**
 * Elements under `root` that belong to it and not to a nested post: a quoted
 * post (its embedded frame) or, for a repost wrapper, the inner post article.
 */
function ownAll<E extends Element = Element>(root: HTMLElement, selector: string): Array<E> {
  return Array.from(root.querySelectorAll<E>(selector)).filter((el) => el.parentElement?.closest(BOUNDARY) === root);
}

function ownFirst<E extends Element = Element>(root: HTMLElement, selector: string): E | null {
  return ownAll<E>(root, selector)[0] ?? null;
}

/**
 * The post's own permalink. The first own link to a bare `/<handle>/status/<id>`
 * is the timestamp link; photo and analytics links (`/status/<id>/...`) are the
 * fallback.
 */
function findStatus(article: HTMLElement): { handle: string; id: string } | null {
  let fallback: { handle: string; id: string } | null = null;
  for (const a of ownAll<HTMLAnchorElement>(article, 'a[href*="/status/"]')) {
    const href = a.getAttribute('href') ?? '';
    const m = href.match(STATUS_PATH);
    if (!m) continue;
    const status = { handle: m[1]!, id: m[2]! };
    if (href === m[0]) return status;
    fallback ??= status;
  }
  return fallback;
}

function extractCanonicalUrl(article: HTMLElement): string | null {
  const status = findStatus(article);
  /* Store host+path only (e.g. "x.com/handle/status/123"). Renderers prepend
   * `https://` when building hrefs. Saves ~14 URL chars per share. */
  return status ? `x.com/${status.handle}/status/${status.id}` : null;
}

/**
 * The author header holds the avatar, the display name (`dir="auto"`) and the
 * @handle. A quoted post shows the handle as plain text, without a profile link.
 */
function extractAuthor(root: HTMLElement): Author | null {
  const header = ownFirst<HTMLElement>(root, AUTHOR_HEADER);
  const spans = header ? Array.from(header.querySelectorAll('span')) : ownAll(root, 'span');
  let handle = '';
  for (const span of spans) {
    const m = (span.textContent ?? '').trim().match(HANDLE_TEXT);
    if (m) {
      handle = m[1]!;
      break;
    }
  }
  if (!handle) return null;
  const nameEl = header ? header.querySelector('[dir="auto"]') : ownFirst(root, '[dir="auto"]');
  const name = nameEl ? readText(nameEl) : '';
  return { handle, name: name || handle };
}

/**
 * Snowflake status ids encode their creation time in ms. X's UI shows only a
 * relative or short date, so the id is the exact source. The value is floored
 * to whole seconds, the precision X shows for a post.
 */
function extractTimestamp(root: HTMLElement, id: string): string | null {
  let n: bigint;
  try {
    n = BigInt(id);
  } catch {
    return null;
  }
  if (n >= FIRST_SNOWFLAKE_ID) {
    const ms = Number((n >> 22n) + SNOWFLAKE_EPOCH);
    return new Date(Math.floor(ms / 1_000) * 1_000).toISOString();
  }
  /* Pre-snowflake post: only the permalink page shows the full date and time,
   * as "<time> · <date>" on the timestamp link. */
  const link = ownAll<HTMLAnchorElement>(root, 'a[href*="/status/"]').find((a) => a.getAttribute('href')?.endsWith(`/status/${id}`));
  const parts = (link?.textContent ?? '').split('·').map((s) => s.trim());
  if (parts.length !== 2) return null;
  const d = new Date(`${parts[1]} ${parts[0]}`);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function extractText(root: HTMLElement): string {
  const node = ownFirst(root, 'div[lang]');
  return node ? readText(node) : '';
}

/**
 * Read the visible text of a node. Links use their full URL from `title` (X
 * shows a shortened form), emoji images use their `alt`, and buttons (such as
 * "Show more") are skipped.
 */
function readText(root: Node): string {
  const parts: Array<string> = [];
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      parts.push(n.textContent ?? '');
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const el = n as HTMLElement;
    if (el.tagName === 'BUTTON') return;
    if (el.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    if (el.tagName === 'IMG') {
      const alt = el.getAttribute('alt');
      if (alt) parts.push(alt);
      return;
    }
    if (el.tagName === 'A') {
      const title = el.getAttribute('title');
      if (title && /^https?:\/\//.test(title)) {
        parts.push(title);
        return;
      }
    }
    for (const child of Array.from(el.childNodes)) walk(child);
  };
  walk(root);
  return parts.join('').replace(/ /g, ' ').trim();
}

/** Ask X's CDN for the large rendition of a `pbs.twimg.com` image. */
function largeImageUrl(src: string): string | null {
  try {
    const url = new URL(src, location.href);
    if (url.searchParams.has('name')) url.searchParams.set('name', 'large');
    return url.toString();
  } catch {
    return null;
  }
}

function isVideoThumb(src: string): boolean {
  return /video_thumb\//.test(src);
}

function extractImages(root: HTMLElement): Array<string> {
  const urls: Array<string> = [];
  for (const img of ownAll<HTMLImageElement>(root, 'a[href*="/photo/"] img')) {
    const src = img.getAttribute('src');
    if (!src || isVideoThumb(src)) continue;
    const url = largeImageUrl(src);
    if (url) urls.push(url);
  }
  return urls;
}

/**
 * Videos and GIFs. A playable post has a `<video poster>`; a quoted post shows
 * only the thumbnail image.
 */
function extractVideos(root: HTMLElement): Array<Video> {
  const out: Array<Video> = [];
  for (const el of ownAll<HTMLElement>(root, 'video[poster], img[src*="video_thumb/"]')) {
    const raw = el.tagName === 'VIDEO' ? el.getAttribute('poster') : el.getAttribute('src');
    const poster = raw ? largeImageUrl(raw) : null;
    if (poster && !out.some((v) => v.poster === poster)) out.push({ poster });
  }
  return out;
}

/**
 * A link-preview card is a set of external links (outside the post text) to the
 * same URL: one holds the image and title, another shows "From <domain>".
 */
function extractCard(article: HTMLElement): PostCard | undefined {
  const links = ownAll<HTMLAnchorElement>(article, 'a[href^="http"]').filter((a) => !a.closest('div[lang]'));
  const url = links[0]?.getAttribute('href');
  if (!url) return undefined;
  const cardLinks = links.filter((a) => a.getAttribute('href') === url);

  let title: string | undefined;
  let domain: string | undefined;
  let image: string | undefined;
  for (const a of cardLinks) {
    const text = (a.textContent ?? '').trim();
    const domainMatch = text.match(/^(?:\S+\s+)?((?:[a-z0-9-]+\.)+[a-z]{2,})$/i);
    if (domainMatch) domain ??= domainMatch[1];
    else if (text) title ??= text;
    const src = a.querySelector('img')?.getAttribute('src');
    if (src && !image) image = largeImageUrl(src) ?? undefined;
  }

  return {
    url,
    ...(title ? { title } : {}),
    ...(domain ? { domain } : {}),
    ...(image ? { image } : {}),
  };
}

/**
 * Exact counts come from the aria-labels ("2571 Likes. Like"). X leaves the
 * number out of a button label in some views (the bookmark button in timelines);
 * the engagement bar's own label ("…, 6 bookmarks, 4597 views") is the second
 * source, and the visible, abbreviated count the last.
 */
function extractMetrics(article: HTMLElement): Metrics | undefined {
  const bar = findEngagementBar(article);
  if (!bar) return undefined;
  const barLabel = bar.getAttribute('aria-label') ?? '';
  const m: Metrics = {};

  const likes = countAction({ bar, barLabel, action: 'like', word: 'like' });
  const reposts = countAction({ bar, barLabel, action: 'retweet', word: 'repost' });
  const bookmarks = countAction({ bar, barLabel, action: 'bookmark', word: 'bookmark' });
  if (likes != null) m.likes = likes;
  if (reposts != null) m.reposts = reposts;
  if (bookmarks != null) m.bookmarks = bookmarks;

  const analytics = ownFirst<HTMLAnchorElement>(article, 'a[href$="/analytics"]');
  const views = analytics
    ? (leadingCount(analytics.getAttribute('aria-label')) ?? labelCount(barLabel, 'view') ?? parseCount(analytics.textContent ?? ''))
    : labelCount(barLabel, 'view');
  if (views != null) m.views = views;

  return Object.keys(m).length > 0 ? m : undefined;
}

function countAction({ bar, barLabel, action, word }: { bar: HTMLElement; barLabel: string; action: string; word: string }): number | null {
  const host = bar.querySelector<HTMLElement>(`[data-engagement-action="${action}"]`);
  if (!host) return null;
  const control = host.matches('button, a') ? host : host.querySelector('button, a');
  return (
    leadingCount(control?.getAttribute('aria-label')) ?? labelCount(barLabel, word) ?? parseCount(control?.textContent ?? '') ?? 0
  );
}

/** The number at the start of a label, such as "2571 Likes. Like" or "4,597 views". */
function leadingCount(label: string | null | undefined): number | null {
  const m = (label ?? '').match(/^\s*(\d[\d,.\s]*)/);
  if (!m) return null;
  const n = parseInt(m[1]!.replace(/\D/g, ''), 10);
  return Number.isNaN(n) ? null : n;
}

/** The count in front of `word` in a label such as "3 replies, 11 likes, 13265 views". */
function labelCount(label: string, word: string): number | null {
  const m = label.match(new RegExp(`(\\d[\\d,.]*)\\s+${word}`, 'i'));
  if (!m) return null;
  const n = parseInt(m[1]!.replace(/\D/g, ''), 10);
  return Number.isNaN(n) ? null : n;
}
