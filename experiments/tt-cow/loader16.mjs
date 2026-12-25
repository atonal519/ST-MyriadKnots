// Node-only validation of the same source overlay as the isolated Edge bundle.
import {registerHooks} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {targets,transform16} from './build16.mjs';
import {transform12} from './build12.mjs';
const files=new Map(targets.filter(f=>f!=='trial10.mjs')
  .map(f=>[pathToFileURL(resolve(f)).href,f]));
registerHooks({load(url,ctx,next){
  const result=next(url,ctx),f=files.get(url);
  if(!f)return result;
  const bytes=readFileSync(fileURLToPath(url));
  const text=bytes.toString('utf8');
  let source=transform16(text,f,process.env.LAB11_COMPARE==='1'?'browser':'test');
  // Only the prior round's direct-validator regression installs __m12.
  // Supply the original byte counter for those two calls, without enabling
  // the old timing overlay in any browser benchmark.
  if(process.env.LAB13_BODY==='1'){
    if(f.endsWith('identity.js'))source=transform12(text,f,'test');
    if(f.endsWith('foundation-schema.js'))source=source
      .replace('if (canonicalFingerprint !==','globalThis.__m12?.canonical();if (canonicalFingerprint !==')
      .replace('const canonicalFingerprint =','globalThis.__m12?.canonical();const canonicalFingerprint =');
  }
  return {...result,source};
}});


if(process.env.LAB13_LIMIT)globalThis.__lab13={limit:Number(process.env.LAB13_LIMIT),budget:Number(process.env.LAB14_BUDGET??0)};
if(process.env.LAB16_LIMIT)globalThis.__lab16={limit:Number(process.env.LAB16_LIMIT)};
