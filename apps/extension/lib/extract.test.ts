import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, test, expect } from 'vitest';
import { extractTweetFromArticle, findEngagementBar, findPostArticles } from './extract.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');

let dom: JSDOM | undefined;

/**
 * Load a fixture into a jsdom document and expose the globals the extractor
 * reads (document, location, Node). `url` controls `location.pathname`, which
 * decides whether extraction treats the page as a permalink (thread walking).
 */
function load(name: string, url: string): Document {
  dom = new JSDOM(readFileSync(join(FIXTURES, `${name}.html`), 'utf8'), { url });
  const g = globalThis as any;
  g.window = dom.window;
  g.document = dom.window.document;
  g.location = dom.window.location;
  g.Node = dom.window.Node;
  return dom.window.document;
}

/** The post article whose own timestamp link points to the status id. */
function postByStatusId(doc: Document, id: string): HTMLElement {
  return findPostArticles(doc).find((a) =>
    Array.from(a.querySelectorAll(`a[href$="/status/${id}"]`)).some((l) => l.closest('article') === a),
  )!;
}

afterEach(() => {
  dom?.window.close();
  dom = undefined;
  const g = globalThis as any;
  g.window = undefined;
  g.document = undefined;
  g.location = undefined;
  g.Node = undefined;
});

const HOME = 'https://x.com/home';

describe('findPostArticles', () => {
  test(`should return the inner post of a repost, not its wrapper`, () => {
    // Arrange
    const doc = load('repost', HOME);

    // Act
    const posts = findPostArticles(doc);

    // Assert
    expect(posts.length).toBe(1);
    expect(posts[0]!.parentElement!.closest('article')).not.toBe(null);
  });

  test(`should not return a quoted post as a post of its own`, () => {
    // Arrange
    const doc = load('quote-text', HOME);

    // Act
    const posts = findPostArticles(doc);

    // Assert
    expect(doc.querySelectorAll('article').length).toBe(2);
    expect(posts.length).toBe(1);
  });
});

describe('findEngagementBar', () => {
  test(`should skip the video player, which is also a role="group"`, () => {
    // Arrange
    const doc = load('video', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const bar = findEngagementBar(article);

    // Assert
    expect(doc.querySelectorAll('[role="group"]').length).toBe(2);
    expect(bar!.getAttribute('aria-label')).toBe('83 replies, 21 reposts, 689 likes, 141 bookmarks, 94974 views');
  });
});

describe('extractTweetFromArticle', () => {
  test(`should extract a post with an image, a timestamp from its status id and exact metrics`, () => {
    // Arrange
    const doc = load('thread', HOME);
    const article = postByStatusId(doc, '2072066764465393917');

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    expect(result!.src).toBe('x.com/theo/status/2072066764465393917');
    expect(result!.payload.posts.length).toBe(1);
    expect(result!.payload.focal).toBe(0);
    expect(result!.payload.posts[0]).toEqual({
      author: { handle: 'theo', name: 'Theo - t3.gg' },
      text: 'Sonnet 5 cost MORE than Opus 4.8 on the Artificial Analysis Intelligence Index',
      timestamp: '2026-06-30T21:16:28.000Z',
      images: ['https://pbs.twimg.com/media/HMF1rbYaQAA5xNW?format=jpg&name=large'],
      metrics: { likes: 2_571, reposts: 161, bookmarks: 252, views: 743_599 },
    });
  });

  test(`should extract a video post as a video, keeping emoji and line breaks in the text`, () => {
    // Arrange
    const doc = load('video', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(result!.src).toBe('x.com/theo/status/2072165349139886490');
    expect(post.text).toBe(
      'Big day for Claude fans! We now have Sonnet 5 and Fable is back tomorrow 🙏\n\nI saw a lot of misunderstandings about Sonnet 5, so I rushed out a video to try and break it down.',
    );
    expect(post.timestamp).toBe('2026-07-01T03:48:12.000Z');
    expect(post.videos).toEqual([
      { poster: 'https://pbs.twimg.com/amplify_video_thumb/2072164851032674304/img/5-hnkJCKvxfe6WCF?format=jpg&name=large' },
    ]);
    expect(post.images).toBe(undefined);
    expect(post.metrics).toEqual({ likes: 689, reposts: 21, bookmarks: 141, views: 94_974 });
  });

  test(`should extract multiple images, skip the "Show more" button and read the bookmark count from the engagement bar`, () => {
    // Arrange
    const doc = load('images', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(post.author).toEqual({ handle: '_onmax', name: 'Maxi' });
    expect(post.text.endsWith('npx vite-doctor . --strict --format agent')).toBe(true);
    expect(post.images).toEqual([
      'https://pbs.twimg.com/media/HZglJOSW4AEBiY6?format=jpg&name=large',
      'https://pbs.twimg.com/media/HZglJL3WUAEIO6r?format=jpg&name=large',
      'https://pbs.twimg.com/media/HZglJOIX0AA4PDl?format=jpg&name=large',
      'https://pbs.twimg.com/media/HZglJLnW0AAlVvH?format=jpg&name=large',
    ]);
    expect(post.videos).toBe(undefined);
    expect(post.metrics).toEqual({ likes: 21, reposts: 4, bookmarks: 15, views: 1_646 });
  });

  test(`should extract a link-preview card with domain, title, and normalised image`, () => {
    // Arrange
    const doc = load('card', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(post.text).toBe('The CFTC’s new framework would override state gambling laws.');
    expect(post.images).toBe(undefined);
    expect(post.card).toEqual({
      url: 'https://t.co/gsBOrUGoac',
      title: 'States sue to block rule that would allow sports betting on prediction markets',
      domain: 'theverge.com',
      image: 'https://pbs.twimg.com/card_img/2132619396870995968/dAvp8TgG?format=jpg&name=large',
    });
  });

  test(`should extract the original post of a repost`, () => {
    // Arrange
    const doc = load('repost', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    expect(result!.src).toBe('x.com/verge/status/2132619396455768418');
    expect(result!.payload.posts[0]!.author).toEqual({ handle: 'verge', name: 'The Verge' });
  });

  test(`should extract a text quote with its url and write links as full URLs`, () => {
    // Arrange
    const doc = load('quote-text', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(post.author).toEqual({ handle: 'sindresorhus', name: 'Sindre Sorhus' });
    expect(post.text).toBe('I got 5 CVEs for macOS 27.3: https://support.apple.com/en-us/150143');
    expect(post.card).toBe(undefined);
    expect(post.quote).toEqual({
      url: 'x.com/sindresorhus/status/2115275396308734094',
      author: { handle: 'sindresorhus', name: 'Sindre Sorhus' },
      text: 'I have 11 accepted security vulnerabilities (CVEs) for iOS 27.2 and macOS 27.2\n\nThe most interesting ones is a macOS SIP bypass and a macOS sandbox escape.\n\nhttps://support.apple.com/en-us/149230\nhttps://support.apple.com/en-us/149521\n\nhttps://x.com/sindresorhus/status/2099628557592871179',
      timestamp: '2026-10-28T02:52:09.000Z',
    });
  });

  test(`should extract a quote with an image without giving the image to the outer post`, () => {
    // Arrange
    const doc = load('thread', HOME);
    const article = postByStatusId(doc, '2072068437896237263');

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(post.text).toBe('It gets worse');
    expect(post.images).toBe(undefined);
    expect(post.quote).toEqual({
      url: 'x.com/theo/status/2072068395529576912',
      author: { handle: 'theo', name: 'Theo - t3.gg' },
      text: 'Oh my god, Sonnet 5 was MORE EXPENSIVE THAN FABLE to run the whole bench 💀',
      timestamp: '2026-06-30T21:22:57.000Z',
      images: ['https://pbs.twimg.com/media/HMF3K5vakAAfUEM?format=png&name=large'],
    });
  });

  test(`should extract a quoted video from its thumbnail image`, () => {
    // Arrange
    const doc = load('quote-video', HOME);
    const article = findPostArticles(doc)[0]!;

    // Act
    const result = extractTweetFromArticle(article);

    // Assert
    const post = result!.payload.posts[0]!;
    expect(post.author).toEqual({ handle: 'aGim_asf', name: 'agim𓍯' });
    expect(post.text).toBe('> be theo\n> run an ai coding harness');
    expect(post.videos).toBe(undefined);
    expect(post.metrics).toEqual({ likes: 4_531, reposts: 127, bookmarks: 723, views: 260_211 });
    expect(post.quote).toEqual({
      url: 'x.com/alexmichael/status/2132217026706022505',
      author: { handle: 'alexmichael', name: 'Alex' },
      text: 'XQC CRASHES OUT AFTER CHAT KEEPS PUSHING HIM TO USE T3 CODE',
      timestamp: '2026-12-13T20:52:08.000Z',
      videos: [{ poster: 'https://pbs.twimg.com/amplify_video_thumb/2132216948616282112/img/TvR7Jv-iYU-dLJpl?format=jpg&name=large' }],
    });
  });

  test(`should walk a thread forward through same-author posts and stop at a different author`, () => {
    // Arrange
    const doc = load('thread', 'https://x.com/theo/status/2072066764465393917');
    const focal = postByStatusId(doc, '2072066764465393917');

    // Act
    const result = extractTweetFromArticle(focal);

    // Assert
    expect(result!.src).toBe('x.com/theo/status/2072066764465393917');
    expect(result!.payload.focal).toBe(0);
    expect(result!.payload.truncated).toBe(undefined);
    expect(result!.payload.posts.map((p) => p.text)).toEqual([
      'Sonnet 5 cost MORE than Opus 4.8 on the Artificial Analysis Intelligence Index',
      'How is this possible? Efficiency. It generates almost 2x as many tokens as Opus 4.8 per task.',
      'It gets worse',
    ]);
  });

  test(`should take the posts above a reply as its parents and no posts below it`, () => {
    // Arrange
    const doc = load('thread', 'https://x.com/theo/status/2072067204259143837');
    const focal = postByStatusId(doc, '2072067204259143837');

    // Act
    const result = extractTweetFromArticle(focal);

    // Assert
    expect(result!.src).toBe('x.com/theo/status/2072067204259143837');
    expect(result!.payload.focal).toBe(1);
    expect(result!.payload.posts.map((p) => p.timestamp)).toEqual(['2026-06-30T21:16:28.000Z', '2026-06-30T21:18:13.000Z']);
  });
});
