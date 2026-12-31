const assert = require('node:assert/strict');

// Consume a single session's startup replay, not the subsequent live stream.
module.exports = async function readReplay(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const events = [];
  let pending = '';
  const deadline = setTimeout(() => reader.cancel().catch(() => {}), 5000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert(!done, 'SSE ended before replay-done');
      const lines = (pending + value).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const event = JSON.parse(line.slice(6));
        if (event.meta.name === 'hub:replay-done') return events;
        events.push(event);
      }
    }
  } finally {
    clearTimeout(deadline);
    await reader.cancel();
  }
};
