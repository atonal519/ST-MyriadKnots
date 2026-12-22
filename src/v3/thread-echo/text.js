// Keep older WebViews usable. The native segmenter is initialized only on an actual echo query.
let segmenter;
export function segmentEchoText(value) {
  const text = String(value ?? '');
  if (typeof globalThis.Intl?.Segmenter === 'function') {
    try { segmenter ??= new Intl.Segmenter('zh', { granularity:'word' }); return [...segmenter.segment(text)]; }
    catch { /* Some WebViews expose the constructor but lack locale data. */ }
  }
  const result=[];
  for (const match of text.matchAll(/[\p{Script=Han}]+|[\p{Script=Latin}\p{N}_]+/gu)) {
    if (/^\p{Script=Han}/u.test(match[0])) {
      for(let offset=0;offset<match[0].length;offset+=2)result.push({segment:match[0].slice(offset,offset+2),index:match.index+offset,isWordLike:true});
    } else result.push({segment:match[0],index:match.index,isWordLike:true});
  }
  return result;
}
