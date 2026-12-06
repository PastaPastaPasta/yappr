import { editorSpans, insertMention, mentionLimitNote, mentionAt, tagLimitProblem, tagMaxLength, tokenize } from './text';

describe('tokenize', () => {
  it('finds links, tags, cashtags and mentions in order', () => {
    expect(tokenize('Hi @bob, see #dash and $DASH at https://yap.pr').map((t) => [t.kind, t.value])).toEqual([
      ['mention', '@bob'],
      ['hashtag', '#dash'],
      ['cashtag', '$DASH'],
      ['url', 'https://yap.pr'],
    ]);
  });

  it('keeps the earlier match where two overlap', () => {
    expect(tokenize('https://x.io/#frag').map((t) => t.kind)).toEqual(['url']);
  });

  it('finds no tag in a word with a non-ASCII letter, digit or mark (D7)', () => {
    expect(tokenize('#café #naïve #cafe\u0301 #日本 #ok').map((t) => t.value)).toEqual(['#ok']);
  });
});

describe('editorSpans', () => {
  it('colors tokens, and leaves a tag too long to index plain (#11)', () => {
    const long = `#${'a'.repeat(62)}`;
    expect(editorSpans(`hi #ok ${long}`, 61, null)).toEqual([
      { text: 'hi ', style: 'plain', over: false },
      { text: '#ok', style: 'link', over: false },
      { text: ' ', style: 'plain', over: false },
      { text: long, style: 'plain', over: false },
    ]);
    // Where the contract indexes tags that long (63), it is a link.
    expect(editorSpans(long, 63, null)).toEqual([{ text: long, style: 'link', over: false }]);
    // A cashtag counts its `_cashtag` suffix against the ceiling.
    const cashtag = `$${'A'.repeat(54)}`;
    expect(editorSpans(cashtag, 61, null)).toEqual([{ text: cashtag, style: 'plain', over: false }]);
  });

  it('leaves a word with a non-ASCII letter plain (D7)', () => {
    expect(editorSpans('#café', 61, null)).toEqual([{ text: '#café', style: 'plain', over: false }]);
  });

  it('marks everything from the overflow on, splitting a token', () => {
    expect(editorSpans('ab #tag', 61, 5)).toEqual([
      { text: 'ab ', style: 'plain', over: false },
      { text: '#t', style: 'link', over: false },
      { text: 'ag', style: 'link', over: true },
    ]);
  });

  it('joins back to the text', () => {
    const text = 'Hello 👋 @alice #tag https://yap.pr 日本';
    expect(
      editorSpans(text, 61, 9)
        .map((s) => s.text)
        .join(''),
    ).toBe(text);
  });
});

describe('mentionAt', () => {
  it('opens after @ and 3 characters at the caret', () => {
    expect(mentionAt('hi @al', 6)).toBeNull();
    expect(mentionAt('hi @ali', 7)).toEqual({ start: 3, end: 7, query: 'ali' });
    expect(mentionAt('@sou', 4)).toEqual({ start: 0, end: 4, query: 'sou' });
  });

  it('closes after a space and ignores email addresses', () => {
    expect(mentionAt('hi @alice ', 10)).toBeNull();
    expect(mentionAt('mail me@example', 15)).toBeNull();
  });

  it('reads only up to the caret', () => {
    expect(mentionAt('hi @alice rest', 8)).toEqual({ start: 3, end: 8, query: 'alic' });
  });
});

describe('insertMention', () => {
  it('replaces the fragment with "@username " and puts the caret after it', () => {
    const text = 'hi @ali and more';
    const at = mentionAt(text, 7);
    expect(at).not.toBeNull();
    if (!at) return;
    expect(insertMention(text, at, 'alice-1')).toEqual({ text: 'hi @alice-1 and more', caret: 12 });
  });
});

describe('mentionLimitNote', () => {
  it('speaks up only past the cap, counting each person once (web mentionLimitHint)', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `@user${i}`).join(' ');
    expect(mentionLimitNote(eight, 8)).toBeNull();
    expect(mentionLimitNote(`${eight} @User0 @user0.dash`, 8)).toBeNull();
    expect(mentionLimitNote(`${eight} @ninth`, 8)).toBe('Only the first 8 people you mention will be notified.');
    // Publishing indexes a mention inside a link too (web extractMentions).
    expect(mentionLimitNote(`${eight} https://example.com/@ninth`, 8)).not.toBeNull();
  });

  it('says nothing where the contract sets no cap, or about tags', () => {
    expect(mentionLimitNote('@bob @alice @carol', null)).toBeNull();
    expect(mentionLimitNote(`#one #two #${'a'.repeat(70)}`, 1)).toBeNull();
  });

  it('knows the longest tag each contract indexes (61 on dev, 63 elsewhere)', () => {
    expect(tagMaxLength(true)).toBe(61);
    expect(tagMaxLength(false)).toBe(63);
  });
});

describe('tagLimitProblem', () => {
  const tags = (n: number) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(' ');

  it('refuses more than the limit of distinct tags, as the engine indexes them (social v16)', () => {
    expect(tagLimitProblem(tags(4), 61, 4)).toBeNull();
    expect(tagLimitProblem(`${tags(4)} #TAG0 #tag1`, 61, 4)).toBeNull();
    expect(tagLimitProblem(tags(5), 61, 4)).toBe('A post can have at most 4 tags. Remove 1 tag.');
    expect(tagLimitProblem(`${tags(5)} $DASH`, 61, 4)).toBe('A post can have at most 4 tags. Remove 2 tags.');
    // A tag past the ceiling is plain text, so it is no fifth tag.
    expect(tagLimitProblem(`${tags(4)} #${'a'.repeat(62)}`, 61, 4)).toBeNull();
    expect(tagLimitProblem(`${tags(4)} #${'a'.repeat(61)}`, 61, 4)).toBe('A post can have at most 4 tags. Remove 1 tag.');
    // So is a cashtag whose storage form (`_cashtag` included) is past it.
    expect(tagLimitProblem(`${tags(4)} $${'A'.repeat(54)}`, 61, 4)).toBeNull();
  });

  it('counts no word with a non-ASCII letter as a tag (D7)', () => {
    expect(tagLimitProblem(`${tags(4)} #café #日本 #cafe\u0301 $DASHé`, 61, 4)).toBeNull();
  });

  it('counts no tag inside a link', () => {
    const text = 'gm #dash #news #btc #eth see https://docs.dash.org/en/stable/#install and https://x.com/search?q=$BTC';
    expect(tagLimitProblem(text, 61, 4)).toBeNull();
  });

  it('refuses nothing without a limit (v9 to v15 index the first tag)', () => {
    expect(tagLimitProblem(tags(9), 61, null)).toBeNull();
  });
});
