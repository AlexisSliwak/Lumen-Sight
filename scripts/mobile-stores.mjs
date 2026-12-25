// Store builds are reviewed and published separately. Only advertise a build
// that the publisher confirms is available on the matching track.
export function mobileStores(raw, base, channel) {
  if (!raw) return;
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(key => !['version', 'android', 'ios'].includes(key)) ||
      typeof data.version !== 'string' || data.version.length > 80 ||
      (!Object.hasOwn(data, 'android') && !Object.hasOwn(data, 'ios'))) {
    throw new Error('Supply the available mobile build version and its store links.');
  }
  const nightly = channel === 'nightly';
  const suffix = data.version.slice(base.length);
  if (!data.version.startsWith(base) || (nightly ? !/^-nightly\.\d{12}\.[1-9]\d{0,14}$/u.test(suffix) : suffix !== '')) {
    throw new Error('The store build must match the desktop base version and channel.');
  }
  const android = nightly ? 'https://play.google.com/apps/testing/dev.lumensight.mobile'
    : 'https://play.google.com/store/apps/details?id=dev.lumensight.mobile';
  const ios = nightly ? /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]{8}$/u
    : /^https:\/\/apps\.apple\.com\/app\/id[1-9]\d{5,14}$/u;
  if (('android' in data && data.android !== android) ||
      ('ios' in data && (typeof data.ios !== 'string' || !ios.test(data.ios)))) {
    throw new Error('Provide an official store link for the selected track.');
  }
  return {...data, preferences: 1, spool: 2};
}
