import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeBody, htmlToText, parseFeed, parseOpml } from '../server/feed.ts';

const base = 'https://example.com/feed.xml';

describe('RSS 2.0', () => {
  const feed = parseFeed(
    `<?xml version="1.0"?>
    <rss version="2.0"><channel><title>News &amp; Views</title>
      <item>
        <title><![CDATA[Using the <dialog> element]]></title>
        <link>https://example.com/a?x=1&amp;y=2</link>
        <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
        <description><![CDATA[<p>Hello <b>world</b></p><script>alert(1)</script><img src=x onerror=alert(2)>]]></description>
      </item>
      <item><title>Escaped &amp;#8217;quote</title><link>javascript:alert(1)</link>
        <description>&lt;p&gt;Fish &amp;amp; chips&lt;/p&gt;</description></item>
    </channel></rss>`,
    base,
  );

  it('reads titles, links and dates', () => {
    assert.equal(feed.title, 'News & Views');
    assert.equal(feed.items[0].title, 'Using the <dialog> element');
    assert.equal(feed.items[0].link, 'https://example.com/a?x=1&y=2');
    assert.equal(feed.items[0].published, '2026-12-01T10:00:00.000Z');
  });

  it('reduces descriptions to plain text and drops scripts', () => {
    assert.equal(feed.items[0].snippet, 'Hello world');
    assert.equal(feed.items[1].snippet, 'Fish & chips');
    assert.equal(feed.items[1].title, 'Escaped ’quote');
  });

  it('drops non-http links', () => assert.equal(feed.items[1].link, ''));
});

describe('Atom and RSS 1.0', () => {
  it('parses Atom with relative links and xhtml content', () => {
    const feed = parseFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><entry>
        <id>tag:1</id><title type="html">&lt;em&gt;Big&lt;/em&gt; news</title>
        <link rel="self" href="/self"/><link rel="alternate" href="/post/1"/>
        <updated>2026-12-02T00:00:00Z</updated>
        <content type="xhtml"><div><p>Body <content>nested</content></p></div></content>
      </entry></feed>`,
      base,
    );
    assert.deepEqual(feed.items[0], {
      id: 'tag:1',
      title: 'Big news',
      link: 'https://example.com/post/1',
      published: '2026-12-02T00:00:00.000Z',
      snippet: 'Body nested',
    });
  });

  it('parses RDF', () => {
    const feed = parseFeed(
      `<rdf:RDF xmlns:rdf="x"><channel><title>R</title></channel><item><title>One</title><link>https://example.com/1</link></item></rdf:RDF>`,
      base,
    );
    assert.equal(feed.items[0].title, 'One');
  });
});

describe('rejection and encoding', () => {
  it('rejects HTML pages and junk', () => {
    assert.throws(() => parseFeed('<!doctype html><html><body>hi</body></html>', base), /Not an RSS or Atom feed/);
    assert.throws(() => parseFeed('{"json":true}', base));
  });

  it('does not expand DTD entities', () => {
    const feed = parseFeed(
      `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]>
       <rss version="2.0"><channel><title>&b;</title></channel></rss>`,
      base,
    );
    assert.doesNotMatch(feed.title, /aaaa/);
  });

  it('honours the declared charset', () => {
    const latin1 = Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><t>café</t>', 'latin1');
    assert.match(decodeBody(latin1), /café/);
  });

  it('strips markup from text', () => assert.equal(htmlToText('a<br>b <i>c</i><style>x{}</style>'), 'a b c'));

  it('reads nested OPML outlines', () => {
    const feeds = parseOpml(
      `<opml version="2.0"><body><outline text="Folder"><outline type="rss" title="A &amp; B" xmlUrl="https://example.com/r?a=1&amp;b=2"/></outline></body></opml>`,
    );
    assert.deepEqual(feeds, [{ name: 'A & B', url: 'https://example.com/r?a=1&b=2' }]);
    assert.throws(() => parseOpml('<rss/>'), /Not an OPML/);
  });
});
