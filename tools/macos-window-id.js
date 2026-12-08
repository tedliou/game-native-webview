// osascript -l JavaScript tools/macos-window-id.js <pid>
// Prints the CGWindowID of the largest on-screen normal window owned by <pid> (for screencapture -l).
ObjC.import('CoreGraphics');
function run(argv) {
  const pid = parseInt(argv[0], 10);
  const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))) || [];
  let best = null;
  for (const w of list) {
    if (w.kCGWindowOwnerPID !== pid || w.kCGWindowLayer !== 0) continue;
    const area = w.kCGWindowBounds.Width * w.kCGWindowBounds.Height;
    if (!best || area > best.area) best = { id: w.kCGWindowNumber, area };
  }
  return best ? String(best.id) : "";
}
