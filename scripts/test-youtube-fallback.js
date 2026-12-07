const assert = require('node:assert/strict');
const { test } = require('node:test');
const { pickFallbackStreams } = require('../src/providers/youtube')._test;

const audio = {
  url: 'https://example.com/audio',
  mimeType: 'audio/mp4; codecs="mp4a.40.2"',
  bitrate: 128000,
};
const video = {
  url: 'https://example.com/video',
  mimeType: 'video/mp4; codecs="avc1.640028"',
  height: 1920,
};
const progressive = {
  url: 'https://example.com/combined',
  type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
  height: 640,
};

test('YouTube prefers a muxed video over separate adaptive tracks', () => {
  assert.deepEqual(pickFallbackStreams([audio, video, progressive]), {
    directUrl: progressive.url,
  });
});

test('YouTube pairs adaptive video with audio when there is no muxed format', () => {
  assert.deepEqual(pickFallbackStreams([audio, video]), {
    directUrl: video.url,
    audioUrl: audio.url,
  });
});

test('YouTube rejects a source with only audio or only an adaptive video track', () => {
  assert.equal(pickFallbackStreams([audio]), null);
  assert.equal(pickFallbackStreams([video]), null);
});
