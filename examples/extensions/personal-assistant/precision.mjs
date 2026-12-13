export const tokenPattern = /[a-z0-9]+(?:[-_.:/][a-z0-9]+)*/g;
const version = /^v?(\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?)$/;
const address = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?(?:\/.*)?$/;
function tokenValues(token, includeHost) {
  const endpoint=address.exec(token);
  if(endpoint && endpoint[1].split('.').every(part=>Number(part)<=255) && (!endpoint[2] || Number(endpoint[2])<=65535)){
    const host=endpoint[1],port=endpoint[2];
    return port ? [host+':'+port,...(includeHost?[host]:[])] : [host];
  }
  return token.split('/').filter(part=>/\d/.test(part)).map(part=>version.exec(part)?.[1]??part);
}
export const valueTokens = (value, includeHost=false) => (value.normalize('NFKC').toLowerCase().match(tokenPattern) ?? [])
  .flatMap(token=>tokenValues(token,includeHost));
export const isIdentifier = token => /[a-z]/.test(token) || /^\d{3,}$|^\d+(?:[._:/-]\d+)+$/.test(token);
export const identifiers = (value, includeHost=false) => valueTokens(value,includeHost).filter(isIdentifier);

// Exact lookup uses the same whole keys to route a query, index candidates
// and validate evidence. Leave legacy identity/forgetting tokens unchanged.
const lookupLimit = 16;
export const lookupKeyLength = 100;
const lookupPattern = /[a-z0-9]+(?:[-_.:/+]+[a-z0-9]+)*/g;
const lookupVersion = /^v?(\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?(?:\+[a-z0-9][a-z0-9.-]*)?)$/;
const numberLabel = /(?:编号|单号|工单|批次|代号|\bid|#)\s*[:#]?\s*$/u;
export function precisionKeys(text, includeHost=false) {
  const source=text.normalize('NFKC').toLowerCase()
    .replace(/(?<![a-z0-9_.:/-])(id|ip):(?=[a-z0-9])/g,'$1: ');
  const standalone=source.trim(), keys=new Set();
  for(const {0:token,index:at} of source.matchAll(lookupPattern)) {
    if(!/\d/.test(token))continue;
    const endpoint=address.exec(token.replace(/^https?:\/\//,''));
    if(endpoint && endpoint[1].split('.').every(part=>Number(part)<=255) && (!endpoint[2] || Number(endpoint[2])<=65535)) {
      const [,host,port]=endpoint;
      if(port)keys.add(host+':'+port);
      if(!port || includeHost)keys.add(host);
      continue;
    }
    // Do not treat a path component, IPv6 group or malformed IPv4 port as a key.
    if(token.includes('/') || token.includes(':') || source.slice(Math.max(0,at-2),at)==='::' || source.startsWith('::',at+token.length))continue;
    if(/^\d+$/.test(token)) {
      if((standalone===token && token.length>=3) || numberLabel.test(source.slice(0,at)))keys.add(token);
      continue;
    }
    const release=lookupVersion.exec(token)?.[1];
    if(release || isIdentifier(token))keys.add(release ?? token);
  }
  return [...keys];
}
export function exactLookup(query, mode = 'auto') {
  if (mode !== 'auto' && mode !== 'similar') throw Error('无效的记忆检索模式');
  const keys=mode==='auto'?precisionKeys(query):[];
  return {keys:keys.slice(0,lookupLimit),limited:keys.length>lookupLimit};
}
export const memoryKeyText = row => `${row.title}\n${row.content}`;
export function matchingKeys(keys, text) {
  if (!keys.length) return [];
  const present = new Set(precisionKeys(text,true));
  return keys.filter(key=>present.has(key));
}
export function lookupCoverage(plan, items, keysOf) {
  if (!plan.keys.length) return {};
  const supported = new Set(items.flatMap(keysOf));
  return {lookup:plan.keys.map(key=>({key,status:supported.has(key)?'matched':'not_returned'})),
    ...(plan.limited?{lookupLimited:true}:{})};
}

// Prefer covering another requested key to repeating one already covered.
// Only the caller may mark coverage, after authorization and admission.
export function* coverageOrder(items, covered, keysOf) {
  const rest = [];
  for (const item of items) {
    if (keysOf(item).some(key=>!covered.has(key))) yield item;
    else rest.push(item);
  }
  yield* rest;
}

// A bounded display/query slice must not turn part of an identifier into a
// different exact key, e.g. a cut after the `1` of `AB-12` or `:8101`.
const afterPoint=(text,i)=>i+(text.codePointAt(i)>0xffff?2:1);
const beforePoint=(text,i)=>i-(/^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0,i-2),i))?2:1);
const connected=(text,i)=>i>0 && i<text.length &&
  /[a-z0-9_.:/+\-\p{M}]$/iu.test(text.slice(beforePoint(text,i),i).normalize('NFKC')) &&
  /^[a-z0-9_.:/+\-\p{M}]/iu.test(text.slice(i,afterPoint(text,i)).normalize('NFKC'));
export function wholeKeySlice(text, start, end) {
  // Check the relevant edge of a compatibility expansion (e.g. ½ -> 1⁄2),
  // not whether its entire normalized form is ASCII. Keep original spelling.
  while (start<end && connected(text,start))start=afterPoint(text,start);
  while (end>start && connected(text,end))end=beforePoint(text,end);
  return text.slice(start,end);
}
