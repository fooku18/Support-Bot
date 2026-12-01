// A container's /etc/hosts at T1 (`check-docker.mjs`): the names in
// `CHECK_FAKE_HOSTS` (its `extra_hosts`) resolve to their address in this
// process; the names in `CHECK_FAKE_UNRESOLVED` (its ignored `extra_hosts`)
// fail at once with `ENOTFOUND`, never by the host's resolver or its timing;
// every other name goes on to the previous lookup.
import dns from 'node:dns';

const hosts = JSON.parse(process.env.CHECK_FAKE_HOSTS || '{}');
const unresolved = new Set(JSON.parse(process.env.CHECK_FAKE_UNRESOLVED || '[]'));
const hit = (host) => (Object.hasOwn(hosts, host) ? hosts[host] : undefined);
const notFound = (host) =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
    code: 'ENOTFOUND',
    errno: -3008,
    syscall: 'getaddrinfo',
    hostname: host,
  });
const answer = (address, all) => {
  const family = address.includes(':') ? 6 : 4;
  return all ? [{ address, family }] : { address, family };
};
const lookup = dns.lookup;
dns.lookup = function (host, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  if (typeof options === 'number') options = { family: options };
  if (unresolved.has(host)) return process.nextTick(callback, notFound(host));
  const address = hit(host);
  if (address === undefined) return lookup.call(this, host, options, callback);
  const result = answer(address, options?.all);
  if (options?.all) return process.nextTick(callback, null, result);
  process.nextTick(callback, null, result.address, result.family);
};
const promised = dns.promises.lookup;
dns.promises.lookup = async function (host, options) {
  if (unresolved.has(host)) throw notFound(host);
  const address = hit(host);
  return address === undefined ? promised.call(this, host, options) : answer(address, options?.all);
};
