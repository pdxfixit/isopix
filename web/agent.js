// A User-Agent read as two names, the browser and the system, and nothing
// else: never a version, never the string itself. The same names, by the same
// rules, as Noodle Pads' web/agent.js, so one query reads every app; change
// both together.

export const BROWSERS = ['Edge', 'Samsung', 'Opera', 'Firefox', 'Chrome', 'Safari', 'Other'];
export const SYSTEMS = ['iOS', 'Android', 'ChromeOS', 'Windows', 'macOS', 'Linux', 'Other'];

// `touch`: the device has a touch screen (an iPad asks for the desktop site
// and says "Macintosh").
export function parseAgent(ua, touch = false) {
  const s = typeof ua === 'string' ? ua.slice(0, 512) : '';
  const has = (re) => re.test(s);
  const browser = has(/Edg(e|A|iOS)?\//) ? 'Edge'
    : has(/SamsungBrowser\//) ? 'Samsung'
      : has(/OPR\/|OPT\/|Opera/) ? 'Opera'
        : has(/Firefox\/|FxiOS\//) ? 'Firefox'
          : has(/Chrome\/|CriOS\/|Chromium\//) ? 'Chrome'
            : has(/Safari\//) && has(/Version\//) ? 'Safari'
              : 'Other';
  const os = has(/iPhone|iPod|iPad/) || (has(/Macintosh/) && touch) ? 'iOS'
    : has(/Android/) ? 'Android'
      : has(/CrOS/) ? 'ChromeOS'
        : has(/Windows/) ? 'Windows'
          : has(/Macintosh|Mac OS X/) ? 'macOS'
            : has(/Linux/) ? 'Linux'
              : 'Other';
  return { browser, os };
}
