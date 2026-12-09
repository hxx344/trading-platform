// Loaded into every test file's process by scripts/test.ts (node --import, which node:test passes on to the file processes).
//
// node:test reads a file's results as binary frames from that process's stdout, the same pipe any plain text written to
// stdout goes through (the services started in tests print "交易服务已启动，登录链接已写入 …" there). Under load the
// pipe is read in pieces that can end inside a frame's first bytes; when such a piece also holds text just before that
// frame, the runner (Node 24, internal/test_runner/runner.js #processRawBuffer) keeps the cut header apart and later
// joins the next piece to it ahead of bytes it already queued. The frame is then read out of order and the whole file
// fails with "Unable to deserialize cloned data due to invalid or unsupported version", and the runner stops the file's
// process with SIGTERM, which shuts the service down mid-test (seen as ECONNREFUSED). See nodejs/node#64061.
//
// So in a test file's own process, everything written to stdout that is not a result frame goes to stderr instead; the
// runner shows both the same way. Processes the tests start themselves are not test files and keep their stdout.
import { Serializer } from 'node:v8';

// The v8 serializer header every result frame starts with, taken from this Node's own serializer the way the runner
// writes it (0xff, then the serializer version: 0x0f on Node 24), so a Node with another version still matches.
const FRAME = (() => { const serializer = new Serializer(); serializer.writeHeader(); return [...serializer.releaseBuffer()]; })();

if (process.env.NODE_TEST_CONTEXT === 'child-v8' && /\.test\.(?:ts|mjs)$/.test(process.argv[1] ?? '')) {
  const stdout = process.stdout, stderr = process.stderr;
  const write = stdout.write;
  stdout.write = function (chunk, ...rest) {
    const frame = chunk instanceof Uint8Array && FRAME.every((byte, index) => chunk[index] === byte);
    return frame ? write.call(this, chunk, ...rest) : stderr.write(chunk, ...rest);
  };
}
